//! Extensible Usage & Quota Statistics Registry (`http_json`, `command`, `manual_push`).
//!
//! 100% parity with `runtime/usage_providers.py` and `runtime/routes/usage.py`.

use crate::git::truncate_head_chars;
use crate::store::{extract_active_model_id, extract_cumulative_usage_counters};
use futures_util::future::join_all;
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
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
                    .header("User-Agent", "Orlo/2.0");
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

// ============================================================================
// Token / Daily Quota & API-Equivalent Cost Analytics
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomModelRate {
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub input_per_m: f64,
    #[serde(default)]
    pub cache_read_per_m: f64,
    #[serde(default)]
    pub cache_write_per_m: f64,
    #[serde(default)]
    pub output_per_m: f64,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_currency() -> String {
    "USD".to_string()
}
fn default_usd_to_cny() -> f64 {
    7.25
}
fn default_daily_token_budget() -> u64 {
    5_000_000
}
fn default_daily_cost_budget_usd() -> f64 {
    10.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsagePricingConfig {
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default = "default_usd_to_cny")]
    pub usd_to_cny: f64,
    #[serde(default = "default_daily_token_budget")]
    pub daily_token_budget: u64,
    #[serde(default = "default_daily_cost_budget_usd")]
    pub daily_cost_budget_usd: f64,
    #[serde(default)]
    pub custom_rates: Vec<CustomModelRate>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl Default for UsagePricingConfig {
    fn default() -> Self {
        Self {
            currency: default_currency(),
            usd_to_cny: default_usd_to_cny(),
            daily_token_budget: default_daily_token_budget(),
            daily_cost_budget_usd: default_daily_cost_budget_usd(),
            custom_rates: Vec::new(),
            extra: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PricingTier {
    pub id: &'static str,
    pub label: &'static str,
    pub input_per_m: f64,
    pub cache_read_per_m: f64,
    pub cache_write_per_m: f64,
    pub output_per_m: f64,
}

const BUILTIN_PRICING_TIERS: &[PricingTier] = &[
    PricingTier {
        id: "claude-opus",
        label: "Claude Opus",
        input_per_m: 15.0,
        cache_read_per_m: 1.5,
        cache_write_per_m: 18.75,
        output_per_m: 75.0,
    },
    PricingTier {
        id: "claude-sonnet",
        label: "Claude Sonnet",
        input_per_m: 3.0,
        cache_read_per_m: 0.3,
        cache_write_per_m: 3.75,
        output_per_m: 15.0,
    },
    PricingTier {
        id: "claude-haiku",
        label: "Claude Haiku",
        input_per_m: 0.8,
        cache_read_per_m: 0.08,
        cache_write_per_m: 1.0,
        output_per_m: 4.0,
    },
    PricingTier {
        id: "gemini-pro",
        label: "Gemini Pro / Carbon",
        input_per_m: 1.25,
        cache_read_per_m: 0.31,
        cache_write_per_m: 1.25,
        output_per_m: 10.0,
    },
    PricingTier {
        id: "gemini-flash",
        label: "Gemini Flash / Neon",
        input_per_m: 0.3,
        cache_read_per_m: 0.075,
        cache_write_per_m: 0.3,
        output_per_m: 2.5,
    },
    PricingTier {
        id: "gemini-lite",
        label: "Gemini Flash-Lite / Helium",
        input_per_m: 0.1,
        cache_read_per_m: 0.025,
        cache_write_per_m: 0.1,
        output_per_m: 0.4,
    },
    PricingTier {
        id: "deepseek-reasoner",
        label: "DeepSeek Reasoner / R1",
        input_per_m: 0.55,
        cache_read_per_m: 0.14,
        cache_write_per_m: 0.55,
        output_per_m: 2.19,
    },
    PricingTier {
        id: "deepseek-chat",
        label: "DeepSeek V3 / Chat",
        input_per_m: 0.27,
        cache_read_per_m: 0.07,
        cache_write_per_m: 0.27,
        output_per_m: 1.1,
    },
    PricingTier {
        id: "openai-codex",
        label: "OpenAI GPT / Codex",
        input_per_m: 2.0,
        cache_read_per_m: 0.5,
        cache_write_per_m: 2.0,
        output_per_m: 8.0,
    },
    PricingTier {
        id: "default",
        label: "Generic API Rate",
        input_per_m: 0.6,
        cache_read_per_m: 0.15,
        cache_write_per_m: 0.6,
        output_per_m: 2.4,
    },
];

#[derive(Debug, Clone)]
pub struct ResolvedModelRate {
    pub tier_id: String,
    pub label: String,
    pub input_per_m: f64,
    pub cache_read_per_m: f64,
    pub cache_write_per_m: f64,
    pub output_per_m: f64,
}

fn find_builtin_tier(id: &str) -> ResolvedModelRate {
    let t = BUILTIN_PRICING_TIERS
        .iter()
        .find(|t| t.id == id)
        .unwrap_or(&BUILTIN_PRICING_TIERS[BUILTIN_PRICING_TIERS.len() - 1]);
    ResolvedModelRate {
        tier_id: t.id.to_string(),
        label: t.label.to_string(),
        input_per_m: t.input_per_m,
        cache_read_per_m: t.cache_read_per_m,
        cache_write_per_m: t.cache_write_per_m,
        output_per_m: t.output_per_m,
    }
}

pub fn resolve_model_rate(
    provider_id: &str,
    model_id: &str,
    cfg: &UsagePricingConfig,
) -> ResolvedModelRate {
    let model_l = model_id.trim().to_ascii_lowercase();
    let prov_l = provider_id.trim().to_ascii_lowercase();

    for r in &cfg.custom_rates {
        let pat = r.pattern.trim().to_ascii_lowercase();
        if pat.is_empty() {
            continue;
        }
        if (!model_l.is_empty() && model_l.contains(&pat))
            || (model_l.is_empty() && prov_l.contains(&pat))
            || prov_l == pat
        {
            return ResolvedModelRate {
                tier_id: format!("custom:{}", pat),
                label: if r.label.trim().is_empty() {
                    r.pattern.trim().to_string()
                } else {
                    r.label.trim().to_string()
                },
                input_per_m: r.input_per_m.max(0.0),
                cache_read_per_m: r.cache_read_per_m.max(0.0),
                cache_write_per_m: r.cache_write_per_m.max(0.0),
                output_per_m: r.output_per_m.max(0.0),
            };
        }
    }

    if model_l.contains("opus") {
        return find_builtin_tier("claude-opus");
    }
    if model_l.contains("sonnet") {
        return find_builtin_tier("claude-sonnet");
    }
    if model_l.contains("haiku") {
        return find_builtin_tier("claude-haiku");
    }
    if model_l.contains("helium") || model_l.contains("flash-lite") || model_l.contains("lite") {
        return find_builtin_tier("gemini-lite");
    }
    if model_l.contains("carbon")
        || model_l.contains("orchestrator")
        || model_l.contains("gemini-pro")
        || model_l.contains("gemini-2.5-pro")
        || model_l.contains("gemini-3-pro")
    {
        return find_builtin_tier("gemini-pro");
    }
    if model_l.contains("neon") || model_l.contains("hydrogen") || model_l.contains("flash") {
        return find_builtin_tier("gemini-flash");
    }
    if model_l.contains("reasoner") || model_l.contains("deepseek-r1") || model_l.ends_with("-r1") {
        return find_builtin_tier("deepseek-reasoner");
    }
    if model_l.contains("deepseek") || prov_l.contains("dsh") || prov_l.contains("deepseek") {
        return find_builtin_tier("deepseek-chat");
    }
    if model_l.contains("gpt-5")
        || model_l.contains("gpt-4")
        || model_l.contains("codex")
        || model_l.starts_with("o3")
        || model_l.starts_with("o4")
        || prov_l.contains("codex")
    {
        return find_builtin_tier("openai-codex");
    }
    if prov_l.contains("agy") {
        return find_builtin_tier("gemini-flash");
    }
    find_builtin_tier("default")
}

pub fn compute_token_cost_usd(
    uncached_in: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    rate: &ResolvedModelRate,
) -> (f64, f64) {
    let cost_usd = ((uncached_in as f64) * rate.input_per_m
        + (cache_read as f64) * rate.cache_read_per_m
        + (cache_write as f64) * rate.cache_write_per_m
        + (output as f64) * rate.output_per_m)
        / 1_000_000.0;
    let cache_savings_usd =
        (((rate.input_per_m - rate.cache_read_per_m).max(0.0)) * (cache_read as f64))
            / 1_000_000.0;
    (cost_usd, cache_savings_usd)
}

fn usage_pricing_path(data_dir: &Path) -> PathBuf {
    data_dir.join("registry").join("usage_pricing.local.json")
}

pub fn load_usage_pricing(data_dir: &Path) -> UsagePricingConfig {
    let path = usage_pricing_path(data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return UsagePricingConfig::default();
    };
    let mut cfg: UsagePricingConfig = serde_json::from_str(&raw).unwrap_or_default();
    if cfg.currency != "USD" && cfg.currency != "CNY" {
        cfg.currency = default_currency();
    }
    if !cfg.usd_to_cny.is_finite() || cfg.usd_to_cny <= 0.1 || cfg.usd_to_cny > 100.0 {
        cfg.usd_to_cny = default_usd_to_cny();
    }
    if !cfg.daily_cost_budget_usd.is_finite() || cfg.daily_cost_budget_usd < 0.0 {
        cfg.daily_cost_budget_usd = default_daily_cost_budget_usd();
    }
    cfg
}

pub fn save_usage_pricing(
    data_dir: &Path,
    payload: &Value,
) -> Result<UsagePricingConfig, String> {
    if !payload.is_object() {
        return Err("pricing payload must be a JSON object".to_string());
    }
    let mut existing = load_usage_pricing(data_dir);
    if let Some(c) = payload.get("currency").and_then(|v| v.as_str()) {
        let up = c.trim().to_ascii_uppercase();
        if up == "USD" || up == "CNY" {
            existing.currency = up;
        }
    }
    if let Some(fx) = payload.get("usd_to_cny").and_then(as_f64) {
        if fx.is_finite() && fx > 0.1 && fx <= 100.0 {
            existing.usd_to_cny = (fx * 1000.0).round() / 1000.0;
        }
    }
    if let Some(tok) = payload
        .get("daily_token_budget")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f.max(0.0) as u64)))
    {
        existing.daily_token_budget = tok;
    }
    if let Some(budget) = payload.get("daily_cost_budget_usd").and_then(as_f64) {
        if budget.is_finite() && budget >= 0.0 {
            existing.daily_cost_budget_usd = (budget * 100.0).round() / 100.0;
        }
    }
    if let Some(arr) = payload.get("custom_rates").and_then(|v| v.as_array()) {
        let mut next_rates = Vec::new();
        for item in arr.iter().take(64) {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let pattern = obj
                .get("pattern")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if pattern.is_empty() {
                continue;
            }
            let label = obj
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let input_per_m = obj
                .get("input_per_m")
                .and_then(as_f64)
                .filter(|x| x.is_finite() && *x >= 0.0)
                .unwrap_or(0.0);
            let cache_read_per_m = obj
                .get("cache_read_per_m")
                .and_then(as_f64)
                .filter(|x| x.is_finite() && *x >= 0.0)
                .unwrap_or(0.0);
            let cache_write_per_m = obj
                .get("cache_write_per_m")
                .and_then(as_f64)
                .filter(|x| x.is_finite() && *x >= 0.0)
                .unwrap_or(input_per_m);
            let output_per_m = obj
                .get("output_per_m")
                .and_then(as_f64)
                .filter(|x| x.is_finite() && *x >= 0.0)
                .unwrap_or(0.0);
            next_rates.push(CustomModelRate {
                pattern,
                label,
                input_per_m,
                cache_read_per_m,
                cache_write_per_m,
                output_per_m,
                extra: BTreeMap::new(),
            });
        }
        existing.custom_rates = next_rates;
    }

    let path = usage_pricing_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create registry dir failed: {}", e))?;
    }
    let body = serde_json::to_string_pretty(&existing)
        .map_err(|e| format!("serialize pricing failed: {}", e))?;
    fs::write(&path, body).map_err(|e| format!("write pricing failed: {}", e))?;
    Ok(existing)
}

