//! Privacy Gate: deterministic secret/PII/path redaction matching `runtime/privacy.py`,
//! plus a local-only safe audit ledger (`runs/privacy_audit.json`) that records redaction
//! and block events WITHOUT ever storing raw secret values.

use crate::store::now_iso_utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_AUDIT_ENTRIES: usize = 200;

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivacyAuditEntry {
    pub id: String,
    pub timestamp: String,
    #[serde(default)]
    pub unix_secs: u64,
    /// `"redacted"` (自动脱敏) or `"blocked"` (敏感拦截)
    pub action: String,
    /// Human-friendly origin, e.g. `"文件读取"`, `"权限审批"`, `"工作流视图"`, `"记忆库"`, `"效果测试"`
    pub source: String,
    /// Human-friendly categories hit, e.g. `["密钥 / 令牌", "IP 地址", "本机路径", "自定义敏感词"]`
    pub categories: Vec<String>,
    pub hit_count: usize,
    /// Strictly post-redaction safe preview (NEVER raw secret text)
    pub preview: String,
}

fn audit_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn audit_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("runs").join("privacy_audit.json")
}

fn load_audit_entries(data_dir: &Path) -> Vec<PrivacyAuditEntry> {
    let path = audit_file_path(data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<PrivacyAuditEntry>>(&raw).unwrap_or_default()
}

fn save_audit_entries(data_dir: &Path, entries: &[PrivacyAuditEntry]) -> Result<(), String> {
    let path = audit_file_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create runs dir failed: {}", e))?;
    }
    let body = serde_json::to_string_pretty(entries)
        .map_err(|e| format!("serialize privacy audit failed: {}", e))?;
    fs::write(&path, body).map_err(|e| format!("write privacy audit failed: {}", e))
}

fn infer_rule_category(repl: &str) -> &'static str {
    let up = repl.to_ascii_uppercase();
    if up.contains("IP") {
        "IP 地址"
    } else if up.contains("SECRET") || up.contains("TOKEN") || up.contains("KEY") {
        "密钥 / 令牌"
    } else if up.contains("USER_HOME") || up.contains("PATH") {
        "本机路径"
    } else if up.contains("EMAIL") || up.contains("PHONE") {
        "联系方式"
    } else if up.contains("PRIVATE") {
        "自定义敏感词"
    } else {
        "规则脱敏"
    }
}

