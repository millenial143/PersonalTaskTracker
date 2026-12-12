//! Optional remote model configuration. Invalid optional settings never stop sync.
use crate::{Models, now};
use reqwest::Url;
use serde_json::{Value, json};
use std::{env, io::Read, os::unix::fs::OpenOptionsExt, path::Path};

struct Configuration {
    models: Option<Models>,
    warnings: Vec<Value>,
}

fn warning(stage: &str, code: &str) -> Value {
    json!({
        "timestamp": now(), "level": "warning", "event": "processing_stage_disabled",
        "stage": stage, "code": code,
        "message": match stage {
            "asr" => "Speech transcription is unavailable; synchronization and MP3 uploads continue. Recordings wait for Whisper configuration.",
            "llm" => "Voice task creation and diary Markdown publishing wait for LLM configuration; saved transcripts are retained. Synchronization continues.",
            _ => "Optional processing is disabled by invalid shared settings; synchronization and MP3 uploads continue.",
        },
    })
}

fn endpoint(
    url: String,
    key: String,
    allow_http: bool,
) -> std::result::Result<(String, String), &'static str> {
    if url.is_empty() {
        return Err("NOT_CONFIGURED");
    }
    let parsed = Url::parse(&url).map_err(|_| "INVALID_URL")?;
    let loopback = matches!(
        parsed.host_str(),
        Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
    );
    if url.chars().any(|c| c.is_whitespace() || c.is_control())
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.scheme() != "https" && !(parsed.scheme() == "http" && (loopback || allow_http)))
    {
        return Err("INVALID_URL");
    }
    if key.is_empty()
        || key.len() > 4096
        || key.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("INVALID_KEY");
    }
    Ok((url, key))
}

fn read_ca(value: &str) -> std::result::Result<Option<Vec<u8>>, ()> {
    if value.is_empty() {
        return Ok(None);
    }
    let path = Path::new(value);
    if !path.is_absolute() {
        return Err(());
    }
    let mut bytes = vec![];
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| ())?;
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_file() || metadata.len() > 65536 {
        return Err(());
    }
    file.take(65537).read_to_end(&mut bytes).map_err(|_| ())?;
    if bytes.is_empty() || bytes.len() > 65536 {
        return Err(());
    }
    let certs = reqwest::Certificate::from_pem_bundle(&bytes).map_err(|_| ())?;
    if certs.is_empty() {
        return Err(());
    }
    let mut builder = reqwest::Client::builder().no_proxy();
    for cert in certs {
        builder = builder.add_root_certificate(cert);
    }
    // Validate certificate contents now; never silently ignore a broken trust file.
    builder.build().map_err(|_| ())?;
    Ok(Some(bytes))
}

