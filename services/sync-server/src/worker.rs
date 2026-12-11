use crate::{store, *};
use futures_util::StreamExt;
use rusqlite::{OptionalExtension, params};
use std::{
    io::Write,
    time::{Duration, Instant},
};

struct Job {
    id: String,
    kind: String,
    project: Option<String>,
    created: String,
    stage: String,
    transcript: Option<String>,
    task_id: Option<String>,
    attempts: i64,
}
fn claim(state: &State, asr_enabled: bool, llm_enabled: bool) -> Result<Option<Job>> {
    let mut db = state.lock()?;
    let tx = db.transaction()?;
    let job=tx.query_row("SELECT id,kind,project_id,created_at,stage,transcript,task_id,attempts FROM recordings WHERE state IN ('accepted','transcribed') AND next_attempt<=?1 AND ((stage='asr' AND ?2) OR (stage='llm' AND ?3)) ORDER BY created_at,id LIMIT 1",params![chrono::Utc::now().timestamp(), asr_enabled, llm_enabled],|r|Ok(Job{id:r.get(0)?,kind:r.get(1)?,project:r.get(2)?,created:r.get(3)?,stage:r.get(4)?,transcript:r.get(5)?,task_id:r.get(6)?,attempts:r.get(7)?})).optional()?;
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
fn attempt_failure_event(
    job: &Job,
    error: &Error,
    retryable: bool,
    scheduled: Option<(i64, i64, i64)>,
) -> Value {
    let mut event = json!({
        "timestamp": now(),
        "event": "processing_attempt_failed",
        "recording_id": job.id,
        "stage": job.stage,
        "attempt": scheduled.map(|(attempt, _, _)| attempt),
        "error_code": error.code,
        "retryable": retryable,
        "retry_scheduled": retryable && scheduled.is_some(),
    });
    if retryable && let Some((_, next, delay)) = scheduled {
        event["next_attempt"] = json!(next);
        event["delay_seconds"] = json!(delay);
    }
    event
}
fn worker_error_event(event: &str, error: &Error, job: Option<&Job>) -> Value {
    let mut value = json!({"timestamp":now(),"event":event,"error_code":error.code});
    if let Some(job) = job {
        value["recording_id"] = json!(job.id);
        value["stage"] = json!(job.stage);
    }
    value
}
fn failed(state: &State, job: &Job, error: Error) -> Result<()> {
    let retryable = error.status == StatusCode::SERVICE_UNAVAILABLE
        || error.status == StatusCode::TOO_MANY_REQUESTS;
    let saved = (|| -> Result<(i64, i64, i64)> {
        let db = state.lock()?;
        let attempts: i64 = db.query_row(
            "SELECT attempts FROM recordings WHERE id=?1",
            [&job.id],
            |r| r.get(0),
        )?;
        // Model servers may be offline for hours. Cap the delay, not retries.
        let delays = [5, 15, 60, 300, 900];
        let delay = delays[attempts.clamp(0, (delays.len() - 1) as i64) as usize];
        let next = chrono::Utc::now().timestamp() + if retryable { delay } else { 0 };
        let attempt = attempts.saturating_add(1);
        let details = json!({"code":error.code,"message":error.message,"retryable":retryable});
        db.execute(
            "UPDATE recordings SET state=?1,attempts=?5,next_attempt=?2,error=?3 WHERE id=?4",
            params![
                if retryable {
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
                job.id,
                attempt,
            ],
        )?;
        Ok((attempt, next, delay))
    })();
    // Log even when the database could not save the failure/retry schedule.
    // Never log error.message: it may originate from a future network adapter.
    eprintln!(
        "{}",
        attempt_failure_event(job, &error, retryable, saved.as_ref().ok().copied())
    );
    if let Err(persist_error) = &saved {
        eprintln!(
            "{}",
            worker_error_event("processing_retry_persist_failed", persist_error, Some(job))
        );
    }
    saved.map(|_| ())
}
fn emit_request_log(event: Value) {
    // Logging must not panic during Drop/unwind if stderr has been closed.
    let _ = writeln!(std::io::stderr().lock(), "{event}");
}

/// One trace per actual model request. The guard emits a terminal event even if
/// the async request is dropped while waiting for headers/body or parsing.
struct ModelRequestLog {
    request_id: uuid::Uuid,
    recording_id: String,
    stage: &'static str,
    service: &'static str,
    route: &'static str,
    attempt: i64,
    started: Instant,
    status: Option<u16>,
    finished: bool,
}
impl ModelRequestLog {
    fn new(job: &Job) -> Self {
        let asr = job.stage == "asr";
        let log = Self {
            request_id: uuid::Uuid::new_v4(),
            recording_id: job.id.clone(),
            stage: if asr { "asr" } else { "llm" },
            service: if asr { "whisper" } else { "llm" },
            route: if asr { "/v1/transcribe" } else { "/v1/process" },
            attempt: job.attempts.max(0).saturating_add(1),
            started: Instant::now(),
            status: None,
            finished: false,
        };
        emit_request_log(log.event("model_request_started"));
        log
    }
    fn event(&self, event: &'static str) -> Value {
        json!({
            "timestamp": now(), "level": "info", "event": event,
            "direction": "outgoing", "request_id": self.request_id,
            "service": self.service, "method": "POST", "route": self.route,
            "recording_id": self.recording_id, "stage": self.stage,
            "attempt": self.attempt,
        })
    }
    fn finished_event(
        &self,
        outcome: &'static str,
        error_code: Option<&'static str>,
        failure_kind: Option<&'static str>,
    ) -> Value {
        let mut event = self.event("model_request_finished");
        event["level"] = json!(match outcome {
            "success" => "info",
            "cancelled" => "warning",
            _ => "error",
        });
        event["duration_ms"] =
            json!(self.started.elapsed().as_millis().min(u64::MAX as u128) as u64);
        event["status"] = json!(self.status);
        event["outcome"] = json!(outcome);
        event["error_code"] = json!(error_code);
        event["failure_kind"] = json!(failure_kind);
        event
    }
    fn finish(
        &mut self,
        outcome: &'static str,
        error_code: Option<&'static str>,
        failure_kind: Option<&'static str>,
    ) {
        emit_request_log(self.finished_event(outcome, error_code, failure_kind));
        self.finished = true;
    }
}
impl Drop for ModelRequestLog {
    fn drop(&mut self) {
        if !self.finished {
            self.finish("cancelled", Some("REQUEST_CANCELLED"), Some("cancelled"));
        }
    }
}

struct ResponseFailure {
    error: Error,
    kind: &'static str,
}
impl ResponseFailure {
    fn invalid(error: Error) -> Self {
        Self {
            error,
            kind: "invalid_response",
        }
    }
}
async fn model_response(
    response: reqwest::Response,
    asr: bool,
) -> std::result::Result<String, ResponseFailure> {
    let status = response.status();
    if !status.is_success() {
        return Err(ResponseFailure {
            error: Error::new(
                if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::UNPROCESSABLE_ENTITY
                },
                "MODEL_ERROR",
                "Processing service rejected the request",
            ),
            kind: "http",
        });
    }
    if response
        .content_length()
        .is_some_and(|n| n > TEXT_LIMIT as u64)
    {
        return Err(ResponseFailure::invalid(Error::bad(
            "Model response too large",
        )));
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| ResponseFailure {
            error: Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "MODEL_UNAVAILABLE",
                "Processing response interrupted",
            ),
            kind: if error.is_timeout() {
                "timeout"
            } else {
                "body"
            },
        })?;
        if bytes.len() + chunk.len() > TEXT_LIMIT {
            return Err(ResponseFailure::invalid(Error::bad(
                "Model response too large",
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    let result: Value =
        serde_json::from_slice(&bytes).map_err(|error| ResponseFailure::invalid(error.into()))?;
    let text = result["text"].as_str().ok_or_else(|| {
        ResponseFailure::invalid(Error::bad(if asr {
            "Invalid speech response"
        } else {
            "Invalid text processing response"
        }))
    })?;
    if text.trim().is_empty() {
        return Err(ResponseFailure::invalid(if asr {
            Error::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "EMPTY_TRANSCRIPT",
                "Speech was not recognized",
            )
        } else {
            Error::bad("Invalid text processing response")
        }));
    }
    if text.len() > TEXT_LIMIT {
        return Err(ResponseFailure::invalid(Error::bad(
            "Transcript exceeds limit",
        )));
    }
    Ok(text.to_owned())
}
async fn model_request(request: reqwest::RequestBuilder, job: &Job) -> Result<String> {
    let mut log = ModelRequestLog::new(job);
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            let kind = if error.is_timeout() {
                "timeout"
            } else if error.is_connect() {
                "connect"
            } else {
                "request"
            };
            let asr = job.stage == "asr";
            let error = Error::new(
                StatusCode::SERVICE_UNAVAILABLE,
                if asr {
                    "ASR_UNAVAILABLE"
                } else {
                    "LLM_UNAVAILABLE"
                },
                if asr {
                    "Speech service unavailable"
                } else {
                    "Text service unavailable"
                },
            );
            log.finish("error", Some(error.code), Some(kind));
            return Err(error);
        }
    };
    log.status = Some(response.status().as_u16());
    match model_response(response, job.stage == "asr").await {
        Ok(text) => {
            log.finish("success", None, None);
            Ok(text)
        }
        Err(failure) => {
            log.finish("error", Some(failure.error.code), Some(failure.kind));
            Err(failure.error)
        }
    }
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
        let request = client
            .post(format!(
                "{}/v1/transcribe",
                models.asr_url.trim_end_matches('/')
            ))
            .bearer_auth(&models.asr_key)
            .header("Content-Type", "audio/mpeg")
            .body(audio);
        let text = model_request(request, job).await?;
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
    let request = client
        .post(format!(
            "{}/v1/process",
            models.llm_url.trim_end_matches('/')
        ))
        .bearer_auth(&models.llm_key)
        .timeout(Duration::from_secs(120))
        .json(&json!({"mode":if job.kind=="task"{"task_title"}else{"diary"},"text":text}));
    let processed = model_request(request, job).await?;
    let mut db = state.lock()?;
    let tx = db.transaction()?;
    if job.kind == "task" {
        let project = job.project.as_deref().unwrap();
        store::project_available(&tx, project)?;
        let id = job.task_id.as_deref().unwrap();
        let key = format!("{project}/{id}");
        if store::record(&tx, "task", &key)?.is_none() {
            let task = json!({"schema_version":2,"id":id,"project_id":project,"parent_task_id":null,"title":processed.trim().chars().take(300).collect::<String>().trim(),"description":text,"status":"todo","priority":"none","planned_on":null,"due":null,"tags":[],"checklist":[],"file_links":[],"source":null,"created_at":now(),"updated_at":now(),"completed_at":null,"deleted_at":null,"revision":1,"extensions":{"pts.voice_recording_id":job.id}});
            let typed: pts_domain::Task = serde_json::from_value(task.clone())?;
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
                &processed,
                &job.created,
            )?;
        }
    }
    tx.execute("UPDATE recordings SET result_text=?1,state='ready',stage='done',attempts=0,next_attempt=0,error=NULL WHERE id=?2",params![processed,job.id])?;
    tx.commit()?;
    Ok(())
}
fn model_client(pem: Option<&[u8]>) -> Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(7200))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(pem) = pem {
        let certificates = reqwest::Certificate::from_pem_bundle(pem)
            .map_err(|_| Error::bad("Invalid processing CA certificate"))?;
        if certificates.is_empty() {
            return Err(Error::bad("Invalid processing CA certificate"));
        }
        for certificate in certificates {
            builder = builder.add_root_certificate(certificate);
        }
    }
    builder
        .build()
        .map_err(|_| Error::bad("HTTP client unavailable"))
}