pub fn usage_pricing_json(cfg: &UsagePricingConfig) -> Value {
    json!({
        "currency": cfg.currency,
        "usd_to_cny": cfg.usd_to_cny,
        "daily_token_budget": cfg.daily_token_budget,
        "daily_cost_budget_usd": cfg.daily_cost_budget_usd,
        "custom_rates": cfg.custom_rates,
        "builtin_tiers": BUILTIN_PRICING_TIERS,
    })
}

/// Pure-Rust civil date from shifted local Unix seconds -> `("YYYY-MM-DD", weekday_0_mon_to_6_sun)`.
fn unix_to_ymd_weekday(local_unix_secs: i64) -> (String, u8) {
    let days_since_epoch = local_unix_secs.div_euclid(86_400);
    let weekday = ((days_since_epoch + 3).rem_euclid(7)) as u8;
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (format!("{:04}-{:02}-{:02}", year, m, d), weekday)
}

fn iso_utc_to_local_day(iso: &str, tz_offset_secs: i64) -> Option<(i64, String)> {
    let ts = parse_iso_utc_unix(iso)?;
    let shifted = ts.saturating_add(tz_offset_secs);
    let day_idx = shifted.div_euclid(86_400);
    let (ymd, _) = unix_to_ymd_weekday(shifted);
    Some((day_idx, ymd))
}

