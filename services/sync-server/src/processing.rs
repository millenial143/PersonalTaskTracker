//! Optional remote model configuration. Synchronization does not require models.
use crate::{Error, Models, Result};
use reqwest::Url;
use std::{env, io::Read, os::unix::fs::OpenOptionsExt, path::Path};

fn configuration(read: impl Fn(&str) -> Option<String>) -> Result<Option<Models>> {
    let get = |name: &str| {
        read(name)
            .or_else(|| {
                name.strip_prefix("PTS_")
                    .and_then(|suffix| read(&format!("LTT_{suffix}")))
            })
            .unwrap_or_default()
    };
    let asr_url = get("PTS_ASR_URL").trim().to_owned();
    let llm_url = get("PTS_LLM_URL").trim().to_owned();
    if asr_url.is_empty() && llm_url.is_empty() {
        return Ok(None);
    }
    if asr_url.is_empty() || llm_url.is_empty() {
        return Err(Error::bad(
            "Set both PTS_ASR_URL and PTS_LLM_URL, or leave both empty for synchronization only",
        ));
    }
    let allow_http = match get("PTS_PROCESSING_ALLOW_HTTP").trim() {
        "" | "false" => false,
        "true" => true,
        _ => {
            return Err(Error::bad(
                "PTS_PROCESSING_ALLOW_HTTP must be true or false",
            ));
        }
    };
    for (name, value) in [("PTS_ASR_URL", &asr_url), ("PTS_LLM_URL", &llm_url)] {
        let parsed = Url::parse(value).map_err(|_| Error::bad(format!("Invalid {name}")))?;
        let loopback = matches!(
            parsed.host_str(),
            Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
        );
        if parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || (parsed.scheme() != "https"
                && !(parsed.scheme() == "http" && (loopback || allow_http)))
        {
            return Err(Error::bad(format!(
                "{name} requires HTTPS without embedded credentials/query/fragment; HTTP needs explicit PTS_PROCESSING_ALLOW_HTTP=true on a trusted network"
            )));
        }
    }
    let asr_key = get("PTS_ASR_KEY").trim().to_owned();
    let llm_key = get("PTS_LLM_KEY").trim().to_owned();
    for (name, key) in [("PTS_ASR_KEY", &asr_key), ("PTS_LLM_KEY", &llm_key)] {
        if key.is_empty()
            || key.len() > 4096
            || key.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(Error::bad(format!(
                "Set a nonempty {name} for the processing service"
            )));
        }
    }
    let ca_path = get("PTS_PROCESSING_CA_FILE");
    let ca_pem = if ca_path.trim().is_empty() {
        None
    } else {
        let path = Path::new(ca_path.trim());
        let mut bytes = vec![];
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let metadata = file.metadata()?;
        if !path.is_absolute() || !metadata.is_file() || metadata.len() > 65536 {
            return Err(Error::bad(
                "Processing CA must be an absolute regular PEM file at most 64 KiB",
            ));
        }
        file.take(65537).read_to_end(&mut bytes)?;
        if bytes.is_empty() || bytes.len() > 65536 {
            return Err(Error::bad(
                "Processing CA must be a PEM certificate at most 64 KiB",
            ));
        }
        reqwest::Certificate::from_pem(&bytes)
            .map_err(|_| Error::bad("Invalid processing CA PEM certificate"))?;
        Some(bytes)
    };
    Ok(Some(Models {
        asr_url,
        asr_key,
        llm_url,
        llm_key,
        ca_pem,
    }))
}

pub fn from_environment() -> Result<Option<Models>> {
    configuration(|name| env::var(name).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config(values: &[(&str, &str)]) -> Result<Option<Models>> {
        let map: HashMap<_, _> = values.iter().copied().collect();
        configuration(|name| map.get(name).map(|value| (*value).to_owned()))
    }

    #[test]
    fn disabled_and_partial_configuration() {
        assert!(config(&[]).unwrap().is_none());
        assert!(
            config(&[("PTS_ASR_URL", " "), ("PTS_LLM_URL", "")])
                .unwrap()
                .is_none()
        );
        assert!(config(&[("PTS_ASR_URL", "https://processing.example")]).is_err());
    }

    #[test]
    fn legacy_variables_remain_accepted_and_pts_has_priority() {
        let values = [
            ("LTT_ASR_URL", "https://legacy-asr.example"),
            ("LTT_LLM_URL", "https://legacy-llm.example"),
            ("LTT_ASR_KEY", "old-asr-key"),
            ("LTT_LLM_KEY", "old-llm-key"),
        ];
        assert_eq!(config(&values).unwrap().unwrap().asr_key, "old-asr-key");
        let mut current = values.to_vec();
        current.push(("PTS_ASR_KEY", "new-asr-key"));
        assert_eq!(config(&current).unwrap().unwrap().asr_key, "new-asr-key");
        current.extend([("PTS_ASR_URL", ""), ("PTS_LLM_URL", "")]);
        assert!(config(&current).unwrap().is_none());
    }

    #[test]
    fn remote_models_require_https_or_explicit_trusted_http() {
        let mut values = vec![
            ("PTS_ASR_URL", "https://processing.example/asr"),
            ("PTS_LLM_URL", "https://processing.example/llm"),
            ("PTS_ASR_KEY", "asr-key"),
            ("PTS_LLM_KEY", "llm-key"),
        ];
        assert!(config(&values).unwrap().is_some());
        values[0].1 = "http://processing.example/asr";
        assert!(config(&values).is_err());
        values.push(("PTS_PROCESSING_ALLOW_HTTP", "true"));
        assert!(config(&values).unwrap().is_some());
        values[0].1 = "https://secret:token@processing.example";
        assert!(config(&values).is_err());
    }
}
