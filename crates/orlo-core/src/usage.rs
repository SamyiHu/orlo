//! Extensible Usage & Quota Statistics Registry (`http_json`, `command`, `manual_push`).
//!
//! 100% parity with `runtime/usage_providers.py` and `runtime/routes/usage.py`.

use crate::git::truncate_head_chars;
use futures_util::future::join_all;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;
use tokio::sync::Mutex;

const CACHE_TTL: Duration = Duration::from_secs(300);
const DISK_CACHE_MAX_AGE_SECS: f64 = 86_400.0;

/// Pure-Rust ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SSZ`) -> Unix timestamp (seconds).
fn parse_iso_utc_unix(ts: &str) -> Option<i64> {
    let clean = ts.trim().trim_end_matches('Z');
    let (date_part, time_part) = clean.split_once('T')?;
    let mut d_it = date_part.split('-');
    let y: i64 = d_it.next()?.parse().ok()?;
    let m: i64 = d_it.next()?.parse().ok()?;
    let d: i64 = d_it.next()?.parse().ok()?;
    let time_no_frac = time_part.split('.').next().unwrap_or(time_part);
    let mut t_it = time_no_frac.split(':');
    let hh: i64 = t_it.next()?.parse().ok()?;
    let mm: i64 = t_it.next()?.parse().ok()?;
    let ss: i64 = t_it.next().unwrap_or("0").parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    // Howard Hinnant's civil-to-days algorithm
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3_600 + mm * 60 + ss)
}

pub fn format_reset_in_from_iso(iso_ts: &str, now_unix_secs: i64) -> Option<String> {
    let target = parse_iso_utc_unix(iso_ts)?;
    let diff = target - now_unix_secs;
    if diff <= 0 {
        return Some("即将重置".to_string());
    }
    let total_mins = (diff + 30) / 60;
    let days = total_mins / (24 * 60);
    let hours = (total_mins % (24 * 60)) / 60;
    let mins = total_mins % 60;
    if days > 0 {
        if hours > 0 {
            Some(format!("{}天 {}小时", days, hours))
        } else {
            Some(format!("{}天", days))
        }
    } else if hours > 0 {
        if mins > 0 {
            Some(format!("{}小时 {}分", hours, mins))
        } else {
            Some(format!("{}小时", hours))
        }
    } else {
        Some(format!("{}分钟", mins.max(1)))
    }
}

fn friendly_bucket_label(raw: &str) -> String {
    match raw.trim() {
        "Weekly Limit Remaining" => "周额度".to_string(),
        "Five Hour Limit Remaining" => "5 小时额度".to_string(),
        other => other.to_string(),
    }
}

fn friendly_group_label(raw: &str) -> String {
    match raw.trim() {
        "Gemini Models" => "Antigravity · Gemini 模型".to_string(),
        "Claude and GPT models" => "Antigravity · Claude / GPT".to_string(),
        other => other.to_string(),
    }
}