fn extract_safe_preview(redacted: &str) -> String {
    let single = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = single.chars().collect();
    if chars.len() <= 128 {
        return single;
    }
    let anchor_byte = single
        .find("[REDACTED")
        .or_else(|| single.find("<USER_HOME>"))
        .unwrap_or(0);
    let anchor_char = single[..anchor_byte].chars().count();
    let start = anchor_char.saturating_sub(28);
    let end = (start + 120).min(chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&chars[start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

fn append_audit_entry(
    data_dir: &Path,
    action: &str,
    source: &str,
    categories: Vec<String>,
    hit_count: usize,
    safe_preview: String,
) {
    // Only persist when data_dir actually exists on disk (avoid creating phantom temp folders).
    if !data_dir.is_dir() {
        return;
    }
    let _guard = audit_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = load_audit_entries(data_dir);
    let now = now_iso_utc();
    let now_secs = now_unix_secs();
    let src = if source.trim().is_empty() {
        "通用脱敏"
    } else {
        source.trim()
    };

    // Coalesce identical bursts within 3 seconds to keep the log scannable.
    if let Some(last) = entries.last_mut() {
        if last.action == action
            && last.source == src
            && last.preview == safe_preview
            && now_secs.saturating_sub(last.unix_secs) <= 3
        {
            last.hit_count = last.hit_count.saturating_add(hit_count.max(1));
            last.timestamp = now;
            last.unix_secs = now_secs;
            for c in categories {
                if !last.categories.contains(&c) {
                    last.categories.push(c);
                }
            }
            let _ = save_audit_entries(data_dir, &entries);
            return;
        }
    }

    entries.push(PrivacyAuditEntry {
        id: format!("prv_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
        timestamp: now,
        unix_secs: now_secs,
        action: action.to_string(),
        source: src.to_string(),
        categories,
        hit_count: hit_count.max(1),
        preview: safe_preview,
    });
    if entries.len() > MAX_AUDIT_ENTRIES {
        let drop_n = entries.len() - MAX_AUDIT_ENTRIES;
        entries.drain(0..drop_n);
    }
    let _ = save_audit_entries(data_dir, &entries);
}

/// Records a Privacy Mode block/interception event (e.g. sensitive file read or risky tool path).
/// The `raw_detail` is automatically sanitized before storage so no secret or user home path leaks.
pub fn record_privacy_block(data_dir: &Path, source: &str, category: &str, raw_detail: &str) {
    let mut gate = PrivacyGate::from_data_dir(data_dir);
    gate.audit_enabled = false;
    let safe = gate.redact_with_limit(raw_detail, 240);
    let preview = extract_safe_preview(&safe);
    append_audit_entry(
        data_dir,
        "blocked",
        source,
        vec![category.to_string()],
        1,
        preview,
    );
}

pub fn list_privacy_audit(data_dir: &Path, limit: usize) -> Value {
    let gate = PrivacyGate::from_data_dir(data_dir);
    let _guard = audit_lock().lock().unwrap_or_else(|e| e.into_inner());
    let entries = load_audit_entries(data_dir);
    let now_secs = now_unix_secs();
    let day_prefix: String = now_iso_utc().chars().take(10).collect();

    let mut total_events = 0usize;
    let mut today_events = 0usize;
    let mut redacted_events = 0usize;
    let mut blocked_events = 0usize;
    let mut total_hits = 0usize;
    let mut by_category: BTreeMap<String, usize> = BTreeMap::new();

    for e in &entries {
        total_events += 1;
        if e.action == "blocked" {
            blocked_events += 1;
        } else {
            redacted_events += 1;
            total_hits += e.hit_count.max(1);
        }
        let is_today = if e.unix_secs > 0 {
            now_secs.saturating_sub(e.unix_secs) < 86_400
        } else {
            e.timestamp.starts_with(&day_prefix)
        };
        if is_today {
            today_events += 1;
        }
        for c in &e.categories {
            *by_category.entry(c.clone()).or_insert(0) += 1;
        }
    }

    let take_n = limit.clamp(1, MAX_AUDIT_ENTRIES);
    let recent: Vec<&PrivacyAuditEntry> = entries.iter().rev().take(take_n).collect();

    json!({
        "enabled": gate.enabled,
        "summary": {
            "total": total_events,
            "today": today_events,
            "redacted_total": redacted_events,
            "blocked_total": blocked_events,
            "hit_total": total_hits,
            "by_category": by_category,
        },
        "entries": recent,
    })
}

pub fn clear_privacy_audit(data_dir: &Path) -> Result<(), String> {
    let _guard = audit_lock().lock().unwrap_or_else(|e| e.into_inner());
    save_audit_entries(data_dir, &[])
}

/// Interactive self-test endpoint: runs active Privacy Mode rules on a sample string,
/// returning the masked output and hit details (and logging a `"效果测试"` audit row if matched).
pub fn test_privacy_sample(data_dir: &Path, sample_text: &str) -> Value {
    let gate = PrivacyGate::from_data_dir(data_dir).with_source("效果测试");
    let (redacted, hits, cats) = gate.redact_internal(sample_text, gate.max_string_chars.max(2000));
    if gate.enabled && hits > 0 {
        append_audit_entry(
            data_dir,
            "redacted",
            "效果测试",
            cats.clone(),
            hits,
            extract_safe_preview(&redacted),
        );
    }
    json!({
        "enabled": gate.enabled,
        "changed": redacted != sample_text,
        "hit_count": hits,
        "categories": cats,
        "redacted_text": redacted,
    })
}

pub struct PrivacyGate {
    pub enabled: bool,
    pub max_string_chars: usize,
    pub max_list_items: usize,
    data_dir: PathBuf,
    source: String,
    audit_enabled: bool,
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
            data_dir: data_dir.to_path_buf(),
            source: "通用脱敏".to_string(),
            audit_enabled: true,
            keywords,
            regex_rules,
        }
    }

    pub fn with_source(mut self, source: impl Into<String>) -> Self {
        self.source = source.into();
        self
    }

    fn redact_internal(&self, text: &str, max_chars: usize) -> (String, usize, Vec<String>) {
        if text.is_empty() {
            return (String::new(), 0, Vec::new());
        }
        let mut out = text.to_string();
        let mut total_hits = 0usize;
        let mut cats: BTreeSet<String> = BTreeSet::new();

        if self.enabled {
            for kw_re in &self.keywords {
                let n = kw_re.find_iter(&out).count();
                if n > 0 {
                    total_hits += n;
                    cats.insert("自定义敏感词".to_string());
                    out = kw_re.replace_all(&out, "[REDACTED_PRIVATE]").into_owned();
                }
            }
            for (re, repl) in &self.regex_rules {
                let n = re.find_iter(&out).count();
                if n > 0 {
                    total_hits += n;
                    cats.insert(infer_rule_category(repl).to_string());
                    out = re.replace_all(&out, repl.as_str()).into_owned();
                }
            }
        }
        let limit = max_chars.max(100);
        let char_count = out.chars().count();
        if char_count > limit {
            let omitted = char_count - limit;
            let prefix: String = out.chars().take(limit).collect();
            out = format!(
                "{}... [truncated {} chars; full data kept locally]",
                prefix, omitted
            );
        }
        (out, total_hits, cats.into_iter().collect())
    }

    pub fn sanitize_text(&self, text: &str) -> String {
        self.redact_with_limit(text, self.max_string_chars)
    }

    /// Runs all PrivacyGate secret/PII/keyword redaction rules and enforces a caller-chosen
    /// character budget (used by batched workspace MCP tools whose aggregate response is
    /// capped at `<= 8800` chars instead of per-field 1200-char truncation).
    pub fn redact_with_limit(&self, text: &str, max_chars: usize) -> String {
        let (out, hits, cats) = self.redact_internal(text, max_chars);
        if self.enabled && self.audit_enabled && hits > 0 {
            append_audit_entry(
                &self.data_dir,
                "redacted",
                &self.source,
                cats,
                hits,
                extract_safe_preview(&out),
            );
        }
        out
    }

    fn sanitize_json_acc(
        &self,
        value: &Value,
        max_string_chars: usize,
        total_hits: &mut usize,
        cats: &mut BTreeSet<String>,
        first_preview: &mut Option<String>,
    ) -> Value {
        match value {
            Value::String(s) => {
                let (out, hits, item_cats) = self.redact_internal(s, max_string_chars);
                if hits > 0 {
                    *total_hits += hits;
                    for c in item_cats {
                        cats.insert(c);
                    }
                    if first_preview.is_none() {
                        *first_preview = Some(extract_safe_preview(&out));
                    }
                }
                Value::String(out)
            }
            Value::Array(arr) => {
                let mut out: Vec<Value> = arr
                    .iter()
                    .take(self.max_list_items)
                    .map(|v| {
                        self.sanitize_json_acc(v, max_string_chars, total_hits, cats, first_preview)
                    })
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
                    out.insert(
                        k.clone(),
                        self.sanitize_json_acc(v, max_string_chars, total_hits, cats, first_preview),
                    );
                }
                Value::Object(out)
            }
            _ => value.clone(),
        }
    }

    /// Runs all PrivacyGate secret/PII/keyword redaction rules over a JSON tree using a
    /// caller-specified per-string character budget (e.g. `16_000` for SwarmBoard payloads
    /// so long multi-member briefs are never chopped at the default `1200`-char limit while
    /// still redacting 100% of secrets, IPs, paths, and custom keywords).
    pub fn sanitize_json_with_limit(&self, value: &Value, max_string_chars: usize) -> Value {
        if !self.enabled {
            return value.clone();
        }
        let mut total_hits = 0usize;
        let mut cats: BTreeSet<String> = BTreeSet::new();
        let mut first_preview: Option<String> = None;
        let res = self.sanitize_json_acc(
            value,
            max_string_chars,
            &mut total_hits,
            &mut cats,
            &mut first_preview,
        );
        if self.audit_enabled && total_hits > 0 {
            append_audit_entry(
                &self.data_dir,
                "redacted",
                &self.source,
                cats.into_iter().collect(),
                total_hits,
                first_preview.unwrap_or_default(),
            );
        }
        res
    }

    pub fn sanitize_json(&self, value: &Value) -> Value {
        self.sanitize_json_with_limit(value, self.max_string_chars)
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

        let gate = PrivacyGate::from_data_dir(&dir).with_source("文件读取");
        let cleaned = gate.sanitize_text(
            r"Host 192.168.10.22 customer=ACME_CORP api_key=SUPERSECRET999 path=C:\Users\Alice\proj",
        );
        assert!(!cleaned.contains("192.168.10.22"), "got: {}", cleaned);
        assert!(!cleaned.contains("ACME_CORP"), "got: {}", cleaned);
        assert!(!cleaned.contains("SUPERSECRET999"), "got: {}", cleaned);
        assert!(!cleaned.contains("Alice"), "got: {}", cleaned);

        // Audit ledger recorded the redaction WITHOUT leaking any raw secret
        let audit = list_privacy_audit(&dir, 20);
        assert_eq!(audit["summary"]["redacted_total"].as_u64(), Some(1));
        assert_eq!(audit["entries"][0]["source"].as_str(), Some("文件读取"));
        let preview = audit["entries"][0]["preview"].as_str().unwrap_or("");
        assert!(!preview.contains("SUPERSECRET999"), "secret leaked into audit preview: {}", preview);
        assert!(!preview.contains("ACME_CORP"), "keyword leaked into audit preview: {}", preview);
        assert!(!preview.contains("192.168.10.22"), "ip leaked into audit preview: {}", preview);

        // Block recording + clear
        record_privacy_block(&dir, "文件沙箱", "敏感路径", r"C:\Users\Alice\.env");
        let audit2 = list_privacy_audit(&dir, 20);
        assert_eq!(audit2["summary"]["blocked_total"].as_u64(), Some(1));
        assert!(!audit2["entries"][0]["preview"].as_str().unwrap_or("").contains("Alice"));

        clear_privacy_audit(&dir).unwrap();
        let audit3 = list_privacy_audit(&dir, 20);
        assert_eq!(audit3["summary"]["total"].as_u64(), Some(0));

        let long_s = "x".repeat(200);
        let trunc = gate.sanitize_text(&long_s);
        assert!(trunc.contains("truncated 80 chars"), "got: {}", trunc);

        let arr = json!([1, 2, 3, 4, 5, 6, 7]);
        let clean_arr = gate.sanitize_json(&arr);
        assert_eq!(clean_arr.as_array().unwrap().len(), 6);
        assert!(clean_arr[5].as_str().unwrap().contains("2 more items"));

        // sanitize_json_with_limit preserves long payloads up to caller budget while still redacting secrets/IPs/keywords
        let long_payload = json!({
            "brief": format!(
                "{} host=10.20.30.40 customer=ACME_CORP api_key=MYSECRETKEY9999 {}",
                "A".repeat(1600),
                "B".repeat(1600)
            )
        });
        let default_capped = gate.sanitize_json(&long_payload);
        assert!(
            default_capped["brief"]
                .as_str()
                .unwrap()
                .contains("truncated"),
            "default sanitize_json must keep enforcing max_string_chars"
        );
        let wide = gate.sanitize_json_with_limit(&long_payload, 16_000);
        let wide_s = wide["brief"].as_str().unwrap();
        assert!(!wide_s.contains("truncated"), "wide limit must not truncate 3200-char string");
        assert!(wide_s.starts_with(&"A".repeat(64)) && wide_s.ends_with(&"B".repeat(64)));
        assert!(!wide_s.contains("10.20.30.40"));
        assert!(!wide_s.contains("ACME_CORP"));
        assert!(!wide_s.contains("MYSECRETKEY9999"));
        assert!(wide_s.contains("[REDACTED_IP]"));
        assert!(wide_s.contains("[REDACTED_PRIVATE]"));
        assert!(wide_s.contains("[REDACTED_SECRET]"));

        let _ = fs::remove_dir_all(&dir);
    }
}
