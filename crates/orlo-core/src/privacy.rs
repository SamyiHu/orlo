//! Privacy Gate: deterministic secret/PII/path redaction matching `runtime/privacy.py`.

use regex::Regex;
use serde_json::Value;
use std::fs;
use std::path::Path;

pub struct PrivacyGate {
    pub enabled: bool,
    pub max_string_chars: usize,
    pub max_list_items: usize,
    keywords: Vec<Regex>,
    regex_rules: Vec<(Regex, String)>,
}

impl PrivacyGate {
    pub fn from_data_dir(data_dir: &Path) -> Self {
        let cfg_path = data_dir.join("registry").join("privacy.json");
        let parsed = fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());

        let enabled = parsed
            .as_ref()
            .and_then(|v| v.get("enabled").and_then(|b| b.as_bool()))
            .unwrap_or(true);
        let max_string_chars = parsed
            .as_ref()
            .and_then(|v| v.get("max_string_chars").and_then(|n| n.as_u64()))
            .map(|n| n.clamp(100, 20000) as usize)
            .unwrap_or(1200);
        let max_list_items = parsed
            .as_ref()
            .and_then(|v| v.get("max_list_items").and_then(|n| n.as_u64()))
            .map(|n| n.clamp(5, 500) as usize)
            .unwrap_or(30);

        let mut keywords = Vec::new();
        if let Some(arr) = parsed
            .as_ref()
            .and_then(|v| v.get("redact_keywords").and_then(|a| a.as_array()))
        {
            for item in arr {
                if let Some(kw) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if let Ok(re) = Regex::new(&format!("(?i){}", regex::escape(kw))) {
                        keywords.push(re);
                    }
                }
            }
        }

        let mut regex_rules = Vec::new();
        if let Some(arr) = parsed
            .as_ref()
            .and_then(|v| v.get("redact_regex").and_then(|a| a.as_array()))
        {
            for rule in arr {
                if let Some(pat) = rule.get("pattern").and_then(|p| p.as_str()) {
                    let repl = rule
                        .get("replacement")
                        .and_then(|r| r.as_str())
                        .unwrap_or("[REDACTED]");
                    if let Ok(re) = Regex::new(pat) {
                        regex_rules.push((re, repl.to_string()));
                    }
                }
            }
        } else {
            let defaults = [
                (r"\b(?:\d{1,3}\.){3}\d{1,3}\b", "[REDACTED_IP]"),
                (
                    r"(?i)(?:api[_-]?key|token|secret)\s*[:=]\s*['\x22]?[A-Za-z0-9_\-]{8,}['\x22]?",
                    "[REDACTED_SECRET]",
                ),
                (r"[A-Za-z]:\\Users\\[^\\/\s\x22']+", "<USER_HOME>"),
            ];
            for (pat, repl) in defaults {
                if let Ok(re) = Regex::new(pat) {
                    regex_rules.push((re, repl.to_string()));
                }
            }
        }

        Self {
            enabled,
            max_string_chars,
            max_list_items,
            keywords,
            regex_rules,
        }
    }

    pub fn sanitize_text(&self, text: &str) -> String {
        self.redact_with_limit(text, self.max_string_chars)
    }

    /// Runs all PrivacyGate secret/PII/keyword redaction rules and enforces a caller-chosen
    /// character budget (used by batched workspace MCP tools whose aggregate response is
    /// capped at `<= 8800` chars instead of per-field 1200-char truncation).
    pub fn redact_with_limit(&self, text: &str, max_chars: usize) -> String {
        if text.is_empty() {
            return String::new();
        }
        let mut out = text.to_string();
        if self.enabled {
            for kw_re in &self.keywords {
                out = kw_re.replace_all(&out, "[REDACTED_PRIVATE]").into_owned();
            }
            for (re, repl) in &self.regex_rules {
                out = re.replace_all(&out, repl.as_str()).into_owned();
            }
        }
        let limit = max_chars.max(100);
        let char_count = out.chars().count();
        if char_count > limit {
            let omitted = char_count - limit;
            let prefix: String = out.chars().take(limit).collect();
            return format!(
                "{}... [truncated {} chars; full data kept locally]",
                prefix, omitted
            );
        }
        out
    }

    pub fn sanitize_json(&self, value: &Value) -> Value {
        if !self.enabled {
            return value.clone();
        }
        match value {
            Value::String(s) => Value::String(self.sanitize_text(s)),
            Value::Array(arr) => {
                let mut out: Vec<Value> = arr
                    .iter()
                    .take(self.max_list_items)
                    .map(|v| self.sanitize_json(v))
                    .collect();
                if arr.len() > self.max_list_items {
                    out.push(Value::String(format!(
                        "... [{} more items kept locally]",
                        arr.len() - self.max_list_items
                    )));
                }
                Value::Array(out)
            }
            Value::Object(map) => {
                let mut out = serde_json::Map::with_capacity(map.len());
                for (k, v) in map {
                    out.insert(k.clone(), self.sanitize_json(v));
                }
                Value::Object(out)
            }
            _ => value.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_ip_secrets_paths_keywords_and_truncates() {
        let dir = std::env::temp_dir().join(format!("ade_priv_{}", uuid::Uuid::new_v4()));
        let reg = dir.join("registry");
        fs::create_dir_all(&reg).unwrap();
        fs::write(
            reg.join("privacy.json"),
            json!({
                "enabled": true,
                "max_string_chars": 120,
                "max_list_items": 5,
                "redact_keywords": ["ACME_CORP"]
            })
            .to_string(),
        )
        .unwrap();

        let gate = PrivacyGate::from_data_dir(&dir);
        let cleaned = gate.sanitize_text(
            r"Host 192.168.10.22 customer=ACME_CORP api_key=SUPERSECRET999 path=C:\Users\Alice\proj",
        );
        assert!(!cleaned.contains("192.168.10.22"), "got: {}", cleaned);
        assert!(!cleaned.contains("ACME_CORP"), "got: {}", cleaned);
        assert!(!cleaned.contains("SUPERSECRET999"), "got: {}", cleaned);
        assert!(!cleaned.contains("Alice"), "got: {}", cleaned);

        let long_s = "x".repeat(200);
        let trunc = gate.sanitize_text(&long_s);
        assert!(trunc.contains("truncated 80 chars"), "got: {}", trunc);

        let arr = json!([1, 2, 3, 4, 5, 6, 7]);
        let clean_arr = gate.sanitize_json(&arr);
        assert_eq!(clean_arr.as_array().unwrap().len(), 6);
        assert!(clean_arr[5].as_str().unwrap().contains("2 more items"));

        let _ = fs::remove_dir_all(&dir);
    }
}