fn find_agy_binary() -> Option<PathBuf> {
    let exe_names: &[&str] = if cfg!(windows) {
        &["agy.exe", "agy.cmd", "agy"]
    } else {
        &["agy"]
    };
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in exe_names {
                let cand = dir.join(name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    let home = std::env::var("USERPROFILE")
        .ok()
        .or_else(|| std::env::var("HOME").ok())
        .map(PathBuf::from)?;
    for rel in [".gemini/bin/agy.exe", ".gemini/bin/agy"] {
        let cand = home.join(rel);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn has_deepseek_api_key() -> bool {
    std::env::var("DEEPSEEK_API_KEY")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

fn env_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}").expect("valid env regex"))
}

fn unix_now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn expand_env(value: &str) -> String {
    env_re()
        .replace_all(value, |caps: &regex::Captures| {
            let name = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            std::env::var(name).unwrap_or_default()
        })
        .into_owned()
}

pub fn extract_path<'a>(obj: &'a Value, dot_path: &str) -> Option<&'a Value> {
    if dot_path.is_empty() {
        return Some(obj);
    }
    let mut cur = obj;
    for part in dot_path.split('.') {
        match cur {
            Value::Object(map) => cur = map.get(part)?,
            Value::Array(arr) => {
                let idx = part.parse::<usize>().ok()?;
                cur = arr.get(idx)?;
            }
            _ => return None,
        }
    }
    Some(cur)
}

fn as_f64(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
}

pub fn normalize_bucket(raw: &Map<String, Value>, idx: usize) -> Value {
    let used = raw.get("used").cloned().unwrap_or(Value::Null);
    let limit = raw.get("limit").cloned().unwrap_or(Value::Null);
    let mut left_pct = raw.get("left_percent").and_then(as_f64);
    if left_pct.is_none() {
        if let Some(frac) = raw.get("remaining_fraction").and_then(as_f64) {
            left_pct = Some((frac * 100.0).clamp(0.0, 100.0));
        }
    }
    if left_pct.is_none() {
        if let Some(up) = raw.get("used_percent").and_then(as_f64) {
            left_pct = Some((100.0 - up).clamp(0.0, 100.0));
        }
    }
    if left_pct.is_none() {
        if let (Some(u), Some(lim)) = (as_f64(&used), as_f64(&limit)) {
            if lim > 0.0 {
                left_pct = Some(((1.0 - u / lim) * 100.0).clamp(0.0, 100.0));
            }
        }
    }
    let left_val = match left_pct {
        Some(p) => json!(((p.clamp(0.0, 100.0)) * 10.0).round() / 10.0),
        None => Value::Null,
    };

    let id = raw
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("bucket_{}", idx));
    let label = raw
        .get("label")
        .or_else(|| raw.get("name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(friendly_bucket_label)
        .unwrap_or_else(|| format!("额度 {}", idx + 1));
    let reset_at = raw
        .get("reset_at")
        .or_else(|| raw.get("reset_time"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut reset_in = raw
        .get("reset_in")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if reset_in.is_empty() && !reset_at.is_empty() {
        let now_s = unix_now() as i64;
        if let Some(rel) = format_reset_in_from_iso(&reset_at, now_s) {
            reset_in = rel;
        }
    }
    let value_text = raw
        .get("value_text")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let sub_text = raw
        .get("sub_text")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    json!({
        "id": id,
        "label": label,
        "left_percent": left_val,
        "used": used,
        "limit": limit,
        "unit": raw.get("unit").and_then(|v| v.as_str()).unwrap_or(""),
        "reset_in": reset_in,
        "reset_at": reset_at,
        "value_text": value_text,
        "sub_text": sub_text,
    })
}

pub fn normalize_groups_payload(
    payload: &Value,
    provider_id: &str,
    default_label: &str,
    source: &str,
) -> Vec<Value> {
    let now = unix_now();
    // Unwrap `agy usage --json` envelope `{ "command": { "data": { "groups": [...] } } }`
    let effective_payload = payload
        .get("command")
        .and_then(|c| c.get("data"))
        .filter(|d| d.is_object())
        .unwrap_or(payload);

    if let Some(obj) = effective_payload.as_object() {
        // Native DeepSeek `/user/balance` payload: `{ is_available, balance_infos: [...] }`
        if let Some(bal_arr) = obj.get("balance_infos").and_then(|v| v.as_array()) {
            let is_avail = obj
                .get("is_available")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let mut buckets = Vec::new();
            for (idx, item) in bal_arr.iter().enumerate() {
                let Some(bm) = item.as_object() else {
                    continue;
                };
                let currency = bm
                    .get("currency")
                    .and_then(|v| v.as_str())
                    .unwrap_or("CNY");
                let sym = match currency {
                    "CNY" => "¥",
                    "USD" => "$",
                    _ => "",
                };
                let total_s = bm
                    .get("total_balance")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or_else(|| bm.get("total_balance").and_then(|v| v.as_f64()).map(|f| format!("{:.2}", f)))
                    .unwrap_or_else(|| "0.00".to_string());
                let granted_s = bm
                    .get("granted_balance")
                    .and_then(|v| v.as_str())
                    .unwrap_or("0.00");
                let topped_s = bm
                    .get("topped_up_balance")
                    .and_then(|v| v.as_str())
                    .unwrap_or("0.00");
                let sub = if !is_avail {
                    "余额不足 / 不可用".to_string()
                } else {
                    format!("充值 {}{} · 赠送 {}{}", sym, topped_s, sym, granted_s)
                };
                buckets.push(json!({
                    "id": format!("deepseek-{}", currency.to_ascii_lowercase()),
                    "label": format!("API 余额 ({})", currency),
                    "left_percent": Value::Null,
                    "used": total_s.parse::<f64>().ok().map(|v| json!(v)).unwrap_or(Value::Null),
                    "limit": Value::Null,
                    "unit": currency,
                    "reset_in": "",
                    "reset_at": "",
                    "value_text": format!("{}{}", sym, total_s),
                    "sub_text": sub,
                }));
                let _ = idx;
            }
            return vec![json!({
                "provider_id": provider_id,
                "group_id": format!("{}_balance", provider_id),
                "label": if default_label.is_empty() { "DeepSeek API" } else { default_label },
                "source": source,
                "updated_at": now,
                "error": Value::Null,
                "buckets": buckets,
            })];
        }

        if let Some(groups_arr) = obj.get("groups").and_then(|v| v.as_array()) {
            let mut out = Vec::new();
            for (g_idx, g) in groups_arr.iter().enumerate() {
                let Some(g_obj) = g.as_object() else {
                    continue;
                };
                let buckets: Vec<Value> = g_obj
                    .get("buckets")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .enumerate()
                            .filter_map(|(i, b)| b.as_object().map(|m| normalize_bucket(m, i)))
                            .collect()
                    })
                    .unwrap_or_default();
                let gid = g_obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("{}_{}", provider_id, g_idx));
                let glabel = g_obj
                    .get("label")
                    .or_else(|| g_obj.get("name"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(friendly_group_label)
                    .unwrap_or_else(|| default_label.to_string());
                let updated = g_obj
                    .get("updated_at")
                    .and_then(as_f64)
                    .or_else(|| obj.get("updated_at").and_then(as_f64))
                    .unwrap_or(now);
                out.push(json!({
                    "provider_id": provider_id,
                    "group_id": gid,
                    "label": glabel,
                    "source": source,
                    "updated_at": updated,
                    "error": g_obj.get("error").cloned().unwrap_or(Value::Null),
                    "buckets": buckets,
                }));
            }
            return out;
        }
        if let Some(raw_buckets) = obj.get("buckets").and_then(|v| v.as_array()) {
            let label = obj
                .get("label")
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(friendly_group_label)
                .unwrap_or_else(|| default_label.to_string());
            let updated = obj.get("updated_at").and_then(as_f64).unwrap_or(now);
            let buckets: Vec<Value> = raw_buckets
                .iter()
                .enumerate()
                .filter_map(|(i, b)| b.as_object().map(|m| normalize_bucket(m, i)))
                .collect();
            return vec![json!({
                "provider_id": provider_id,
                "group_id": provider_id,
                "label": label,
                "source": source,
                "updated_at": updated,
                "error": Value::Null,
                "buckets": buckets,
            })];
        }
        return Vec::new();
    }

    if let Some(raw_buckets) = effective_payload.as_array() {
        let buckets: Vec<Value> = raw_buckets
            .iter()
            .enumerate()
            .filter_map(|(i, b)| b.as_object().map(|m| normalize_bucket(m, i)))
            .collect();
        return vec![json!({
            "provider_id": provider_id,
            "group_id": provider_id,
            "label": default_label,
            "source": source,
            "updated_at": now,
            "error": Value::Null,
            "buckets": buckets,
        })];
    }
    Vec::new()
}

struct UsageQuotaInner {
    config_path: PathBuf,
    push_path: PathBuf,
    disk_cache_path: PathBuf,
    http_client: reqwest::Client,
    cache: Mutex<HashMap<String, (Instant, Vec<Value>)>>,
    disk_seeded: Mutex<bool>,
    provider_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    bg_refreshing: AtomicBool,
    auto_discover: bool,
}

struct BgRefreshGuard(Arc<UsageQuotaInner>);

impl Drop for BgRefreshGuard {
    fn drop(&mut self) {
        self.0.bg_refreshing.store(false, Ordering::SeqCst);
    }
}

pub struct UsageQuotaRegistry {
    inner: Arc<UsageQuotaInner>,
}

impl UsageQuotaRegistry {
    pub fn new(data_dir: PathBuf) -> Self {
        let env_disabled = std::env::var("WF_DISABLE_BUILTIN_QUOTAS")
            .map(|v| v.trim() == "1" || v.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        Self::new_with_auto_discover(data_dir, !cfg!(test) && !env_disabled)
    }

    pub fn new_with_auto_discover(data_dir: PathBuf, auto_discover: bool) -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            inner: Arc::new(UsageQuotaInner {
                config_path: data_dir.join("registry").join("usage_providers.local.json"),
                push_path: data_dir.join(".state").join("usage_quotas_push.json"),
                disk_cache_path: data_dir.join(".state").join("usage_quotas_cache.json"),
                http_client,
                cache: Mutex::new(HashMap::new()),
                disk_seeded: Mutex::new(false),
                provider_locks: Mutex::new(HashMap::new()),
                bg_refreshing: AtomicBool::new(false),
                auto_discover,
            }),
        }
    }

    fn list_user_providers(&self) -> Vec<Value> {
        let Ok(text) = fs::read_to_string(&self.inner.config_path) else {
            return Vec::new();
        };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else {
            return Vec::new();
        };
        let items = if let Some(arr) = raw.get("providers").and_then(|v| v.as_array()) {
            arr
        } else if let Some(arr) = raw.as_array() {
            arr
        } else {
            return Vec::new();
        };
        items
            .iter()
            .filter(|p| {
                p.as_object()
                    .and_then(|o| o.get("id"))
                    .and_then(|v| v.as_str())
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
            })
            .cloned()
            .collect()
    }

    fn list_builtin_providers(&self) -> Vec<Value> {
        if !self.inner.auto_discover {
            return Vec::new();
        }
        let mut builtins = Vec::new();
        if let Some(agy_bin) = find_agy_binary() {
            builtins.push(json!({
                "id": "agy-builtin",
                "label": "Antigravity (agy usage)",
                "kind": "command",
                "builtin": true,
                "enabled": true,
                "description": "自动调用本机官方 agy usage --json 获取实时模型额度",
                "command": agy_bin.to_string_lossy().to_string(),
                "args": ["usage", "--json"],
                "timeout_sec": 12,
            }));
        }
        if has_deepseek_api_key() {
            builtins.push(json!({
                "id": "deepseek-balance",
                "label": "DeepSeek API 余额",
                "kind": "http_json",
                "builtin": true,
                "enabled": true,
                "description": "使用环境变量 DEEPSEEK_API_KEY 查询官方 /user/balance",
                "url": "https://api.deepseek.com/user/balance",
                "method": "GET",
                "headers": { "Authorization": "Bearer ${DEEPSEEK_API_KEY}" },
                "json_path": "",
                "timeout_sec": 8,
            }));
        }
        builtins
    }

    pub fn list_providers(&self) -> Vec<Value> {
        let user_items = self.list_user_providers();
        let user_map: HashMap<String, Value> = user_items
            .iter()
            .filter_map(|p| {
                p.get("id")
                    .and_then(|v| v.as_str())
                    .map(|id| (id.to_string(), p.clone()))
            })
            .collect();

        let mut merged: Vec<Value> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        for b in self.list_builtin_providers() {
            let pid = b.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            seen.insert(pid.clone());
            if let Some(ov) = user_map.get(&pid) {
                if ov.get("builtin_disabled").and_then(|v| v.as_bool()).unwrap_or(false) {
                    continue;
                }
                merged.push(ov.clone());
            } else {
                merged.push(b);
            }
        }
        for u in user_items {
            let pid = u.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if seen.contains(&pid)
                || u.get("builtin_disabled").and_then(|v| v.as_bool()).unwrap_or(false)
            {
                continue;
            }
            merged.push(u);
        }
        merged
    }

    fn save_providers(&self, providers: &[Value]) -> Result<(), String> {
        if let Some(parent) = self.inner.config_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = json!({ "providers": providers });
        let text = serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?;
        fs::write(&self.inner.config_path, text).map_err(|e| e.to_string())
    }

    pub async fn upsert_provider(&self, payload: &Value) -> Result<Value, String> {
        let Some(obj) = payload.as_object() else {
            return Err("JSON object required".to_string());
        };
        let pid = obj
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if pid.is_empty() {
            return Err("provider id is required".to_string());
        }
        let kind = obj
            .get("kind")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("manual_push");
        if !matches!(kind, "http_json" | "command" | "manual_push") {
            return Err("kind must be http_json, command, or manual_push".to_string());
        }
        let timeout_sec = obj
            .get("timeout_sec")
            .and_then(|v| v.as_i64())
            .unwrap_or(8)
            .clamp(2, 30);
        let record = json!({
            "id": pid,
            "label": obj.get("label").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(pid),
            "kind": kind,
            "enabled": obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
            "description": obj.get("description").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "url": obj.get("url").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "method": obj.get("method").and_then(|v| v.as_str()).unwrap_or("GET").to_ascii_uppercase(),
            "headers": obj.get("headers").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
            "json_path": obj.get("json_path").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "command": obj.get("command").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "args": obj.get("args").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
            "timeout_sec": timeout_sec,
            "updated_at": unix_now(),
        });

        let mut items = self.list_user_providers();
        if let Some(slot) = items
            .iter_mut()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(pid))
        {
            *slot = record.clone();
        } else {
            items.push(record.clone());
        }
        self.save_providers(&items)?;
        self.inner.cache.lock().await.remove(pid);
        Ok(record)
    }

    pub async fn delete_provider(&self, provider_id: &str) -> bool {
        let mut items = self.list_user_providers();
        let before = items.len();
        items.retain(|p| p.get("id").and_then(|v| v.as_str()) != Some(provider_id));
        let is_builtin = self
            .list_builtin_providers()
            .iter()
            .any(|b| b.get("id").and_then(|v| v.as_str()) == Some(provider_id));
        if is_builtin {
            items.push(json!({
                "id": provider_id,
                "enabled": false,
                "builtin_disabled": true,
            }));
            let _ = self.save_providers(&items);
            self.inner.cache.lock().await.remove(provider_id);
            return true;
        }
        if items.len() == before {
            return false;
        }
        let _ = self.save_providers(&items);
        self.inner.cache.lock().await.remove(provider_id);
        true
    }

    fn load_pushed_inner(push_path: &PathBuf) -> Map<String, Value> {
        fs::read_to_string(push_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }

    fn load_pushed(&self) -> Map<String, Value> {
        Self::load_pushed_inner(&self.inner.push_path)
    }

    fn save_pushed(&self, map: &Map<String, Value>) {
        if let Some(parent) = self.inner.push_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string_pretty(&Value::Object(map.clone())) {
            let _ = fs::write(&self.inner.push_path, text);
        }
    }

    async fn seed_from_disk_if_needed(inner: &Arc<UsageQuotaInner>) {
        let mut seeded = inner.disk_seeded.lock().await;
        if *seeded {
            return;
        }
        *seeded = true;
        drop(seeded);

        let Ok(text) = fs::read_to_string(&inner.disk_cache_path) else {
            return;
        };
        let Ok(raw) = serde_json::from_str::<Value>(&text) else {
            return;
        };
        let Some(entries) = raw.get("providers").and_then(|v| v.as_object()) else {
            return;
        };
        let now_unix = unix_now();
        let now_inst = Instant::now();
        let mut cache_guard = inner.cache.lock().await;
        for (pid, entry) in entries {
            if cache_guard.contains_key(pid) {
                continue;
            }
            let saved_at = entry.get("saved_at").and_then(as_f64).unwrap_or(0.0);
            let age_secs = (now_unix - saved_at).max(0.0);
            if age_secs > DISK_CACHE_MAX_AGE_SECS {
                continue;
            }
            if let Some(groups) = entry.get("groups").and_then(|v| v.as_array()) {
                // Reconstruct approximate Instant; if process uptime < age, mark as stale so SWR refreshes
                let age_dur = Duration::from_secs_f64(age_secs.min(CACHE_TTL.as_secs_f64() + 10.0));
                let ts = now_inst
                    .checked_sub(age_dur)
                    .unwrap_or_else(|| now_inst.checked_sub(CACHE_TTL).unwrap_or(now_inst));
                cache_guard.insert(pid.clone(), (ts, groups.clone()));
            }
        }
    }

    async fn save_disk_cache(inner: &Arc<UsageQuotaInner>) {
        let now_unix = unix_now();
        let snapshot: Map<String, Value> = {
            let guard = inner.cache.lock().await;
            let mut m = Map::new();
            for (pid, (ts, groups)) in guard.iter() {
                let saved_at = (now_unix - ts.elapsed().as_secs_f64()).max(0.0);
                m.insert(
                    pid.clone(),
                    json!({
                        "saved_at": saved_at,
                        "groups": groups,
                    }),
                );
            }
            m
        };
        let path = inner.disk_cache_path.clone();
        let body = json!({
            "version": 1,
            "updated_at": now_unix,
            "providers": snapshot,
        });
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(text) = serde_json::to_string_pretty(&body) {
                let tmp = path.with_extension("json.tmp");
                if fs::write(&tmp, &text).is_ok() {
                    let _ = fs::rename(&tmp, &path).or_else(|_| fs::write(&path, &text));
                }
            }
        })
        .await;
    }

    async fn provider_lock(inner: &Arc<UsageQuotaInner>, pid: &str) -> Arc<Mutex<()>> {
        let mut guard = inner.provider_locks.lock().await;
        Arc::clone(
            guard
                .entry(pid.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    pub async fn push_quota_snapshot(&self, payload: &Value) -> Vec<Value> {
        let pid = payload
            .get("provider_id")
            .or_else(|| payload.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("custom");
        let label = payload
            .get("label")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(pid);
        let groups = normalize_groups_payload(payload, pid, label, "manual_push");
        let mut store = self.load_pushed();
        store.insert(
            pid.to_string(),
            json!({
                "provider_id": pid,
                "label": label,
                "updated_at": unix_now(),
                "groups": groups,
            }),
        );
        self.save_pushed(&store);
        self.inner.cache.lock().await.remove(pid);
        groups
    }

    pub async fn fetch_provider(&self, prov: &Value, force: bool) -> Vec<Value> {
        Self::seed_from_disk_if_needed(&self.inner).await;
        Self::fetch_provider_inner(&self.inner, prov, force).await
    }

    async fn fetch_provider_inner(
        inner: &Arc<UsageQuotaInner>,
        prov: &Value,
        force: bool,
    ) -> Vec<Value> {
        let pid = prov.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let label = prov.get("label").and_then(|v| v.as_str()).unwrap_or(pid);
        let kind = prov
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("manual_push");
        let now_unix = unix_now();

        if kind == "manual_push" {
            let pushed = Self::load_pushed_inner(&inner.push_path);
            if let Some(groups) = pushed
                .get(pid)
                .and_then(|e| e.get("groups"))
                .and_then(|v| v.as_array())
            {
                return groups.clone();
            }
            return vec![json!({
                "provider_id": pid,
                "group_id": pid,
                "label": label,
                "source": "manual_push",
                "updated_at": now_unix,
                "error": Value::Null,
                "buckets": [],
            })];
        }

        if !force {
            let guard = inner.cache.lock().await;
            if let Some((ts, cached)) = guard.get(pid) {
                if ts.elapsed() < CACHE_TTL {
                    return cached.clone();
                }
            }
        }

        // Single-flight lock per provider to avoid duplicate 6s subprocesses
        let lock = Self::provider_lock(inner, pid).await;
        let _sf_guard = lock.lock().await;

        if !force {
            let guard = inner.cache.lock().await;
            if let Some((ts, cached)) = guard.get(pid) {
                if ts.elapsed() < CACHE_TTL {
                    return cached.clone();
                }
            }
        }

        let timeout = Duration::from_secs(
            prov.get("timeout_sec")
                .and_then(|v| v.as_u64())
                .unwrap_or(8)
                .clamp(2, 30),
        );

        let raw_result: Result<Value, String> = if kind == "http_json" {
            async {
                let raw_url = prov.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                let url = expand_env(raw_url);
                if url.is_empty() {
                    return Err("未配置 URL".to_string());
                }
                let method_str = prov
                    .get("method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("GET")
                    .to_ascii_uppercase();
                let method = reqwest::Method::from_bytes(method_str.as_bytes())
                    .unwrap_or(reqwest::Method::GET);
                let mut req = inner
                    .http_client
                    .request(method, &url)
                    .timeout(timeout)
                    .header("Accept", "application/json")
                    .header("User-Agent", "WorkflowADE/2.0");
                if let Some(hdrs) = prov.get("headers").and_then(|v| v.as_object()) {
                    for (k, v) in hdrs {
                        if let Some(vs) = v.as_str() {
                            req = req.header(k.as_str(), expand_env(vs));
                        }
                    }
                }
                let resp = req.send().await.map_err(|e| e.to_string())?;
                let text = resp.text().await.map_err(|e| e.to_string())?;
                let parsed: Value =
                    serde_json::from_str(&text).map_err(|e| format!("JSON parse error: {}", e))?;
                let jpath = prov
                    .get("json_path")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if !jpath.is_empty() {
                    Ok(extract_path(&parsed, jpath).cloned().unwrap_or(Value::Null))
                } else {
                    Ok(parsed)
                }
            }
            .await
        } else if kind == "command" {
            async {
                let cmd_str = prov
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if cmd_str.is_empty() {
                    return Err("未配置本地命令".to_string());
                }
                let args: Vec<String> = prov
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut cmd = if cfg!(target_os = "windows") && args.is_empty() && cmd_str.contains(' ')
                {
                    let mut c = Command::new("cmd");
                    #[cfg(target_os = "windows")]
                    {
                        c.arg("/S").arg("/C").raw_arg(format!("\"{}\"", cmd_str));
                    }
                    c
                } else {
                    let mut c = Command::new(cmd_str);
                    c.args(&args);
                    c
                };
                cmd.stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true);
                #[cfg(target_os = "windows")]
                {
                    const CREATE_NO_WINDOW: u32 = 0x08000000;
                    cmd.creation_flags(CREATE_NO_WINDOW);
                }
                let out = tokio::time::timeout(timeout, cmd.output())
                    .await
                    .map_err(|_| format!("命令执行超时（>{}s）", timeout.as_secs()))?
                    .map_err(|e| e.to_string())?;
                let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                if !out.status.success() {
                    let code = out.status.code().unwrap_or(-1);
                    let tail_src = if !stderr.trim().is_empty() {
                        stderr.trim()
                    } else {
                        stdout.trim()
                    };
                    let (tail, _) = truncate_head_chars(tail_src, 240);
                    return Err(format!("退出码 {}: {}", code, tail));
                }
                let trimmed = stdout.trim();
                let text = if trimmed.is_empty() { "{}" } else { trimmed };
                serde_json::from_str::<Value>(text).map_err(|e| format!("JSON parse error: {}", e))
            }
            .await
        } else {
            Err(format!("Unsupported provider kind: {}", kind))
        };

        let groups = match raw_result {
            Ok(data) => normalize_groups_payload(&data, pid, label, kind),
            Err(err_msg) => {
                let (short_err, _) = truncate_head_chars(&err_msg, 220);
                vec![json!({
                    "provider_id": pid,
                    "group_id": pid,
                    "label": label,
                    "source": kind,
                    "updated_at": now_unix,
                    "error": short_err,
                    "buckets": [],
                })]
            }
        };
        inner
            .cache
            .lock()
            .await
            .insert(pid.to_string(), (Instant::now(), groups.clone()));
        Self::save_disk_cache(inner).await;
        groups
    }

    pub async fn collect_all_quotas(&self, refresh: bool) -> Value {
        Self::seed_from_disk_if_needed(&self.inner).await;
        let providers = self.list_providers();
        let mut seen_pids: HashSet<String> = HashSet::new();
        let mut enabled_provs: Vec<Value> = Vec::new();

        for prov in &providers {
            let pid = prov.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !prov.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) {
                continue;
            }
            seen_pids.insert(pid.to_string());
            enabled_provs.push(prov.clone());
        }

        let mut all_groups: Vec<Value> = Vec::new();
        let mut any_stale = false;
        let mut refreshing = false;

        if refresh {
            let fetched = join_all(
                enabled_provs
                    .iter()
                    .map(|prov| Self::fetch_provider_inner(&self.inner, prov, true)),
            )
            .await;
            all_groups.extend(fetched.into_iter().flatten());
        } else {
            // Stale-While-Revalidate (SWR): never block HTTP status bar reads on slow subprocess/network.
            let pushed = self.load_pushed();
            let cache_guard = self.inner.cache.lock().await;
            let mut stale_provs: Vec<Value> = Vec::new();
            let now_unix = unix_now();
            for prov in &enabled_provs {
                let pid = prov.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let label = prov.get("label").and_then(|v| v.as_str()).unwrap_or(pid);
                let kind = prov
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("manual_push");
                if kind == "manual_push" {
                    if let Some(groups) = pushed
                        .get(pid)
                        .and_then(|e| e.get("groups"))
                        .and_then(|v| v.as_array())
                    {
                        all_groups.extend(groups.clone());
                    } else {
                        all_groups.push(json!({
                            "provider_id": pid,
                            "group_id": pid,
                            "label": label,
                            "source": "manual_push",
                            "updated_at": now_unix,
                            "error": Value::Null,
                            "buckets": [],
                        }));
                    }
                    continue;
                }
                if let Some((ts, cached)) = cache_guard.get(pid) {
                    all_groups.extend(cached.clone());
                    if ts.elapsed() >= CACHE_TTL {
                        any_stale = true;
                        stale_provs.push(prov.clone());
                    }
                } else {
                    any_stale = true;
                    stale_provs.push(prov.clone());
                }
            }
            drop(cache_guard);

            if !stale_provs.is_empty() {
                if !self.inner.bg_refreshing.swap(true, Ordering::SeqCst) {
                    let inner_bg = Arc::clone(&self.inner);
                    tokio::spawn(async move {
                        let _guard = BgRefreshGuard(Arc::clone(&inner_bg));
                        let _ = join_all(
                            stale_provs
                                .iter()
                                .map(|prov| Self::fetch_provider_inner(&inner_bg, prov, true)),
                        )
                        .await;
                    });
                }
                refreshing = true;
            } else {
                refreshing = self.inner.bg_refreshing.load(Ordering::SeqCst);
            }
        }

        let pushed = self.load_pushed();
        for (pid, entry) in pushed {
            if seen_pids.contains(&pid) {
                continue;
            }
            if let Some(arr) = entry.get("groups").and_then(|v| v.as_array()) {
                all_groups.extend(arr.clone());
            }
        }

        json!({
            "groups": all_groups,
            "providers_count": providers.len(),
            "updated_at": unix_now(),
            "stale": any_stale,
            "refreshing": refreshing,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn usage_registry_push_extract_normalize_and_command() {
        let dir = std::env::temp_dir().join(format!("ade_usage_{}", uuid::Uuid::new_v4()));
        let reg = UsageQuotaRegistry::new(dir.clone());

        let pushed = reg
            .push_quota_snapshot(&json!({
                "provider_id": "agy",
                "label": "Gemini Models",
                "buckets": [
                    { "id": "b1", "used_percent": 18.25 },
                    { "id": "b2", "used": 25, "limit": 100 }
                ]
            }))
            .await;
        assert_eq!(pushed.len(), 1);
        assert_eq!(pushed[0]["buckets"][0]["left_percent"], 81.8);
        assert_eq!(pushed[0]["buckets"][1]["left_percent"], 75.0);

        let sample = json!({ "data": { "items": [{ "left_percent": 42 }] } });
        assert_eq!(extract_path(&sample, "data.items.0.left_percent"), Some(&json!(42)));

        let cmd_str = if cfg!(target_os = "windows") {
            "echo {\"buckets\":[{\"id\":\"c1\",\"left_percent\":90}]}"
        } else {
            "sh"
        };
        let args = if cfg!(target_os = "windows") {
            json!([])
        } else {
            json!(["-c", "echo '{\"buckets\":[{\"id\":\"c1\",\"left_percent\":90}]}'"])
        };
        let saved = reg
            .upsert_provider(&json!({
                "id": "local-cmd",
                "label": "Local CMD",
                "kind": "command",
                "command": cmd_str,
                "args": args
            }))
            .await
            .unwrap();
        assert_eq!(saved["id"], "local-cmd");

        let quotas = reg.collect_all_quotas(true).await;
        let groups = quotas["groups"].as_array().unwrap();
        assert!(groups.iter().any(|g| g["provider_id"] == "agy"));
        assert!(groups
            .iter()
            .any(|g| g["provider_id"] == "local-cmd" && g["buckets"][0]["left_percent"] == 90.0));

        assert!(reg.delete_provider("local-cmd").await);
        assert!(!reg.delete_provider("local-cmd").await);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalizes_agy_usage_json_and_deepseek_balance_payloads() {
        let agy_payload = json!({
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "remaining_fraction": 0.389038,
                                    "reset_time": "2099-01-02T00:00:00Z"
                                },
                                {
                                    "id": "gemini-5h",
                                    "name": "Five Hour Limit Remaining",
                                    "remaining_fraction": 0.930453
                                }
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "name": "Weekly Limit Remaining",
                                    "remaining_fraction": 0.111
                                }
                            ]
                        }
                    ]
                }
            }
        });
        let agy_groups =
            normalize_groups_payload(&agy_payload, "agy-builtin", "Antigravity", "command");
        assert_eq!(agy_groups.len(), 2);
        assert_eq!(agy_groups[0]["label"], "Antigravity · Gemini 模型");
        assert_eq!(agy_groups[0]["buckets"][0]["label"], "周额度");
        assert_eq!(agy_groups[0]["buckets"][0]["left_percent"], 38.9);
        assert!(
            !agy_groups[0]["buckets"][0]["reset_in"]
                .as_str()
                .unwrap_or("")
                .is_empty()
        );
        assert_eq!(agy_groups[0]["buckets"][1]["label"], "5 小时额度");
        assert_eq!(agy_groups[0]["buckets"][1]["left_percent"], 93.0);
        assert_eq!(agy_groups[1]["label"], "Antigravity · Claude / GPT");
        assert_eq!(agy_groups[1]["buckets"][0]["left_percent"], 11.1);

        let ds_payload = json!({
            "is_available": true,
            "balance_infos": [
                {
                    "currency": "CNY",
                    "total_balance": "1.46",
                    "granted_balance": "0.00",
                    "topped_up_balance": "1.46"
                }
            ]
        });
        let ds_groups =
            normalize_groups_payload(&ds_payload, "deepseek-balance", "DeepSeek API 余额", "http_json");
        assert_eq!(ds_groups.len(), 1);
        assert_eq!(ds_groups[0]["buckets"][0]["value_text"], "¥1.46");
        assert!(ds_groups[0]["buckets"][0]["sub_text"]
            .as_str()
            .unwrap()
            .contains("充值 ¥1.46"));

        let now_unix = parse_iso_utc_unix("2026-12-21T09:00:00Z").unwrap();
        assert_eq!(
            format_reset_in_from_iso("2026-12-21T13:45:00Z", now_unix).as_deref(),
            Some("4小时 45分")
        );
        assert_eq!(
            format_reset_in_from_iso("2026-12-23T15:00:00Z", now_unix).as_deref(),
            Some("2天 6小时")
        );
    }

    #[tokio::test]
    async fn collect_all_quotas_swr_returns_immediately_without_blocking() {
        let dir = std::env::temp_dir().join(format!("ade_usage_swr_{}", uuid::Uuid::new_v4()));
        let reg = UsageQuotaRegistry::new_with_auto_discover(dir.clone(), false);

        // Register a slow command provider (~1.2s)
        let (cmd_str, args) = if cfg!(target_os = "windows") {
            (
                "powershell".to_string(),
                json!([
                    "-NoProfile",
                    "-Command",
                    "Start-Sleep -Milliseconds 900; Write-Output '{\"buckets\":[{\"id\":\"s1\",\"left_percent\":88}]}'"
                ]),
            )
        } else {
            (
                "sh".to_string(),
                json!([
                    "-c",
                    "sleep 0.9; echo '{\"buckets\":[{\"id\":\"s1\",\"left_percent\":88}]}'"
                ]),
            )
        };
        reg.upsert_provider(&json!({
            "id": "slow-swr",
            "label": "Slow SWR",
            "kind": "command",
            "command": cmd_str,
            "args": args,
            "timeout_sec": 10
        }))
        .await
        .unwrap();

        let t0 = Instant::now();
        let first = reg.collect_all_quotas(false).await;
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(
            elapsed_ms < 250,
            "SWR collect_all_quotas(false) should return immediately, took {}ms",
            elapsed_ms
        );
        assert_eq!(first["refreshing"], json!(true));

        // Wait for background task to finish (including save_disk_cache) and populate cache
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut found = false;
        while Instant::now() < deadline {
            let next = reg.collect_all_quotas(false).await;
            let has_group = next["groups"]
                .as_array()
                .map(|arr| {
                    arr.iter().any(|g| {
                        g["provider_id"] == "slow-swr" && g["buckets"][0]["left_percent"] == 88.0
                    })
                })
                .unwrap_or(false);
            if has_group && next["refreshing"] == json!(false) {
                found = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        assert!(found, "background SWR refresh should populate cache");

        // Fresh registry instance should seed from disk cache immediately
        let reg2 = UsageQuotaRegistry::new_with_auto_discover(dir.clone(), false);
        let t1 = Instant::now();
        let seeded = reg2.collect_all_quotas(false).await;
        assert!(t1.elapsed().as_millis() < 250);
        assert!(seeded["groups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["provider_id"] == "slow-swr" && g["buckets"][0]["left_percent"] == 88.0));

        let _ = fs::remove_dir_all(&dir);
    }
}