fn configuration(read: impl Fn(&str) -> Option<String>) -> Configuration {
    let optional = |name: &str| {
        read(name).or_else(|| {
            name.strip_prefix("PTS_")
                .and_then(|suffix| read(&format!("LTT_{suffix}")))
        })
    };
    let get = |name: &str| optional(name).unwrap_or_default().trim().to_owned();
    let mut warnings = Vec::new();
    let allow_http = match get("PTS_PROCESSING_ALLOW_HTTP").as_str() {
        "" | "false" => false,
        "true" => true,
        _ => {
            return Configuration {
                models: None,
                warnings: vec![warning("processing", "INVALID_HTTP_SETTING")],
            };
        }
    };
    let mut stage = |stage, url, key, ca_name| {
        let disabled = || (String::new(), String::new(), None);
        let (url, key) = match endpoint(url, key, allow_http) {
            Ok(pair) => pair,
            Err(code) => {
                warnings.push(warning(stage, code));
                return disabled();
            }
        };
        // Explicit empty per-service values select system roots and override legacy CA.
        let ca_file = optional(ca_name).unwrap_or_else(|| get("PTS_PROCESSING_CA_FILE"));
        match read_ca(ca_file.trim()) {
            Ok(ca) => (url, key, ca),
            Err(()) => {
                warnings.push(warning(stage, "INVALID_CA"));
                disabled()
            }
        }
    };
    let (asr_url, asr_key, asr_ca_pem) = stage(
        "asr",
        get("PTS_ASR_URL"),
        get("PTS_ASR_KEY"),
        "PTS_ASR_CA_FILE",
    );
    let protocol = get("PTS_LLM_PROTOCOL");
    let protocol = if protocol.is_empty() {
        "legacy_v1".to_owned()
    } else {
        protocol
    };
    let (llm_url, llm_key, llm_ca_pem) = if protocol == "processor" {
        let url = get("PTS_PROCESSOR_URL");
        // Only the exact private Compose endpoint gets an HTTP exception.
        // Gateway credentials and CA belong to the Python processor, not Rust.
        let allowed = url == "http://processor:8000";
        match endpoint(url, get("PTS_PROCESSOR_KEY"), allowed) {
            Ok((url, key)) => (url, key, None),
            Err(code) => {
                warnings.push(warning("llm", code));
                (String::new(), String::new(), None)
            }
        }
    } else {
        stage(
            "llm",
            get("PTS_LLM_URL"),
            get("PTS_LLM_KEY"),
            "PTS_LLM_CA_FILE",
        )
    };
    let timeout = get("PTS_LLM_TIMEOUT_SECONDS");
    let timeout = if timeout.is_empty() {
        Some(1800)
    } else {
        timeout.parse::<u64>().ok().filter(|v| *v > 0)
    };
    let gpu_mode = get("PTS_GPU_MODE");
    let valid = matches!(protocol.as_str(), "legacy_v1" | "v2" | "processor")
        && timeout.is_some()
        && matches!(gpu_mode.as_str(), "" | "dedicated" | "shared");
    let (llm_url, llm_key) = if valid {
        (llm_url, llm_key)
    } else {
        warnings.push(warning("llm", "INVALID_PROTOCOL_SETTINGS"));
        (String::new(), String::new())
    };
    let models = if asr_url.is_empty() && llm_url.is_empty() {
        None
    } else {
        Some(Models {
            llm_protocol: protocol,
            llm_timeout_seconds: timeout.unwrap_or(1800),
            shared_gpu: gpu_mode == "shared",
            asr_url,
            asr_key,
            llm_url,
            llm_key,
            asr_ca_pem,
            llm_ca_pem,
        })
    };
    if models
        .as_ref()
        .is_some_and(|m| m.llm_enabled() && m.structured_tasks())
    {
        warnings.push(json!({"timestamp":now(),"level":"warning","event":"processing_mode_disabled","stage":"llm","mode":"diary","code":"MODE_NOT_SUPPORTED","message":"Structured diary processing is not enabled; transcripts are retained without attempts."}));
    }
    Configuration { models, warnings }
}