pub async fn run_once(state: Shared) -> Result<bool> {
    let Some(models) = state.models.as_ref() else {
        return Ok(false);
    };
    let Some(job) = claim(&state, models.asr_enabled(), models.llm_enabled())? else {
        return Ok(false);
    };
    // Build a client using only this job's service trust; never merge model roots.
    let pem = if job.stage == "asr" {
        models.asr_ca_pem.as_deref()
    } else {
        models.llm_ca_pem.as_deref()
    };
    let result = match model_client(pem) {
        Ok(client) => process(&state, &client, models, &job).await,
        Err(error) => Err(error),
    };
    if let Err(error) = result {
        failed(&state, &job, error)?
    }
    Ok(true)
}
pub async fn run(state: Shared) {
    loop {
        match run_once(state.clone()).await {
            Ok(true) => {}
            Ok(false) => tokio::time::sleep(Duration::from_secs(1)).await,
            Err(error) => {
                eprintln!("{}", worker_error_event("worker_error", &error, None));
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tls_clients_trust_only_their_own_service_ca() {
        use std::{
            net::TcpListener,
            process::{Child, Command, Stdio},
            time::Instant,
        };
        struct TlsServer {
            child: Child,
            ca: Vec<u8>,
            url: String,
            _dir: tempfile::TempDir,
        }
        impl Drop for TlsServer {
            fn drop(&mut self) {
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
        }
        fn server(name: &str) -> TlsServer {
            let dir = tempfile::tempdir().unwrap();
            let openssl = |args: &[&str]| {
                let output = Command::new("openssl")
                    .args(args)
                    .current_dir(dir.path())
                    .output()
                    .unwrap();
                assert!(output.status.success(), "openssl fixture setup failed");
            };
            openssl(&[
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-keyout",
                "ca.key",
                "-out",
                "ca.pem",
                "-days",
                "1",
                "-subj",
                &format!("/CN={name}"),
                "-addext",
                "basicConstraints=critical,CA:TRUE",
                "-addext",
                "keyUsage=critical,keyCertSign,cRLSign",
            ]);
            openssl(&[
                "req",
                "-new",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-keyout",
                "leaf.key",
                "-out",
                "leaf.csr",
                "-subj",
                "/CN=127.0.0.1",
            ]);
            std::fs::write(dir.path().join("leaf.ext"), "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n").unwrap();
            openssl(&[
                "x509",
                "-req",
                "-in",
                "leaf.csr",
                "-CA",
                "ca.pem",
                "-CAkey",
                "ca.key",
                "-CAcreateserial",
                "-out",
                "leaf.pem",
                "-days",
                "1",
                "-extfile",
                "leaf.ext",
            ]);
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            drop(listener);
            let child = Command::new("openssl")
                .args([
                    "s_server",
                    "-accept",
                    &format!("127.0.0.1:{port}"),
                    "-cert",
                    "leaf.pem",
                    "-key",
                    "leaf.key",
                    "-www",
                    "-quiet",
                ])
                .current_dir(dir.path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let ca = std::fs::read(dir.path().join("ca.pem")).unwrap();
            TlsServer {
                child,
                ca,
                url: format!("https://127.0.0.1:{port}/"),
                _dir: dir,
            }
        }
        let asr = server("synthetic-asr-ca");
        let llm = server("synthetic-llm-ca");
        for (own, other) in [(&asr, &llm), (&llm, &asr)] {
            let client = model_client(Some(&own.ca)).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match client.get(&own.url).send().await {
                    Ok(response) => {
                        assert_eq!(response.status(), 200);
                        break;
                    }
                    Err(error) if error.is_connect() && Instant::now() < deadline => {
                        tokio::time::sleep(Duration::from_millis(20)).await
                    }
                    Err(error) => panic!("own CA must succeed: {error}"),
                }
            }
            assert!(
                client.get(&other.url).send().await.is_err(),
                "other service CA must be rejected"
            );
        }
        // Bundle validation and request-time trust loading must agree for all roots.
        let bundle = [asr.ca.as_slice(), llm.ca.as_slice()].concat();
        let client = model_client(Some(&bundle)).unwrap();
        assert_eq!(client.get(&asr.url).send().await.unwrap().status(), 200);
        assert_eq!(client.get(&llm.url).send().await.unwrap().status(), 200);
    }

    fn insert_job(state: &State, stage: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        state.lock().unwrap().execute(
            "INSERT INTO recordings(id,kind,created_at,audio_sha256,audio_bytes,state,stage,transcript) VALUES(?1,'diary',?2,'hash',1,?3,?4,?5)",
            params![id, now(), if stage == "asr" { "accepted" } else { "transcribed" }, stage, if stage == "llm" { Some("saved transcript") } else { None }],
        ).unwrap();
        id
    }

    #[test]
    fn model_request_events_correlate_attempt_status_and_exclude_payloads() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::open(dir.path().into(), None).unwrap();
        for (stage, service, route) in [
            ("asr", "whisper", "/v1/transcribe"),
            ("llm", "llm", "/v1/process"),
        ] {
            let id = insert_job(&state, stage);
            state
                .lock()
                .unwrap()
                .execute(
                    "UPDATE recordings SET attempts=7,transcript='private transcript' WHERE id=?1",
                    [&id],
                )
                .unwrap();
            let job = claim(&state, stage == "asr", stage == "llm")
                .unwrap()
                .unwrap();
            let mut trace = ModelRequestLog::new(&job);
            let start = trace.event("model_request_started");
            uuid::Uuid::parse_str(start["request_id"].as_str().unwrap()).unwrap();
            assert_eq!(start["recording_id"], id);
            assert_eq!(start["attempt"], 8);
            assert_eq!(start["service"], service);
            assert_eq!(start["route"], route);
            assert_eq!(start["stage"], stage);
            assert_eq!(start["direction"], "outgoing");
            assert_eq!(start["method"], "POST");
            chrono::DateTime::parse_from_rfc3339(start["timestamp"].as_str().unwrap()).unwrap();
            trace.status = Some(503);
            let failed = trace.finished_event("error", Some("MODEL_ERROR"), Some("http"));
            assert_eq!(failed["request_id"], start["request_id"]);
            assert_eq!(failed["status"], 503);
            assert_eq!(failed["outcome"], "error");
            assert!(failed["duration_ms"].as_u64().is_some());
            assert_eq!(failed["error_code"], "MODEL_ERROR");
            assert_eq!(failed["failure_kind"], "http");
            assert!(!failed.to_string().contains("private transcript"));
            for private_field in ["url", "headers", "body", "text", "transcript", "key"] {
                assert!(failed.get(private_field).is_none());
            }
            trace.status = Some(200);
            let success = trace.finished_event("success", None, None);
            assert_eq!(success["status"], 200);
            assert!(success["error_code"].is_null());
            assert!(success["failure_kind"].is_null());
            trace.finish("success", None, None);
            assert!(trace.finished);
        }
    }

    #[test]
    fn model_request_cancelled_before_headers_has_no_http_status() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::open(dir.path().into(), None).unwrap();
        insert_job(&state, "asr");
        let job = claim(&state, true, true).unwrap().unwrap();
        let first = ModelRequestLog::new(&job);
        let second = ModelRequestLog::new(&job);
        assert_ne!(first.request_id, second.request_id);
        let event = first.finished_event("cancelled", Some("REQUEST_CANCELLED"), Some("cancelled"));
        assert_eq!(event["outcome"], "cancelled");
        assert!(event["status"].is_null());
        assert_eq!(event["attempt"], 1);
        assert_eq!(event["failure_kind"], "cancelled");
        // Both guards are dropped without finish: this also exercises Drop emission.
    }

    #[test]
    fn unavailable_stages_stay_queued_and_do_not_block_enabled_stage_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::open(dir.path().into(), None).unwrap();
        let asr = insert_job(&state, "asr");
        let llm = insert_job(&state, "llm");
        assert!(claim(&state, false, false).unwrap().is_none());
        let before = store::recording(&state.lock().unwrap(), &asr)
            .unwrap()
            .unwrap();
        let job = claim(&state, false, true).unwrap().unwrap();
        assert_eq!(job.id, llm);
        assert!(claim(&state, false, true).unwrap().is_none());
        assert_eq!(
            store::recording(&state.lock().unwrap(), &asr)
                .unwrap()
                .unwrap(),
            before
        );
        let (attempts, next): (i64, i64) = state
            .lock()
            .unwrap()
            .query_row(
                "SELECT attempts,next_attempt FROM recordings WHERE id=?1",
                [&asr],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((attempts, next), (0, 0));
        drop(state);
        let state = State::open(dir.path().into(), None).unwrap();
        let _lock = store::serve_lock(&state).unwrap();
        assert_eq!(
            store::recording(&state.lock().unwrap(), &llm)
                .unwrap()
                .unwrap()["state"],
            "transcribed"
        );
        let job = claim(&state, true, false).unwrap().unwrap();
        assert_eq!(job.id, asr);
        assert!(claim(&state, true, false).unwrap().is_none());
        assert_eq!(
            store::recording(&state.lock().unwrap(), &llm)
                .unwrap()
                .unwrap()["transcript"],
            "saved transcript"
        );
    }

    #[test]
    fn retry_schedule_survives_many_failures_reopen_and_counter_saturation() {
        for stage in ["asr", "llm"] {
            let dir = tempfile::tempdir().unwrap();
            let mut state = State::open(dir.path().into(), None).unwrap();
            let id = insert_job(&state, stage);
            for (index, delay) in [5, 15, 60, 300, 900, 900, 900, 900].into_iter().enumerate() {
                let job = claim(&state, true, true).unwrap().unwrap();
                let before = chrono::Utc::now().timestamp();
                failed(
                    &state,
                    &job,
                    Error::new(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "MODEL_UNAVAILABLE",
                        "offline",
                    ),
                )
                .unwrap();
                let (saved_state, saved_stage, attempts, next, transcript): (String, String, i64, i64, Option<String>) = state.lock().unwrap().query_row(
                    "SELECT state,stage,attempts,next_attempt,transcript FROM recordings WHERE id=?1", [&id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                ).unwrap();
                assert_eq!(
                    saved_state,
                    if stage == "asr" {
                        "accepted"
                    } else {
                        "transcribed"
                    }
                );
                assert_eq!(saved_stage, stage);
                assert_eq!(attempts, index as i64 + 1);
                assert!((before + delay..=chrono::Utc::now().timestamp() + delay).contains(&next));
                assert_eq!(
                    transcript.as_deref(),
                    if stage == "llm" {
                        Some("saved transcript")
                    } else {
                        None
                    }
                );
                assert!(claim(&state, true, true).unwrap().is_none());
                drop(state);
                state = State::open(dir.path().into(), None).unwrap();
                let lock = store::serve_lock(&state).unwrap();
                assert!(claim(&state, true, true).unwrap().is_none());
                drop(lock);
                state
                    .lock()
                    .unwrap()
                    .execute("UPDATE recordings SET next_attempt=0 WHERE id=?1", [&id])
                    .unwrap();
            }
            state
                .lock()
                .unwrap()
                .execute(
                    "UPDATE recordings SET attempts=?1 WHERE id=?2",
                    params![i64::MAX, id],
                )
                .unwrap();
            let job = claim(&state, true, true).unwrap().unwrap();
            failed(
                &state,
                &job,
                Error::new(StatusCode::TOO_MANY_REQUESTS, "BUSY", "busy"),
            )
            .unwrap();
            assert_eq!(
                state
                    .lock()
                    .unwrap()
                    .query_row("SELECT attempts FROM recordings WHERE id=?1", [&id], |r| {
                        r.get::<_, i64>(0)
                    })
                    .unwrap(),
                i64::MAX
            );
            assert!(claim(&state, true, true).unwrap().is_none());
        }
    }

    #[test]
    fn permanent_failures_remain_failed_after_restart() {
        for stage in ["asr", "llm"] {
            let dir = tempfile::tempdir().unwrap();
            let state = State::open(dir.path().into(), None).unwrap();
            let id = insert_job(&state, stage);
            let job = claim(&state, true, true).unwrap().unwrap();
            failed(&state, &job, Error::bad("invalid input")).unwrap();
            assert_eq!(
                store::recording(&state.lock().unwrap(), &id)
                    .unwrap()
                    .unwrap()["state"],
                "failed"
            );
            drop(state);
            let state = State::open(dir.path().into(), None).unwrap();
            let _lock = store::serve_lock(&state).unwrap();
            assert!(claim(&state, true, true).unwrap().is_none());
            assert_eq!(
                store::recording(&state.lock().unwrap(), &id)
                    .unwrap()
                    .unwrap()["state"],
                "failed"
            );
        }
    }

    #[test]
    fn failure_logs_are_structured_and_exclude_sensitive_messages_and_payloads() {
        let dir = tempfile::tempdir().unwrap();
        let state = State::open(dir.path().into(), None).unwrap();
        insert_job(&state, "llm");
        let job = claim(&state, true, true).unwrap().unwrap();
        let error = Error::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "LLM_UNAVAILABLE",
            "secret-key https://private.example raw transcript",
        );
        let event = attempt_failure_event(&job, &error, true, Some((8, 12345, 900)));
        assert_eq!(event["event"], "processing_attempt_failed");
        assert_eq!(event["recording_id"], job.id);
        assert_eq!(event["stage"], "llm");
        assert_eq!(event["attempt"], 8);
        assert_eq!(event["retry_scheduled"], true);
        assert_eq!(event["next_attempt"], 12345);
        assert_eq!(event["delay_seconds"], 900);
        chrono::DateTime::parse_from_rfc3339(event["timestamp"].as_str().unwrap()).unwrap();
        for event in [
            event,
            attempt_failure_event(&job, &error, true, None),
            attempt_failure_event(&job, &error, false, Some((1, 0, 5))),
            worker_error_event("worker_error", &error, None),
            worker_error_event("processing_retry_persist_failed", &error, Some(&job)),
        ] {
            let line = event.to_string();
            assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), event);
            for secret in [
                "secret-key",
                "private.example",
                "raw transcript",
                "saved transcript",
            ] {
                assert!(!line.contains(secret));
            }
        }
        let not_saved = attempt_failure_event(&job, &error, true, None);
        assert_eq!(not_saved["retry_scheduled"], false);
        assert!(not_saved["attempt"].is_null());
        assert!(not_saved.get("next_attempt").is_none());
        let permanent = attempt_failure_event(&job, &Error::bad("invalid"), false, Some((1, 0, 5)));
        assert_eq!(permanent["retryable"], false);
        assert_eq!(permanent["retry_scheduled"], false);
        assert!(permanent.get("next_attempt").is_none());
    }
}
