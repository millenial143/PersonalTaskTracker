//! Process-level optional-processing regressions using isolated data and loopback only.
use std::{
    fs::{self, File},
    net::TcpListener,
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Process(Child);
impl Process {
    fn stop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        self.stop();
    }
}

fn command(root: &Path, address: &str, log: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_pts-sync-server"));
    // Do not inherit operator keys, processing URLs or data directories.
    command
        .env_clear()
        .arg("serve")
        .env("PTS_SERVER_DATA", root)
        .env("PTS_SERVER_BIND", address)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(File::create(log).unwrap());
    command
}

#[tokio::test]
async fn optional_processing_startup_serves_api_with_missing_or_invalid_model_settings() {
    let cases: Vec<Vec<(&str, &str)>> = vec![
        vec![],
        vec![
            ("PTS_ASR_URL", "https://asr.invalid"),
            ("PTS_ASR_KEY", "fixture-asr-secret"),
        ],
        vec![
            ("PTS_LLM_URL", "https://llm.invalid"),
            ("PTS_LLM_KEY", "fixture-llm-secret"),
        ],
        vec![
            ("PTS_ASR_URL", "https://user:fixture-url-secret@asr.invalid"),
            ("PTS_ASR_KEY", "fixture-asr-secret"),
            ("PTS_LLM_URL", "https://llm.invalid"),
            ("PTS_LLM_KEY", "fixture-llm-secret"),
        ],
        vec![
            ("PTS_ASR_URL", "https://asr.invalid"),
            ("PTS_ASR_KEY", "fixture-invalid secret"),
            ("PTS_LLM_URL", "https://llm.invalid"),
            ("PTS_LLM_KEY", "fixture-llm-secret"),
        ],
        vec![
            ("PTS_ASR_URL", "https://asr.invalid"),
            ("PTS_ASR_KEY", "fixture-asr-secret"),
            ("PTS_PROCESSING_ALLOW_HTTP", "invalid"),
        ],
        vec![
            ("PTS_ASR_URL", "https://asr.invalid"),
            ("PTS_ASR_KEY", "fixture-asr-secret"),
            (
                "PTS_PROCESSING_CA_FILE",
                "/nonexistent/fixture-secret-ca-path.pem",
            ),
        ],
    ];
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(250))
        .build()
        .unwrap();
    for (index, settings) in cases.into_iter().enumerate() {
        let directory = tempfile::tempdir().unwrap();
        let log = directory.path().join("stderr.jsonl");
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let address = format!("127.0.0.1:{port}");
        let mut cmd = command(&directory.path().join("data"), &address, &log);
        cmd.envs(settings);
        let mut process = Process(cmd.spawn().unwrap());
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = process.0.try_wait().unwrap() {
                panic!(
                    "case {index}: server exited {status}: {}",
                    fs::read_to_string(&log).unwrap()
                );
            }
            if let Ok(response) = client.get(format!("http://{address}/health")).send().await {
                assert_eq!(response.status(), 200, "case {index}");
                break;
            }
            assert!(
                Instant::now() < deadline,
                "case {index}: server did not start"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        // Missing optional models must not disable device authentication.
        assert_eq!(
            client
                .get(format!("http://{address}/v1/projects"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        process.stop();
        let logs = fs::read_to_string(log).unwrap();
        let warnings: Vec<serde_json::Value> = logs
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        assert!(
            warnings.iter().any(|entry| entry["level"] == "warning"
                && entry["event"] == "processing_stage_disabled"),
            "case {index}: no structured warning: {logs}"
        );
        for secret in [
            "fixture-asr-secret",
            "fixture-llm-secret",
            "fixture-url-secret",
            "fixture-invalid secret",
            "fixture-secret-ca-path",
            "asr.invalid",
            "llm.invalid",
        ] {
            assert!(
                !logs.contains(secret),
                "case {index}: logs disclosed processing configuration"
            );
        }
    }
}

#[test]
fn optional_processing_startup_does_not_hide_required_listener_failure() {
    let directory = tempfile::tempdir().unwrap();
    let log = directory.path().join("stderr.jsonl");
    let mut process = Process(
        command(
            &directory.path().join("data"),
            "127.0.0.1:invalid-port",
            &log,
        )
        .spawn()
        .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = process.0.try_wait().unwrap() {
            assert!(!status.success());
            let logs = fs::read_to_string(log).unwrap();
            assert!(
                logs.contains("IO_ERROR"),
                "required listener failure was not reported: {logs}"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "invalid bind did not terminate startup"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}