pub fn from_environment() -> Option<Models> {
    let config = configuration(|name| env::var(name).ok());
    for warning in config.warnings {
        eprintln!("{warning}");
    }
    config.models
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config(values: &[(&str, &str)]) -> Configuration {
        let map: HashMap<_, _> = values.iter().copied().collect();
        configuration(|name| map.get(name).map(|value| (*value).to_owned()))
    }

    #[test]
    fn processor_endpoint_is_independent_and_http_exception_is_scoped() {
        let base = [
            ("PTS_LLM_PROTOCOL", "processor"),
            ("PTS_PROCESSOR_URL", "http://processor:8000"),
            ("PTS_PROCESSOR_KEY", "internal-key"),
            ("PTS_LLM_URL", "https://gateway.example"),
            ("PTS_LLM_KEY", "remote-secret"),
            ("PTS_LLM_CA_FILE", "/missing/remote-ca"),
            ("PTS_PROCESSING_CA_FILE", "/missing/legacy-ca"),
        ];
        let models = config(&base).models.unwrap();
        assert_eq!(models.llm_url, "http://processor:8000");
        assert_eq!(models.llm_key, "internal-key");
        assert!(models.llm_ca_pem.is_none());
        assert!(models.structured_tasks());
        for url in [
            "http://processor:8001",
            "http://processor:8000/other",
            "http://remote.example:8000",
        ] {
            let mut values = base.to_vec();
            values.retain(|(name, _)| *name != "PTS_PROCESSOR_URL");
            values.push(("PTS_PROCESSOR_URL", url));
            values.push(("PTS_PROCESSING_ALLOW_HTTP", "true"));
            assert!(
                config(&values).models.is_none(),
                "internal HTTP exception must not widen to {url}"
            );
        }
        let mut missing = base.to_vec();
        missing.retain(|(name, _)| *name != "PTS_PROCESSOR_KEY");
        assert!(config(&missing).models.is_none());
    }

    #[test]
    fn explicit_v2_settings_and_legacy_defaults_are_validated() {
        let base = [
            ("PTS_ASR_URL", "https://asr.example"),
            ("PTS_ASR_KEY", "key"),
            ("PTS_LLM_URL", "https://llm.example"),
            ("PTS_LLM_KEY", "key"),
        ];
        let legacy = config(&base).models.unwrap();
        assert_eq!(legacy.llm_protocol, "legacy_v1");
        assert_eq!(legacy.llm_timeout_seconds, 1800);
        assert!(!legacy.shared_gpu);
        let mut settings = base.to_vec();
        settings.extend([
            ("PTS_LLM_PROTOCOL", "v2"),
            ("PTS_LLM_TIMEOUT_SECONDS", "1900"),
            ("PTS_GPU_MODE", "shared"),
        ]);
        let v2 = config(&settings).models.unwrap();
        assert_eq!(v2.llm_protocol, "v2");
        assert_eq!(v2.llm_timeout_seconds, 1900);
        assert!(v2.shared_gpu);
        for (key, value) in [
            ("PTS_LLM_PROTOCOL", "auto"),
            ("PTS_LLM_TIMEOUT_SECONDS", "0"),
            ("PTS_GPU_MODE", "unknown"),
        ] {
            let mut invalid = base.to_vec();
            invalid.push((key, value));
            let result = config(&invalid);
            let models = result.models.unwrap();
            assert!(models.asr_enabled());
            assert!(!models.llm_enabled());
            assert_eq!(
                result.warnings.last().unwrap()["code"],
                "INVALID_PROTOCOL_SETTINGS"
            );
        }
    }

    #[test]
    fn stages_are_independent_and_missing_settings_are_warnings() {
        let disabled = config(&[]);
        assert!(disabled.models.is_none());
        assert_eq!(disabled.warnings.len(), 2);
        let partial = config(&[
            ("PTS_ASR_URL", "https://asr.example"),
            ("PTS_ASR_KEY", "key"),
        ]);
        let models = partial.models.unwrap();
        assert!(models.asr_enabled());
        assert!(!models.llm_enabled());
        assert_eq!(partial.warnings[0]["stage"], "llm");
        let partial = config(&[
            ("PTS_LLM_URL", "https://llm.example"),
            ("PTS_LLM_KEY", "key"),
        ]);
        let models = partial.models.unwrap();
        assert!(!models.asr_enabled());
        assert!(models.llm_enabled());
    }

    #[test]
    fn malformed_endpoint_does_not_disable_valid_other_stage_or_leak_settings() {
        for (url, key, code) in [
            (
                "https://secret:token@private.example",
                "secret-key",
                "INVALID_URL",
            ),
            ("http://private.example", "secret-key", "INVALID_URL"),
            ("https://private.example", "", "INVALID_KEY"),
            (
                "https://private.example",
                "invalid secret key",
                "INVALID_KEY",
            ),
        ] {
            let result = config(&[
                ("PTS_ASR_URL", url),
                ("PTS_ASR_KEY", key),
                ("PTS_LLM_URL", "https://llm.example"),
                ("PTS_LLM_KEY", "valid"),
            ]);
            let models = result.models.unwrap();
            assert!(!models.asr_enabled());
            assert!(models.llm_enabled());
            assert_eq!(result.warnings[0]["code"], code);
            let line = result.warnings[0].to_string();
            for private in [
                "private.example",
                "secret-key",
                "token",
                "invalid secret key",
            ] {
                assert!(!line.contains(private));
            }
            assert_eq!(result.warnings[0]["level"], "warning");
        }
        let result = config(&[
            ("PTS_ASR_URL", "http://asr.example"),
            ("PTS_ASR_KEY", "key"),
            ("PTS_PROCESSING_ALLOW_HTTP", "true"),
        ]);
        assert!(result.models.unwrap().asr_enabled());
    }

    #[test]
    fn invalid_shared_settings_disable_processing_without_tls_fallback() {
        for (name, value, code) in [
            ("PTS_PROCESSING_ALLOW_HTTP", "maybe", "INVALID_HTTP_SETTING"),
            (
                "PTS_PROCESSING_CA_FILE",
                "/nonexistent/secret-ca.pem",
                "INVALID_CA",
            ),
            ("PTS_PROCESSING_CA_FILE", "relative.pem", "INVALID_CA"),
        ] {
            let result = config(&[
                ("PTS_ASR_URL", "https://asr.example"),
                ("PTS_ASR_KEY", "key"),
                (name, value),
            ]);
            assert!(result.models.is_none());
            assert_eq!(result.warnings[0]["code"], code);
            assert!(!result.warnings[0].to_string().contains(value));
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invalid.pem");
        std::fs::write(
            &path,
            "-----BEGIN CERTIFICATE-----\nYmFk\n-----END CERTIFICATE-----\n",
        )
        .unwrap();
        let result = config(&[
            ("PTS_ASR_URL", "https://asr.example"),
            ("PTS_ASR_KEY", "key"),
            ("PTS_PROCESSING_CA_FILE", path.to_str().unwrap()),
        ]);
        assert!(result.models.is_none());
        assert_eq!(result.warnings[0]["code"], "INVALID_CA");
    }

    // Synthetic public roots only; their one-time private keys were discarded.
    const TEST_CA: &str = r#"-----BEGIN CERTIFICATE-----
MIIBmzCCAUKgAwIBAgIUJ07WTKqxLT9ZXGQ5eqwhVvPqGD0wCgYIKoZIzj0EAwIw
KzEpMCcGA1UEAwwgUFRTIHN5bnRoZXRpYyBwcm9jZXNzaW5nIHRlc3QgQ0EwIBcN
MjYxMjExMTUwNDU5WhgPMjEyNjExMTcxNTA0NTlaMCsxKTAnBgNVBAMMIFBUUyBz
eW50aGV0aWMgcHJvY2Vzc2luZyB0ZXN0IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE0bQyJEHP9TOjS+ESO9B/zdCqF+ZGMG8yhOvoROmOmo8FB3CCt04uguY5
fg3U3SkaqLuAZJ1aFKG8YGs1OTPpB6NCMEAwHQYDVR0OBBYEFDC4Txco0YMi8rBf
vOkRZZKfWJQqMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqG
SM49BAMCA0cAMEQCIESrEAgp88/+1RjhrwS23Q/UXPmCzyJgUfPxJZ24kW/4AiBp
cnAOiEpRir+zuuGrVLaWtxUHvaFZeexfBZCOZl5NXw==
-----END CERTIFICATE-----
"#;
    const TEST_CA_2: &str = r#"-----BEGIN CERTIFICATE-----
MIIBnzCCAUagAwIBAgIUVw8NJ74BtPmwkzCAptigQQ3CCLkwCgYIKoZIzj0EAwIw
LTErMCkGA1UEAwwiUFRTIHN5bnRoZXRpYyBwcm9jZXNzaW5nIHRlc3QgQ0EgMjAg
Fw0yNjEyMTExNTA1MjBaGA8yMTI2MTExNzE1MDUyMFowLTErMCkGA1UEAwwiUFRT
IHN5bnRoZXRpYyBwcm9jZXNzaW5nIHRlc3QgQ0EgMjBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABM+n5MXgDb4wIzcQz1AxcVlogYtZanLqoawf1uSNcH0LtR8xM/ev
TYIpjmyXXPJjJltJXFUHfqbHRxDCHQKhDgyjQjBAMB0GA1UdDgQWBBSsQDxulC7i
QkN/H/RbvX3uy7np+jAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAK
BggqhkjOPQQDAgNHADBEAiA1WnZEGFy2XAwx+rWK55BUx/KaEcnUsh8PRpztwHBj
WwIgBg55VpPX4fXcz22s9kGZOWdpNucmfdKgmM+dMT5uV6Q=
-----END CERTIFICATE-----
"#;

    #[test]
    fn valid_ca_and_bundle_keep_each_independent_stage_enabled_without_runtime() {
        // Ordinary #[test]: certificate validation must not need Tokio or network.
        for (contents, certificate_count) in [
            (TEST_CA.to_owned(), 1),
            (format!("{TEST_CA}{TEST_CA_2}"), 2),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("public-test-ca.pem");
            std::fs::write(&path, &contents).unwrap();
            let bytes = read_ca(path.to_str().unwrap()).unwrap().unwrap();
            assert_eq!(bytes, contents.as_bytes());
            assert_eq!(
                reqwest::Certificate::from_pem_bundle(&bytes).unwrap().len(),
                certificate_count
            );
            for (url_name, key_name, asr_enabled) in [
                ("PTS_ASR_URL", "PTS_ASR_KEY", true),
                ("PTS_LLM_URL", "PTS_LLM_KEY", false),
            ] {
                let result = config(&[
                    (url_name, "https://processing.example"),
                    (key_name, "test-key"),
                    ("PTS_PROCESSING_CA_FILE", path.to_str().unwrap()),
                ]);
                let models = result.models.unwrap();
                assert_eq!(models.asr_enabled(), asr_enabled);
                assert_eq!(models.llm_enabled(), !asr_enabled);
                assert_eq!(
                    if asr_enabled {
                        &models.asr_ca_pem
                    } else {
                        &models.llm_ca_pem
                    }
                    .as_deref(),
                    Some(contents.as_bytes())
                );
                assert_eq!(result.warnings.len(), 1);
                assert_eq!(result.warnings[0]["code"], "NOT_CONFIGURED");
            }
        }
    }

    #[test]
    fn service_ca_is_independent_and_explicit_empty_overrides_legacy() {
        let dir = tempfile::tempdir().unwrap();
        let asr = dir.path().join("asr.pem");
        let llm = dir.path().join("llm.pem");
        std::fs::write(&asr, TEST_CA).unwrap();
        std::fs::write(&llm, TEST_CA_2).unwrap();
        let mut values = vec![
            ("PTS_ASR_URL", "https://asr.example"),
            ("PTS_ASR_KEY", "asr-key"),
            ("PTS_LLM_URL", "https://llm.example"),
            ("PTS_LLM_KEY", "llm-key"),
            ("PTS_ASR_CA_FILE", asr.to_str().unwrap()),
            ("PTS_LLM_CA_FILE", llm.to_str().unwrap()),
            ("PTS_PROCESSING_CA_FILE", "/nonexistent/legacy-secret.pem"),
        ];
        let separate = config(&values);
        assert!(separate.warnings.is_empty());
        let models = separate.models.unwrap();
        assert_eq!(models.asr_ca_pem.as_deref(), Some(TEST_CA.as_bytes()));
        assert_eq!(models.llm_ca_pem.as_deref(), Some(TEST_CA_2.as_bytes()));
        values[4].1 = "/nonexistent/asr-secret.pem";
        let broken = config(&values);
        let models = broken.models.unwrap();
        assert!(!models.asr_enabled());
        assert!(models.llm_enabled());
        assert_eq!(broken.warnings.len(), 1);
        assert_eq!(broken.warnings[0]["stage"], "asr");
        assert_eq!(broken.warnings[0]["code"], "INVALID_CA");
        assert!(!broken.warnings[0].to_string().contains("secret"));
        values[4].1 = "";
        let system_roots = config(&values).models.unwrap();
        assert!(system_roots.asr_enabled());
        assert!(system_roots.asr_ca_pem.is_none());
        // Missing stage ignores its stale CA setting and does not affect the other.
        values[0].1 = "";
        values[4].1 = "/nonexistent/asr-secret.pem";
        let absent = config(&values);
        assert!(absent.models.unwrap().llm_enabled());
        assert_eq!(absent.warnings[0]["code"], "NOT_CONFIGURED");
        // LTT aliases are accepted; a present PTS empty value still wins.
        values[4].0 = "LTT_ASR_CA_FILE";
        values[4].1 = asr.to_str().unwrap();
        values[0].1 = "https://asr.example";
        assert_eq!(
            config(&values).models.unwrap().asr_ca_pem.as_deref(),
            Some(TEST_CA.as_bytes())
        );
        values.push(("PTS_ASR_CA_FILE", ""));
        assert!(config(&values).models.unwrap().asr_ca_pem.is_none());
    }

    #[test]
    fn legacy_variables_remain_accepted_and_present_pts_values_win() {
        let values = [
            ("LTT_ASR_URL", "https://asr.example"),
            ("LTT_ASR_KEY", "old-key"),
        ];
        assert_eq!(config(&values).models.unwrap().asr_key, "old-key");
        let mut current = values.to_vec();
        current.push(("PTS_ASR_KEY", "new-key"));
        assert_eq!(config(&current).models.unwrap().asr_key, "new-key");
        current.push(("PTS_ASR_URL", ""));
        assert!(config(&current).models.is_none());
    }
}
