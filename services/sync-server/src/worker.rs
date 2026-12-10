use crate::{store, *};
use futures_util::StreamExt;
use rusqlite::{OptionalExtension, params};
use std::time::Duration;

struct Job {
    id: String,
    kind: String,
    project: Option<String>,
    created: String,
    stage: String,
    transcript: Option<String>,
    task_id: Option<String>,
}
fn claim(state: &State) -> Result<Option<Job>> {
    let mut db = state.lock()?;
    let tx = db.transaction()?;
    let job=tx.query_row("SELECT id,kind,project_id,created_at,stage,transcript,task_id FROM recordings WHERE state IN ('accepted','transcribed') AND next_attempt<=?1 ORDER BY created_at,id LIMIT 1",[chrono::Utc::now().timestamp()],|r|Ok(Job{id:r.get(0)?,kind:r.get(1)?,project:r.get(2)?,created:r.get(3)?,stage:r.get(4)?,transcript:r.get(5)?,task_id:r.get(6)?})).optional()?;
    if let Some(j) = &job {
        tx.execute(
            "UPDATE recordings SET state=?1 WHERE id=?2",
            params![
                if j.stage == "asr" {
                    "transcribing"
                } else {
                    "processing"
                },
                j.id
            ],
        )?;
    }
    tx.commit()?;
    Ok(job)
}
fn failed(state: &State, job: &Job, error: Error) -> Result<()> {
    let db = state.lock()?;
    let attempts: u32 = db.query_row(
        "SELECT attempts FROM recordings WHERE id=?1",
        [&job.id],
        |r| r.get(0),
    )?;
    let delays = [5, 15, 60, 300, 900];
    let retryable = error.status == StatusCode::SERVICE_UNAVAILABLE
        || error.status == StatusCode::TOO_MANY_REQUESTS;
    let retry = retryable && (attempts as usize) < delays.len();
    let next = chrono::Utc::now().timestamp() + if retry { delays[attempts as usize] } else { 0 };
    let details = json!({"code":error.code,"message":error.message,"retryable":retryable});
    db.execute(
        "UPDATE recordings SET state=?1,attempts=attempts+1,next_attempt=?2,error=?3 WHERE id=?4",
        params![
            if retry {
                if job.stage == "asr" {
                    "accepted"
                } else {
                    "transcribed"
                }
            } else {
                "failed"
            },
            next,
            details.to_string(),
            job.id
        ],
    )?;
    Ok(())
}
async fn model_response(response: reqwest::Response) -> Result<Value> {
    let status = response.status();
    if !status.is_success() {
        return Err(Error::new(
            if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::UNPROCESSABLE_ENTITY
            },
            "MODEL_ERROR",
            "Processing service rejected the request",
        ));
    }
    if response
        .content_length()
        .is_some_and(|n| n > TEXT_LIMIT as u64)
    {
        return Err(Error::bad("Model response too large"));
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| {
            Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "MODEL_UNAVAILABLE",
                "Processing response interrupted",
            )
        })?;
        if bytes.len() + chunk.len() > TEXT_LIMIT {
            return Err(Error::bad("Model response too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}
async fn process(
    state: &Shared,
    client: &reqwest::Client,
    models: &Models,
    job: &Job,
) -> Result<()> {
    if job.stage == "asr" {
        let path = state.root.join("audio").join(format!("{}.mp3", job.id));
        let audio = store::safe_read(&path, AUDIO_LIMIT)?;
        let response = client
            .post(format!(
                "{}/v1/transcribe",
                models.asr_url.trim_end_matches('/')
            ))
            .bearer_auth(&models.asr_key)
            .header("Content-Type", "audio/mpeg")
            .body(audio)
            .send()
            .await
            .map_err(|_| {
                Error::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "ASR_UNAVAILABLE",
                    "Speech service unavailable",
                )
            })?;
        let result = model_response(response).await?;
        let text = result["text"]
            .as_str()
            .ok_or_else(|| Error::bad("Invalid speech response"))?;
        if text.trim().is_empty() {
            return Err(Error::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "EMPTY_TRANSCRIPT",
                "Speech was not recognized",
            ));
        }
        if text.len() > TEXT_LIMIT {
            return Err(Error::bad("Transcript exceeds limit"));
        }
        state.lock()?.execute("UPDATE recordings SET transcript=?1,state='transcribed',stage='llm',attempts=0,next_attempt=0,error=NULL WHERE id=?2",params![text,job.id])?;
        return Ok(());
    }
    let text = job
        .transcript
        .as_deref()
        .ok_or_else(|| Error::bad("Transcript missing"))?;
    if text.len() > 65536 {
        return Err(Error::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "TRANSCRIPT_TOO_LARGE",
            "Transcript is saved but exceeds the current LLM/task limit",
        ));
    }
    let response = client
        .post(format!(
            "{}/v1/process",
            models.llm_url.trim_end_matches('/')
        ))
        .bearer_auth(&models.llm_key)
        .timeout(Duration::from_secs(120))
        .json(&json!({"mode":if job.kind=="task"{"task_title"}else{"diary"},"text":text}))
        .send()
        .await
        .map_err(|_| {
            Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "LLM_UNAVAILABLE",
                "Text service unavailable",
            )
        })?;
    let result = model_response(response).await?;
    let processed = result["text"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Error::bad("Invalid text processing response"))?;
    let mut db = state.lock()?;
    let tx = db.transaction()?;
    if job.kind == "task" {
        let project = job.project.as_deref().unwrap();
        store::project_available(&tx, project)?;
        let id = job.task_id.as_deref().unwrap();
        let key = format!("{project}/{id}");
        if store::record(&tx, "task", &key)?.is_none() {
            let task = json!({"schema_version":2,"id":id,"project_id":project,"parent_task_id":null,"title":processed.trim().chars().take(300).collect::<String>().trim(),"description":text,"status":"todo","priority":"none","planned_on":null,"due":null,"tags":[],"checklist":[],"file_links":[],"source":null,"created_at":now(),"updated_at":now(),"completed_at":null,"deleted_at":null,"revision":1,"extensions":{"ltt.voice_recording_id":job.id}});
            let typed: ltt_domain::Task = serde_json::from_value(task.clone())?;
            typed
                .validate()
                .map_err(|_| Error::bad("Generated task is invalid"))?;
            store::put(&tx, "task", &key, &task)?;
            let mut ids = store::record(&tx, "order", project)?
                .map(|r| r.value["ids"].as_array().cloned().unwrap_or_default())
                .unwrap_or_default();
            if !ids.contains(&json!(id)) {
                ids.push(json!(id));
            }
            store::put(&tx, "order", project, &json!({"ids":ids}))?;
        }
    } else {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM diary_files WHERE recording_id=?1)",
            [&job.id],
            |r| r.get(0),
        )?;
        if !exists {
            store::publish_diary(&tx, &state.root, &job.id, "transcript", text, &job.created)?;
            store::publish_diary(
                &tx,
                &state.root,
                &job.id,
                "processed",
                processed,
                &job.created,
            )?;
        }
    }
    tx.execute("UPDATE recordings SET result_text=?1,state='ready',stage='done',attempts=0,next_attempt=0,error=NULL WHERE id=?2",params![processed,job.id])?;
    tx.commit()?;
    Ok(())
}
pub async fn run_once(state: Shared) -> Result<bool> {
    let Some(models) = state.models.as_ref() else {
        return Ok(false);
    };
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(7200))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(pem) = &models.ca_pem {
        builder = builder.add_root_certificate(
            reqwest::Certificate::from_pem(pem)
                .map_err(|_| Error::bad("Invalid processing CA certificate"))?,
        );
    }
    let client = builder
        .build()
        .map_err(|_| Error::bad("HTTP client unavailable"))?;
    let Some(job) = claim(&state)? else {
        return Ok(false);
    };
    if let Err(error) = process(&state, &client, models, &job).await {
        failed(&state, &job, error)?
    }
    Ok(true)
}
pub async fn run(state: Shared) {
    loop {
        match run_once(state.clone()).await {
            Ok(true) => {}
            Ok(false) => tokio::time::sleep(Duration::from_secs(1)).await,
            Err(_) => tokio::time::sleep(Duration::from_secs(5)).await,
        }
    }
}