#[derive(Default, Clone)]
struct DayModelSlice {
    total_tokens: u64,
    billable_tokens: u64,
    cost_usd: f64,
}

#[derive(Default, Clone)]
struct DayBucket {
    uncached_input_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    output_tokens: u64,
    thought_tokens: u64,
    cost_usd: f64,
    cache_savings_usd: f64,
    turns: u64,
    ledger_steps: u64,
    sessions: HashSet<String>,
    by_model: std::collections::BTreeMap<String, DayModelSlice>,
}

#[derive(Default, Clone)]
struct ModelBucket {
    uncached_input_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    output_tokens: u64,
    thought_tokens: u64,
    cost_usd: f64,
    cache_savings_usd: f64,
    sessions: HashSet<String>,
}

fn round_usd(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn display_model_name(provider_id: &str, model_id: &str) -> String {
    let clean = model_id.trim();
    if !clean.is_empty() {
        return clean.to_string();
    }
    let p = provider_id.trim().to_ascii_lowercase();
    if p.contains("dsh") {
        "deepseek-chat".to_string()
    } else if p.contains("agy") {
        "gemini-default".to_string()
    } else if p.contains("mock") {
        "mock-model".to_string()
    } else {
        provider_id.trim().to_string()
    }
}

fn serialize_model_buckets(
    map: &HashMap<(String, String), ModelBucket>,
    cfg: &UsagePricingConfig,
) -> Vec<Value> {
    let total_cost: f64 = map.values().map(|b| b.cost_usd).sum();
    let total_tokens_all: u64 = map
        .values()
        .map(|b| {
            b.uncached_input_tokens
                .saturating_add(b.cache_read_tokens)
                .saturating_add(b.cache_write_tokens)
                .saturating_add(b.output_tokens)
        })
        .sum();
    let mut rows: Vec<((String, String), ModelBucket)> = map
        .iter()
        .filter(|(_, b)| {
            b.uncached_input_tokens
                .saturating_add(b.cache_read_tokens)
                .saturating_add(b.cache_write_tokens)
                .saturating_add(b.output_tokens)
                > 0
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    rows.sort_by(|a, b| {
        b.1.cost_usd
            .partial_cmp(&a.1.cost_usd)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                let ta = a.1.uncached_input_tokens + a.1.cache_read_tokens + a.1.output_tokens;
                let tb = b.1.uncached_input_tokens + b.1.cache_read_tokens + b.1.output_tokens;
                tb.cmp(&ta)
            })
    });

    rows.into_iter()
        .map(|((provider_id, model_id), b)| {
            let rate = resolve_model_rate(&provider_id, &model_id, cfg);
            let total_tokens = b
                .uncached_input_tokens
                .saturating_add(b.cache_read_tokens)
                .saturating_add(b.cache_write_tokens)
                .saturating_add(b.output_tokens);
            let total_in = b
                .uncached_input_tokens
                .saturating_add(b.cache_read_tokens)
                .saturating_add(b.cache_write_tokens);
            let cache_hit_pct = if total_in > 0 {
                (((b.cache_read_tokens as f64) / (total_in as f64)) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            let share_pct = if total_cost > 0.0 {
                ((b.cost_usd / total_cost) * 1000.0).round() / 10.0
            } else if total_tokens_all > 0 {
                (((total_tokens as f64) / (total_tokens_all as f64)) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "provider_id": provider_id,
                "model_id": model_id,
                "display_model": display_model_name(&provider_id, &model_id),
                "pricing_tier_id": rate.tier_id,
                "pricing_tier_label": rate.label,
                "input_per_m": rate.input_per_m,
                "cache_read_per_m": rate.cache_read_per_m,
                "cache_write_per_m": rate.cache_write_per_m,
                "output_per_m": rate.output_per_m,
                "uncached_input_tokens": b.uncached_input_tokens,
                "cache_read_tokens": b.cache_read_tokens,
                "cache_write_tokens": b.cache_write_tokens,
                "output_tokens": b.output_tokens,
                "thought_tokens": b.thought_tokens,
                "total_tokens": total_tokens,
                "cache_hit_pct": cache_hit_pct,
                "cost_usd": round_usd(b.cost_usd),
                "cache_savings_usd": round_usd(b.cache_savings_usd),
                "sessions": b.sessions.len(),
                "share_pct": share_pct,
            })
        })
        .collect()
}

fn summarize_window(daily: &[Value], last_n: usize) -> Value {
    let start = daily.len().saturating_sub(last_n);
    let slice = &daily[start..];
    let mut uncached_in: u64 = 0;
    let mut cache_read: u64 = 0;
    let mut cache_write: u64 = 0;
    let mut output: u64 = 0;
    let mut thought: u64 = 0;
    let mut total_tokens: u64 = 0;
    let mut cost_usd: f64 = 0.0;
    let mut cache_savings_usd: f64 = 0.0;
    let mut turns: u64 = 0;
    let mut sessions_sum: u64 = 0;
    let mut active_days: u64 = 0;
    let mut peak_day_date = String::new();
    let mut peak_day_tokens: u64 = 0;
    let mut peak_day_cost_usd: f64 = 0.0;

    for row in slice {
        let ui = row["uncached_input_tokens"].as_u64().unwrap_or(0);
        let cr = row["cache_read_tokens"].as_u64().unwrap_or(0);
        let cw = row["cache_write_tokens"].as_u64().unwrap_or(0);
        let out = row["output_tokens"].as_u64().unwrap_or(0);
        let th = row["thought_tokens"].as_u64().unwrap_or(0);
        let tot = row["total_tokens"].as_u64().unwrap_or(0);
        let c = row["cost_usd"].as_f64().unwrap_or(0.0);
        let cs = row["cache_savings_usd"].as_f64().unwrap_or(0.0);
        let t = row["turns"].as_u64().unwrap_or(0);
        let s = row["sessions"].as_u64().unwrap_or(0);

        uncached_in = uncached_in.saturating_add(ui);
        cache_read = cache_read.saturating_add(cr);
        cache_write = cache_write.saturating_add(cw);
        output = output.saturating_add(out);
        thought = thought.saturating_add(th);
        total_tokens = total_tokens.saturating_add(tot);
        cost_usd += c;
        cache_savings_usd += cs;
        turns = turns.saturating_add(t);
        sessions_sum = sessions_sum.saturating_add(s);
        if tot > 0 || t > 0 {
            active_days += 1;
        }
        if tot > peak_day_tokens {
            peak_day_tokens = tot;
            peak_day_cost_usd = c;
            peak_day_date = row["date"].as_str().unwrap_or("").to_string();
        }
    }

    // Current active streak ending today (or yesterday if today hasn't started yet)
    let mut streak: u64 = 0;
    if let Some(last) = slice.last() {
        let mut idx = slice.len() as isize - 1;
        if last["total_tokens"].as_u64().unwrap_or(0) == 0 && idx > 0 {
            idx -= 1;
        }
        while idx >= 0 {
            if slice[idx as usize]["total_tokens"].as_u64().unwrap_or(0) > 0 {
                streak += 1;
                idx -= 1;
            } else {
                break;
            }
        }
    }

    let total_in = uncached_in
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    let cache_hit_pct = if total_in > 0 {
        (((cache_read as f64) / (total_in as f64)) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    json!({
        "days": slice.len(),
        "uncached_input_tokens": uncached_in,
        "cache_read_tokens": cache_read,
        "cache_write_tokens": cache_write,
        "output_tokens": output,
        "thought_tokens": thought,
        "total_tokens": total_tokens,
        "cost_usd": round_usd(cost_usd),
        "cache_savings_usd": round_usd(cache_savings_usd),
        "cache_hit_pct": cache_hit_pct,
        "turns": turns,
        "sessions": sessions_sum,
        "active_days": active_days,
        "current_streak_days": streak,
        "peak_day_date": peak_day_date,
        "peak_day_tokens": peak_day_tokens,
        "peak_day_cost_usd": round_usd(peak_day_cost_usd),
    })
}

/// Aggregates historical `supervisor_sessions` + per-turn `usage_ledger` deltas into
/// continuous daily time-series, heatmap intensity, and per-model API cost equivalents
/// with zero double-counting.
pub fn query_usage_analytics(
    data_dir: &Path,
    days: usize,
    tz_offset_min: i32,
) -> Result<Value, String> {
    let window_days = days.clamp(7, 365);
    let tz_clamped = tz_offset_min.clamp(-840, 840);
    let tz_offset_secs = (tz_clamped as i64) * 60;
    let pricing_cfg = load_usage_pricing(data_dir);

    let now_local_secs = (unix_now() as i64).saturating_add(tz_offset_secs);
    let today_day_idx = now_local_secs.div_euclid(86_400);
    let start_day_idx = today_day_idx - (window_days as i64) + 1;
    let start_7d_idx = today_day_idx - 6;
    let start_30d_idx = today_day_idx - 29;
    let start_90d_idx = today_day_idx - 89;

    let mut daily_map: HashMap<i64, DayBucket> = HashMap::new();
    let mut model_7d: HashMap<(String, String), ModelBucket> = HashMap::new();
    let mut model_30d: HashMap<(String, String), ModelBucket> = HashMap::new();
    let mut model_90d: HashMap<(String, String), ModelBucket> = HashMap::new();
    let mut model_all: HashMap<(String, String), ModelBucket> = HashMap::new();

    let mut add_usage = |day_idx: i64,
                         session_id: &str,
                         provider_id: &str,
                         model_id: &str,
                         uncached_in: u64,
                         cache_read: u64,
                         cache_write: u64,
                         output: u64,
                         thought: u64,
                         steps: u64| {
        let rate = resolve_model_rate(provider_id, model_id, &pricing_cfg);
        let (cost_usd, savings_usd) =
            compute_token_cost_usd(uncached_in, cache_read, cache_write, output, &rate);

        if day_idx >= start_day_idx && day_idx <= today_day_idx {
            let db = daily_map.entry(day_idx).or_default();
            db.uncached_input_tokens = db.uncached_input_tokens.saturating_add(uncached_in);
            db.cache_read_tokens = db.cache_read_tokens.saturating_add(cache_read);
            db.cache_write_tokens = db.cache_write_tokens.saturating_add(cache_write);
            db.output_tokens = db.output_tokens.saturating_add(output);
            db.thought_tokens = db.thought_tokens.saturating_add(thought);
            db.cost_usd += cost_usd;
            db.cache_savings_usd += savings_usd;
            db.ledger_steps = db.ledger_steps.saturating_add(steps);
            db.sessions.insert(session_id.to_string());
            let tot = uncached_in
                .saturating_add(cache_read)
                .saturating_add(cache_write)
                .saturating_add(output);
            if tot > 0 {
                let bil = uncached_in
                    .saturating_add(cache_write)
                    .saturating_add(output);
                let dm = db
                    .by_model
                    .entry(format!("{}::{}", provider_id, model_id))
                    .or_default();
                dm.total_tokens = dm.total_tokens.saturating_add(tot);
                dm.billable_tokens = dm.billable_tokens.saturating_add(bil);
                dm.cost_usd += cost_usd;
            }
        }

        let key = (provider_id.to_string(), model_id.to_string());
        for (min_idx, target) in [
            (start_7d_idx, &mut model_7d),
            (start_30d_idx, &mut model_30d),
            (start_90d_idx, &mut model_90d),
            (start_day_idx, &mut model_all),
        ] {
            if day_idx >= min_idx && day_idx <= today_day_idx {
                let mb = target.entry(key.clone()).or_default();
                mb.uncached_input_tokens = mb.uncached_input_tokens.saturating_add(uncached_in);
                mb.cache_read_tokens = mb.cache_read_tokens.saturating_add(cache_read);
                mb.cache_write_tokens = mb.cache_write_tokens.saturating_add(cache_write);
                mb.output_tokens = mb.output_tokens.saturating_add(output);
                mb.thought_tokens = mb.thought_tokens.saturating_add(thought);
                mb.cost_usd += cost_usd;
                mb.cache_savings_usd += savings_usd;
                mb.sessions.insert(session_id.to_string());
            }
        }
    };

    let db_path = data_dir.join("runs").join("runtime.db");
    if db_path.is_file() {
        if let Ok(conn) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = conn.busy_timeout(Duration::from_millis(3000));

            // 1. Read exact per-turn usage_ledger entries (if table exists)
            #[derive(Default)]
            struct SessionLedgerAgg {
                uncached_in: u64,
                cache_read: u64,
                cache_write: u64,
                output: u64,
                thought: u64,
                earliest_ts: Option<i64>,
            }
            let mut ledger_by_session: HashMap<String, SessionLedgerAgg> = HashMap::new();

            if let Ok(mut stmt) = conn.prepare(
                "SELECT session_id, provider_id, model_id,
                        uncached_input_tokens, cache_read_tokens, cache_write_tokens,
                        output_tokens, thought_tokens, step_delta, recorded_at
                 FROM usage_ledger",
            ) {
                let rows = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(7).unwrap_or(0).max(0) as u64,
                        r.get::<_, i64>(8).unwrap_or(0).max(0) as u64,
                        r.get::<_, String>(9)?,
                    ))
                });
                if let Ok(iter) = rows {
                    for (sid, pid, mid, ui, cr, cw, out, th, steps, rec_at) in iter.flatten() {
                        let ts_utc = parse_iso_utc_unix(&rec_at);
                        let agg = ledger_by_session.entry(sid.clone()).or_default();
                        agg.uncached_in = agg.uncached_in.saturating_add(ui);
                        agg.cache_read = agg.cache_read.saturating_add(cr);
                        agg.cache_write = agg.cache_write.saturating_add(cw);
                        agg.output = agg.output.saturating_add(out);
                        agg.thought = agg.thought.saturating_add(th);
                        if let Some(ts) = ts_utc {
                            agg.earliest_ts = Some(match agg.earliest_ts {
                                Some(cur) => cur.min(ts),
                                None => ts,
                            });
                            let day_idx = ts.saturating_add(tz_offset_secs).div_euclid(86_400);
                            add_usage(day_idx, &sid, &pid, &mid, ui, cr, cw, out, th, steps);
                        }
                    }
                }
            }

            // 2. Collect turn_end timestamps per session for turn counts & historical attribution
            let mut turn_ends_by_session: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
            let mut turn_day_entries: Vec<(i64, String)> = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT session_id, created_at FROM supervisor_events WHERE kind = 'turn_end'",
            ) {
                if let Ok(iter) = stmt.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (sid, created_at) in iter.flatten() {
                        if let Some(ts_utc) = parse_iso_utc_unix(&created_at) {
                            let day_idx = ts_utc.saturating_add(tz_offset_secs).div_euclid(86_400);
                            if day_idx >= start_day_idx && day_idx <= today_day_idx {
                                turn_day_entries.push((day_idx, sid.clone()));
                            }
                            turn_ends_by_session
                                .entry(sid)
                                .or_default()
                                .push((ts_utc, day_idx));
                        }
                    }
                }
            }

            // 3. Attribute pre-ledger historical session usage without double-counting
            if let Ok(mut stmt) = conn.prepare(
                "SELECT session_id, provider_id, config_options_json, usage_json, created_at, updated_at
                 FROM supervisor_sessions",
            ) {
                if let Ok(iter) = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                }) {
                    for (sid, pid, cfg_json, usage_json, created_at, updated_at) in iter.flatten() {
                        let usage_val: Value =
                            serde_json::from_str(&usage_json).unwrap_or_else(|_| json!({}));
                        let cfg_val: Value =
                            serde_json::from_str(&cfg_json).unwrap_or_else(|_| json!([]));
                        let (c_ui, c_cr, c_cw, c_out, c_th, c_steps) =
                            extract_cumulative_usage_counters(&usage_val);
                        let l_agg = ledger_by_session.get(&sid);
                        let rem_ui = c_ui.saturating_sub(l_agg.map(|a| a.uncached_in).unwrap_or(0));
                        let rem_cr = c_cr.saturating_sub(l_agg.map(|a| a.cache_read).unwrap_or(0));
                        let rem_cw = c_cw.saturating_sub(l_agg.map(|a| a.cache_write).unwrap_or(0));
                        let rem_out = c_out.saturating_sub(l_agg.map(|a| a.output).unwrap_or(0));
                        let rem_th = c_th.saturating_sub(l_agg.map(|a| a.thought).unwrap_or(0));

                        if rem_ui
                            .saturating_add(rem_cr)
                            .saturating_add(rem_cw)
                            .saturating_add(rem_out)
                            == 0
                        {
                            continue;
                        }

                        let model_id = extract_active_model_id(&cfg_val, &usage_val);
                        let cutoff = l_agg.and_then(|a| a.earliest_ts);
                        let mut weight_by_day: BTreeMap<i64, u64> = BTreeMap::new();
                        if let Some(turns_vec) = turn_ends_by_session.get(&sid) {
                            for &(ts_utc, d_idx) in turns_vec {
                                if cutoff.map(|c| ts_utc <= c).unwrap_or(true) {
                                    *weight_by_day.entry(d_idx).or_insert(0) += 1;
                                }
                            }
                        }
                        if weight_by_day.is_empty() {
                            if let Some((d_idx, _)) = iso_utc_to_local_day(&updated_at, tz_offset_secs)
                                .or_else(|| iso_utc_to_local_day(&created_at, tz_offset_secs))
                            {
                                weight_by_day.insert(d_idx, 1);
                            }
                        }
                        let total_w: u64 = weight_by_day.values().sum();
                        if total_w == 0 {
                            continue;
                        }
                        let days_vec: Vec<(i64, u64)> = weight_by_day.into_iter().collect();
                        let last_i = days_vec.len() - 1;
                        let (mut a_ui, mut a_cr, mut a_cw, mut a_out, mut a_th) =
                            (0u64, 0u64, 0u64, 0u64, 0u64);
                        for (idx, (d_idx, w)) in days_vec.into_iter().enumerate() {
                            let (p_ui, p_cr, p_cw, p_out, p_th) = if idx == last_i {
                                (
                                    rem_ui.saturating_sub(a_ui),
                                    rem_cr.saturating_sub(a_cr),
                                    rem_cw.saturating_sub(a_cw),
                                    rem_out.saturating_sub(a_out),
                                    rem_th.saturating_sub(a_th),
                                )
                            } else {
                                let part = |rem: u64| ((rem as u128 * w as u128) / (total_w as u128)) as u64;
                                let q = (part(rem_ui), part(rem_cr), part(rem_cw), part(rem_out), part(rem_th));
                                a_ui = a_ui.saturating_add(q.0);
                                a_cr = a_cr.saturating_add(q.1);
                                a_cw = a_cw.saturating_add(q.2);
                                a_out = a_out.saturating_add(q.3);
                                a_th = a_th.saturating_add(q.4);
                                q
                            };
                            add_usage(
                                d_idx,
                                &sid,
                                &pid,
                                &model_id,
                                p_ui,
                                p_cr,
                                p_cw,
                                p_out,
                                p_th,
                                if idx == last_i { c_steps } else { 0 },
                            );
                        }
                    }
                }
            }

            drop(add_usage);
            for (day_idx, sid) in turn_day_entries {
                let db = daily_map.entry(day_idx).or_default();
                db.turns = db.turns.saturating_add(1);
                db.sessions.insert(sid);
            }
        }
    }

    let mut daily_rows = Vec::with_capacity(window_days);
    for day_idx in start_day_idx..=today_day_idx {
        let (date_str, weekday) = unix_to_ymd_weekday(day_idx.saturating_mul(86_400));
        let b = daily_map.get(&day_idx);
        let ui = b.map(|x| x.uncached_input_tokens).unwrap_or(0);
        let cr = b.map(|x| x.cache_read_tokens).unwrap_or(0);
        let cw = b.map(|x| x.cache_write_tokens).unwrap_or(0);
        let out = b.map(|x| x.output_tokens).unwrap_or(0);
        let th = b.map(|x| x.thought_tokens).unwrap_or(0);
        let tot = ui.saturating_add(cr).saturating_add(cw).saturating_add(out);
        let cost = b.map(|x| round_usd(x.cost_usd)).unwrap_or(0.0);
        let savings = b.map(|x| round_usd(x.cache_savings_usd)).unwrap_or(0.0);
        let turns = b
            .map(|x| {
                if x.turns > 0 {
                    x.turns
                } else if tot > 0 {
                    x.ledger_steps.max(1)
                } else {
                    0
                }
            })
            .unwrap_or(0);
        let sessions = b.map(|x| x.sessions.len() as u64).unwrap_or(0);
        let mut by_model_obj = serde_json::Map::new();
        if let Some(bucket) = b {
            for (mkey, slice) in &bucket.by_model {
                if slice.total_tokens == 0 {
                    continue;
                }
                by_model_obj.insert(
                    mkey.clone(),
                    json!({
                        "total_tokens": slice.total_tokens,
                        "billable_tokens": slice.billable_tokens,
                        "cost_usd": round_usd(slice.cost_usd),
                    }),
                );
            }
        }
        daily_rows.push(json!({
            "date": date_str,
            "weekday": weekday,
            "uncached_input_tokens": ui,
            "cache_read_tokens": cr,
            "cache_write_tokens": cw,
            "output_tokens": out,
            "thought_tokens": th,
            "total_tokens": tot,
            "cost_usd": cost,
            "cache_savings_usd": savings,
            "turns": turns,
            "sessions": sessions,
            "by_model": Value::Object(by_model_obj),
        }));
    }

    let today_row = daily_rows.last().cloned().unwrap_or_else(|| json!({}));
    let summary_7d = summarize_window(&daily_rows, 7);
    let summary_30d = summarize_window(&daily_rows, 30);
    let summary_90d = summarize_window(&daily_rows, 90);
    let summary_window = summarize_window(&daily_rows, window_days);

    Ok(json!({
        "generated_at": unix_now(),
        "window_days": window_days,
        "tz_offset_min": tz_clamped,
        "today": {
            "date": today_row["date"],
            "uncached_input_tokens": today_row["uncached_input_tokens"],
            "cache_read_tokens": today_row["cache_read_tokens"],
            "cache_write_tokens": today_row["cache_write_tokens"],
            "output_tokens": today_row["output_tokens"],
            "thought_tokens": today_row["thought_tokens"],
            "total_tokens": today_row["total_tokens"],
            "cost_usd": today_row["cost_usd"],
            "cache_savings_usd": today_row["cache_savings_usd"],
            "turns": today_row["turns"],
            "sessions": today_row["sessions"],
            "daily_token_budget": pricing_cfg.daily_token_budget,
            "daily_cost_budget_usd": pricing_cfg.daily_cost_budget_usd,
        },
        "summary_7d": summary_7d,
        "summary_30d": summary_30d,
        "summary_90d": summary_90d,
        "summary_window": summary_window,
        "daily": daily_rows,
        "by_model_7d": serialize_model_buckets(&model_7d, &pricing_cfg),
        "by_model_30d": serialize_model_buckets(&model_30d, &pricing_cfg),
        "by_model_90d": serialize_model_buckets(&model_90d, &pricing_cfg),
        "by_model_window": serialize_model_buckets(&model_all, &pricing_cfg),
        "pricing_config": usage_pricing_json(&pricing_cfg),
    }))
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

    #[test]
    fn usage_ledger_records_deltas_and_skips_zero_delta_saves() {
        use crate::store::{ensure_runtime_tables, save_supervisor_session, SupervisorSessionRow};

        let dir = std::env::temp_dir().join(format!("ade_usage_ledger_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let conn = ensure_runtime_tables(&dir).unwrap();
        drop(conn);

        let mut row = SupervisorSessionRow {
            session_id: "thr_ledger_test".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "daily_chat".to_string(),
            title: "Test".to_string(),
            project_id: None,
            cwd: None,
            worktree_path: None,
            provider_id: "agy-acp".to_string(),
            acp_session_id: None,
            status: "IDLE".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "triage".to_string(),
            agent_info: json!({}),
            config_options: json!([{"id": "model", "category": "model", "currentValue": "gemini-4-neon"}]),
            usage: json!({
                "cum_input_tokens": 100_000,
                "cum_cache_read_tokens": 80_000,
                "cum_uncached_input_tokens": 20_000,
                "cum_output_tokens": 5_000,
                "usage_step_count": 1
            }),
            error: None,
            created_at: "2026-12-30T08:00:00Z".to_string(),
            updated_at: "2026-12-30T08:00:00Z".to_string(),
            closed_at: None,
        };
        save_supervisor_session(&dir, &mut row).unwrap();

        // Re-save with unchanged usage (e.g. title rename): must NOT insert a duplicate ledger row
        row.title = "Renamed".to_string();
        save_supervisor_session(&dir, &mut row).unwrap();

        // Advance cumulative tokens on Turn 2
        row.usage = json!({
            "cum_input_tokens": 250_000,
            "cum_cache_read_tokens": 200_000,
            "cum_uncached_input_tokens": 50_000,
            "cum_output_tokens": 12_000,
            "usage_step_count": 3
        });
        save_supervisor_session(&dir, &mut row).unwrap();

        let conn = ensure_runtime_tables(&dir).unwrap();
        let (count, sum_ui, sum_cr, sum_out): (i64, i64, i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(uncached_input_tokens),0), COALESCE(SUM(cache_read_tokens),0), COALESCE(SUM(output_tokens),0)
                 FROM usage_ledger WHERE session_id = 'thr_ledger_test'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(count, 2);
        assert_eq!(sum_ui, 50_000);
        assert_eq!(sum_cr, 200_000);
        assert_eq!(sum_out, 12_000);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn query_usage_analytics_hybrid_historical_and_ledger_zero_double_count() {
        use crate::store::{ensure_runtime_tables, save_supervisor_session, SupervisorSessionRow};

        let dir = std::env::temp_dir().join(format!("ade_usage_hybrid_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let now_iso = crate::settings::utc_now_iso();
        {
            // Seed a pre-ledger legacy session directly into supervisor_sessions (0 ledger rows)
            let conn = ensure_runtime_tables(&dir).unwrap();
            conn.execute(
                "INSERT INTO supervisor_sessions (
                    session_id, scope_kind, title, provider_id, status,
                    config_options_json, usage_json, created_at, updated_at
                 ) VALUES (?1, 'daily_chat', 'Legacy', 'agy-acp', 'IDLE', ?2, ?3, ?4, ?4)",
                rusqlite::params![
                    "thr_legacy_1",
                    serde_json::to_string(&json!([{"id": "model", "currentValue": "claude-sonnet-5-5"}])).unwrap(),
                    serde_json::to_string(&json!({
                        "cum_input_tokens": 1_000_000,
                        "cum_cache_read_tokens": 800_000,
                        "cum_uncached_input_tokens": 200_000,
                        "cum_output_tokens": 20_000,
                        "usage_step_count": 4
                    })).unwrap(),
                    &now_iso,
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO supervisor_events (session_id, seq, kind, payload_json, created_at)
                 VALUES ('thr_legacy_1', 1, 'turn_end', '{}', ?1)",
                rusqlite::params![&now_iso],
            )
            .unwrap();
        }

        let before = query_usage_analytics(&dir, 30, 480).unwrap();
        assert_eq!(before["today"]["uncached_input_tokens"], json!(200_000));
        assert_eq!(before["today"]["cache_read_tokens"], json!(800_000));
        assert_eq!(before["today"]["output_tokens"], json!(20_000));
        // Claude Sonnet: 0.2M * $3 ($0.60) + 0.8M * $0.30 ($0.24) + 0.02M * $15 ($0.30) = $1.14
        let cost_before = before["today"]["cost_usd"].as_f64().unwrap();
        assert!((cost_before - 1.14).abs() < 0.001, "cost_before={}", cost_before);
        // Cache savings: 0.8M * ($3.00 - $0.30) = $2.16
        let saved_before = before["today"]["cache_savings_usd"].as_f64().unwrap();
        assert!((saved_before - 2.16).abs() < 0.001, "saved_before={}", saved_before);

        // Now resume the legacy session and add a new turn (+200k uncached, +5k output) -> writes 1 usage_ledger row
        let mut resumed = SupervisorSessionRow {
            session_id: "thr_legacy_1".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "daily_chat".to_string(),
            title: "Legacy".to_string(),
            project_id: None,
            cwd: None,
            worktree_path: None,
            provider_id: "agy-acp".to_string(),
            acp_session_id: None,
            status: "IDLE".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            supervision_mode: "triage".to_string(),
            agent_info: json!({}),
            config_options: json!([{"id": "model", "currentValue": "claude-sonnet-5-5"}]),
            usage: json!({
                "cum_input_tokens": 1_200_000,
                "cum_cache_read_tokens": 800_000,
                "cum_uncached_input_tokens": 400_000,
                "cum_output_tokens": 25_000,
                "usage_step_count": 5
            }),
            error: None,
            created_at: now_iso.clone(),
            updated_at: now_iso.clone(),
            closed_at: None,
        };
        save_supervisor_session(&dir, &mut resumed).unwrap();

        let after = query_usage_analytics(&dir, 30, 480).unwrap();
        assert_eq!(after["today"]["uncached_input_tokens"], json!(400_000));
        assert_eq!(after["today"]["cache_read_tokens"], json!(800_000));
        assert_eq!(after["today"]["output_tokens"], json!(25_000));
        assert_eq!(after["today"]["total_tokens"], json!(1_225_000));
        let last_day = after["daily"].as_array().unwrap().last().unwrap();
        let slice = &last_day["by_model"]["agy-acp::claude-sonnet-5-5"];
        assert_eq!(slice["total_tokens"], json!(1_225_000));
        assert_eq!(slice["billable_tokens"], json!(425_000));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pricing_matcher_applies_cache_discount_and_custom_overrides() {
        let dir = std::env::temp_dir().join(format!("ade_usage_pricing_{}", uuid::Uuid::new_v4()));
        let default_cfg = load_usage_pricing(&dir);
        let sonnet = resolve_model_rate("agy-acp", "claude-sonnet-5-5", &default_cfg);
        assert_eq!(sonnet.tier_id, "claude-sonnet");
        assert_eq!(sonnet.input_per_m, 3.0);
        assert_eq!(sonnet.cache_read_per_m, 0.3);

        let dsh = resolve_model_rate("dsh-acp", "", &default_cfg);
        assert_eq!(dsh.tier_id, "deepseek-chat");

        let saved = save_usage_pricing(
            &dir,
            &json!({
                "currency": "CNY",
                "usd_to_cny": 7.3,
                "daily_token_budget": 8_000_000,
                "daily_cost_budget_usd": 15.0,
                "custom_rates": [
                    {
                        "pattern": "gemini-4-neon",
                        "label": "My Neon Rate",
                        "input_per_m": 0.5,
                        "cache_read_per_m": 0.1,
                        "output_per_m": 3.0
                    }
                ]
            }),
        )
        .unwrap();
        assert_eq!(saved.currency, "CNY");
        assert_eq!(saved.daily_token_budget, 8_000_000);
        let custom = resolve_model_rate("agy-acp", "gemini-4-neon", &saved);
        assert_eq!(custom.tier_id, "custom:gemini-4-neon");
        assert_eq!(custom.input_per_m, 0.5);
        assert_eq!(custom.output_per_m, 3.0);

        let (cost, savings) = compute_token_cost_usd(500_000, 1_000_000, 0, 200_000, &custom);
        // 0.5M*0.5 ($0.25) + 1.0M*0.1 ($0.10) + 0.2M*3.0 ($0.60) = $0.95; savings = 1.0M*(0.5-0.1) = $0.40
        assert!((cost - 0.95).abs() < 0.0001);
        assert!((savings - 0.40).abs() < 0.0001);

        let _ = fs::remove_dir_all(&dir);
    }
}
