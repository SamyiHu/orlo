//! Unified settings, environment probe, rotating JSONL logs, open-dir, and Privacy-Gate notifier.
//!
//! Parity with `runtime/routes/settings.py`, `runtime/logging_setup.py`,
//! `runtime/notifier.py`, `runtime/paths.py`, and `desktop/env_probe.py`.

use crate::paths::{get_web_dist_dir, norm_slash, user_home_dir};
use crate::privacy::PrivacyGate;
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const VALID_LEVELS: &[&str] = &["DEBUG", "INFO", "WARNING", "ERROR"];
pub const DIAGNOSTICS_TOOLS: &[&str] = &[
    "git",
    "node",
    "npm",
    "dsh-acp",
    "agy-acp",
    "trae-acp",
    "codebuddy-acp",
    "opencode-acp",
    "agy",
    "dsh",
    "traecli",
    "codebuddy",
    "opencode",
    "claude",
    "codex",
];
pub const CLI_PROBE_TOOLS: &[&str] = &[
    "git",
    "node",
    "npm",
    "agy",
    "dsh",
    "traecli",
    "codebuddy",
    "opencode",
    "claude",
    "codex",
];

fn log_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn log_ring_buffer() -> &'static Mutex<VecDeque<Value>> {
    static BUF: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
    BUF.get_or_init(|| Mutex::new(VecDeque::with_capacity(600)))
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn format_systime_log_ts(st: SystemTime) -> String {
    let dur = st.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let h = secs_of_day / 3_600;
    let m = (secs_of_day % 3_600) / 60;
    let s = secs_of_day % 60;
    let (y, mo, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}", y, mo, d, h, m, s, millis)
}

pub fn utc_iso_from_unix_secs(total_secs: i64) -> String {
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let h = secs_of_day / 3_600;
    let m = (secs_of_day % 3_600) / 60;
    let s = secs_of_day % 60;
    let (y, mo, d) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", y, mo, d, h, m, s)
}

pub fn utc_now_iso() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    utc_iso_from_unix_secs(dur.as_secs() as i64)
}

pub fn utc_now_plus_secs_iso(delta_secs: i64) -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    utc_iso_from_unix_secs(dur.as_secs() as i64 + delta_secs)
}

/// Returns `(year, month 1..=12, day 1..=31, hour 0..=23, minute 0..=59, second 0..=59, cron_weekday 0=Sun..=6=Sat)`.
pub fn utc_ymdhms_weekday_from_unix_secs(total_secs: i64) -> (i64, u32, u32, u32, u32, u32, u32) {
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let h = (secs_of_day / 3_600) as u32;
    let m = ((secs_of_day % 3_600) / 60) as u32;
    let s = (secs_of_day % 60) as u32;
    let (y, mo, d) = civil_from_days(days);
    // 1970-01-01 was Thursday (4 when 0=Sun)
    let dow = (days + 4).rem_euclid(7) as u32;
    (y, mo, d, h, m, s, dow)
}

fn default_app_settings() -> Value {
    json!({
        "logging": {
            "level": "INFO",
            "http_access_log": true,
            "max_mb": 5,
            "backup_count": 5
        },
        "general": {
            "default_provider_id": "",
            "default_permission_policy": "auto_safe_all",
            "default_use_worktree": false,
            "multi_agent_approval_enabled": true,
            "ui_locale": "auto"
        },
        "memory_extraction": {
            "silent_enabled": true,
            "schedule_mode": "interval",
            "daily_time": "22:00",
            "interval_sec": 300,
            "idle_after_sec": 180,
            "min_new_events": 2,
            "mode": "agent",
            "provider_id": "",
            "auto_consolidate": true
        },
        "memory_embedding": {
            "enabled": false,
            "endpoint": "http://127.0.0.1:11434/api/embeddings",
            "model": "nomic-embed-text",
            "timeout_ms": 1500
        },
        "context_compaction": {
            "auto_enabled": true,
            "threshold_pct": 75,
            "keep_recent_turns": 4
        },
        "sandbox": {
            "os_restricted_triage": true,
            "scrub_sensitive_env": true
        },
        "harness_evolution": {
            "auto_enabled": false,
            "trigger": "on_failure",
            "provider_id": "",
            "verifier_cmd": ""
        },
        "update": {
            "auto_check": true,
            "auto_download": true,
            "include_prerelease": false,
            "check_interval_hours": 6,
            "repo": "",
            "preferred_asset": "setup_exe",
            "skipped_version": ""
        }
    })
}

pub fn normalize_daily_time(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((h_str, m_str)) = trimmed.split_once(':') {
        if let (Ok(h), Ok(m)) = (h_str.trim().parse::<u32>(), m_str.trim().parse::<u32>()) {
            if h <= 23 && m <= 59 {
                return format!("{:02}:{:02}", h, m);
            }
        }
    }
    "22:00".to_string()
}

pub fn parse_daily_time_hm(raw: &str) -> (u32, u32) {
    let norm = normalize_daily_time(raw);
    let mut parts = norm.split(':');
    let h = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(22);
    let m = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    (h.min(23), m.min(59))
}

fn deep_merge(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            for (k, v) in p {
                match b.get_mut(k) {
                    Some(existing) if existing.is_object() && v.is_object() => {
                        deep_merge(existing, v);
                    }
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, p) => {
            *b = p.clone();
        }
    }
}

fn normalize_app_settings(mut val: Value) -> Value {
    if !val.is_object() {
        val = default_app_settings();
    }
    let obj = val.as_object_mut().expect("object");
    let log_val = obj
        .entry("logging".to_string())
        .or_insert_with(|| default_app_settings()["logging"].clone());
    if !log_val.is_object() {
        *log_val = default_app_settings()["logging"].clone();
    }
    let log_obj = log_val.as_object_mut().expect("logging object");
    let lvl = log_obj
        .get("level")
        .and_then(|v| v.as_str())
        .unwrap_or("INFO")
        .to_ascii_uppercase();
    let norm_lvl = if VALID_LEVELS.contains(&lvl.as_str()) {
        lvl
    } else {
        "INFO".to_string()
    };
    log_obj.insert("level".to_string(), json!(norm_lvl));
    let access_log = log_obj
        .get("http_access_log")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    log_obj.insert("http_access_log".to_string(), json!(access_log));
    let max_mb = log_obj
        .get("max_mb")
        .and_then(|v| v.as_i64())
        .unwrap_or(5)
        .clamp(1, 50);
    log_obj.insert("max_mb".to_string(), json!(max_mb));
    let backup_count = log_obj
        .get("backup_count")
        .and_then(|v| v.as_i64())
        .unwrap_or(5)
        .clamp(1, 20);
    log_obj.insert("backup_count".to_string(), json!(backup_count));

    if !obj.get("general").map(|v| v.is_object()).unwrap_or(false) {
        obj.insert("general".to_string(), default_app_settings()["general"].clone());
    }
    if let Some(gen_obj) = obj.get_mut("general").and_then(|v| v.as_object_mut()) {
        let ma_enabled = gen_obj
            .get("multi_agent_approval_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        gen_obj.insert("multi_agent_approval_enabled".to_string(), json!(ma_enabled));
        let raw_locale = gen_obj
            .get("ui_locale")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("auto");
        let norm_locale = match raw_locale.to_ascii_lowercase().as_str() {
            "en" | "en-us" | "en_us" => "en-US".to_string(),
            "zh" | "zh-cn" | "zh_cn" => "zh-CN".to_string(),
            "auto" => "auto".to_string(),
            _ => raw_locale.to_string(),
        };
        gen_obj.insert("ui_locale".to_string(), json!(norm_locale));
    }

    let mem_val = obj
        .entry("memory_extraction".to_string())
        .or_insert_with(|| default_app_settings()["memory_extraction"].clone());
    if !mem_val.is_object() {
        *mem_val = default_app_settings()["memory_extraction"].clone();
    }
    if let Some(mem_obj) = mem_val.as_object_mut() {
        let silent_enabled = mem_obj
            .get("silent_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let schedule_mode_raw = mem_obj
            .get("schedule_mode")
            .and_then(|v| v.as_str())
            .unwrap_or("interval")
            .trim()
            .to_ascii_lowercase();
        let schedule_mode = if schedule_mode_raw == "daily" {
            "daily"
        } else {
            "interval"
        };
        let daily_time = mem_obj
            .get("daily_time")
            .and_then(|v| v.as_str())
            .map(normalize_daily_time)
            .unwrap_or_else(|| "22:00".to_string());
        let interval_sec = mem_obj
            .get("interval_sec")
            .and_then(|v| v.as_i64())
            .unwrap_or(300)
            .clamp(10, 604_800);
        let idle_after_sec = mem_obj
            .get("idle_after_sec")
            .and_then(|v| v.as_i64())
            .unwrap_or(180)
            .clamp(0, 86_400);
        let min_new_events = mem_obj
            .get("min_new_events")
            .and_then(|v| v.as_i64())
            .unwrap_or(2)
            .clamp(1, 100);
        let mode_raw = mem_obj
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("agent")
            .trim()
            .to_ascii_lowercase();
        let mode = if mode_raw == "heuristic" {
            "heuristic"
        } else {
            "agent"
        };
        let provider_id = mem_obj
            .get("provider_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let auto_consolidate = mem_obj
            .get("auto_consolidate")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        mem_obj.insert("silent_enabled".to_string(), json!(silent_enabled));
        mem_obj.insert("schedule_mode".to_string(), json!(schedule_mode));
        mem_obj.insert("daily_time".to_string(), json!(daily_time));
        mem_obj.insert("interval_sec".to_string(), json!(interval_sec));
        mem_obj.insert("idle_after_sec".to_string(), json!(idle_after_sec));
        mem_obj.insert("min_new_events".to_string(), json!(min_new_events));
        mem_obj.insert("mode".to_string(), json!(mode));
        mem_obj.insert("provider_id".to_string(), json!(provider_id));
        mem_obj.insert("auto_consolidate".to_string(), json!(auto_consolidate));
    }

    let emb_val = obj
        .entry("memory_embedding".to_string())
        .or_insert_with(|| default_app_settings()["memory_embedding"].clone());
    if !emb_val.is_object() {
        *emb_val = default_app_settings()["memory_embedding"].clone();
    }
    if let Some(emb_obj) = emb_val.as_object_mut() {
        let enabled = emb_obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        let endpoint = emb_obj
            .get("endpoint")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("http://127.0.0.1:11434/api/embeddings")
            .to_string();
        let model = emb_obj
            .get("model")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("nomic-embed-text")
            .to_string();
        let timeout_ms = emb_obj
            .get("timeout_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(1500)
            .clamp(200, 15_000);
        emb_obj.insert("enabled".to_string(), json!(enabled));
        emb_obj.insert("endpoint".to_string(), json!(endpoint));
        emb_obj.insert("model".to_string(), json!(model));
        emb_obj.insert("timeout_ms".to_string(), json!(timeout_ms));
    }

    let cmp_val = obj
        .entry("context_compaction".to_string())
        .or_insert_with(|| default_app_settings()["context_compaction"].clone());
    if !cmp_val.is_object() {
        *cmp_val = default_app_settings()["context_compaction"].clone();
    }
    if let Some(cmp_obj) = cmp_val.as_object_mut() {
        let auto_enabled = cmp_obj.get("auto_enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let threshold_pct = cmp_obj
            .get("threshold_pct")
            .and_then(|v| v.as_u64())
            .unwrap_or(75)
            .clamp(40, 95);
        let keep_recent_turns = cmp_obj
            .get("keep_recent_turns")
            .and_then(|v| v.as_u64())
            .unwrap_or(4)
            .clamp(1, 20);
        cmp_obj.insert("auto_enabled".to_string(), json!(auto_enabled));
        cmp_obj.insert("threshold_pct".to_string(), json!(threshold_pct));
        cmp_obj.insert("keep_recent_turns".to_string(), json!(keep_recent_turns));
    }

    let sb_val = obj
        .entry("sandbox".to_string())
        .or_insert_with(|| default_app_settings()["sandbox"].clone());
    if !sb_val.is_object() {
        *sb_val = default_app_settings()["sandbox"].clone();
    }
    if let Some(sb_obj) = sb_val.as_object_mut() {
        let os_restricted_triage = sb_obj
            .get("os_restricted_triage")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let scrub_sensitive_env = sb_obj
            .get("scrub_sensitive_env")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        sb_obj.insert("os_restricted_triage".to_string(), json!(os_restricted_triage));
        sb_obj.insert("scrub_sensitive_env".to_string(), json!(scrub_sensitive_env));
    }

    let evo_val = obj
        .entry("harness_evolution".to_string())
        .or_insert_with(|| default_app_settings()["harness_evolution"].clone());
    if !evo_val.is_object() {
        *evo_val = default_app_settings()["harness_evolution"].clone();
    }
    if let Some(evo_obj) = evo_val.as_object_mut() {
        let auto_enabled = evo_obj
            .get("auto_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let trigger_raw = evo_obj
            .get("trigger")
            .and_then(|v| v.as_str())
            .unwrap_or("on_failure");
        let trigger = if trigger_raw == "always" {
            "always"
        } else {
            "on_failure"
        };
        let provider_id = evo_obj
            .get("provider_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let verifier_cmd = evo_obj
            .get("verifier_cmd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        evo_obj.insert("auto_enabled".to_string(), json!(auto_enabled));
        evo_obj.insert("trigger".to_string(), json!(trigger));
        evo_obj.insert("provider_id".to_string(), json!(provider_id));
        evo_obj.insert("verifier_cmd".to_string(), json!(verifier_cmd));
    }

    let upd_val = obj
        .entry("update".to_string())
        .or_insert_with(|| default_app_settings()["update"].clone());
    if !upd_val.is_object() {
        *upd_val = default_app_settings()["update"].clone();
    }
    if let Some(upd_obj) = upd_val.as_object_mut() {
        let auto_check = upd_obj
            .get("auto_check")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let auto_download = upd_obj
            .get("auto_download")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let include_prerelease = upd_obj
            .get("include_prerelease")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let check_interval_hours = upd_obj
            .get("check_interval_hours")
            .and_then(|v| v.as_u64())
            .unwrap_or(6)
            .clamp(1, 168);
        let repo = upd_obj
            .get("repo")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let pref_raw = upd_obj
            .get("preferred_asset")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("setup_exe")
            .to_ascii_lowercase();
        let preferred_asset = match pref_raw.as_str() {
            "msi" => "msi",
            "cli_exe" => "cli_exe",
            _ => "setup_exe",
        };
        let skipped_version = upd_obj
            .get("skipped_version")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        upd_obj.insert("auto_check".to_string(), json!(auto_check));
        upd_obj.insert("auto_download".to_string(), json!(auto_download));
        upd_obj.insert("include_prerelease".to_string(), json!(include_prerelease));
        upd_obj.insert("check_interval_hours".to_string(), json!(check_interval_hours));
        upd_obj.insert("repo".to_string(), json!(repo));
        upd_obj.insert("preferred_asset".to_string(), json!(preferred_asset));
        upd_obj.insert("skipped_version".to_string(), json!(skipped_version));
    }
    val
}

pub fn get_ui_locale(data_dir: &Path) -> String {
    load_app_settings(data_dir)
        .get("general")
        .and_then(|g| g.get("ui_locale"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto")
        .to_string()
}

pub fn is_english_locale(data_dir: &Path) -> bool {
    let loc = get_ui_locale(data_dir).to_ascii_lowercase();
    loc == "en" || loc.starts_with("en-") || loc.starts_with("en_")
}

pub fn load_harness_evolution_config(data_dir: &Path) -> Value {
    load_app_settings(data_dir)
        .get("harness_evolution")
        .cloned()
        .unwrap_or_else(|| default_app_settings()["harness_evolution"].clone())
}

pub fn is_multi_agent_approval_enabled(data_dir: &Path) -> bool {
    load_app_settings(data_dir)
        .get("general")
        .and_then(|g| g.get("multi_agent_approval_enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

pub fn load_memory_extraction_config(data_dir: &Path) -> Value {
    load_app_settings(data_dir)
        .get("memory_extraction")
        .cloned()
        .unwrap_or_else(|| default_app_settings()["memory_extraction"].clone())
}

pub fn load_memory_embedding_config(data_dir: &Path) -> Value {
    load_app_settings(data_dir)
        .get("memory_embedding")
        .cloned()
        .unwrap_or_else(|| default_app_settings()["memory_embedding"].clone())
}

pub fn load_context_compaction_config(data_dir: &Path) -> Value {
    load_app_settings(data_dir)
        .get("context_compaction")
        .cloned()
        .unwrap_or_else(|| default_app_settings()["context_compaction"].clone())
}

pub fn load_sandbox_config(data_dir: &Path) -> Value {
    load_app_settings(data_dir)
        .get("sandbox")
        .cloned()
        .unwrap_or_else(|| default_app_settings()["sandbox"].clone())
}

pub fn load_update_config(data_dir: &Path) -> Value {
    load_app_settings(data_dir)
        .get("update")
        .cloned()
        .unwrap_or_else(|| default_app_settings()["update"].clone())
}

pub fn load_app_settings(data_dir: &Path) -> Value {
    let fp = data_dir.join("runs").join("settings.json");
    let mut merged = default_app_settings();
    if let Ok(text) = fs::read_to_string(&fp) {
        if let Ok(raw) = serde_json::from_str::<Value>(&text) {
            deep_merge(&mut merged, &raw);
        }
    }
    normalize_app_settings(merged)
}

pub fn save_app_settings(data_dir: &Path, patch: &Value) -> Value {
    let runs_dir = data_dir.join("runs");
    let _ = fs::create_dir_all(&runs_dir);
    let mut current = load_app_settings(data_dir);
    deep_merge(&mut current, patch);
    let normalized = normalize_app_settings(current);
    let fp = runs_dir.join("settings.json");
    if let Ok(text) = serde_json::to_string_pretty(&normalized) {
        let _ = fs::write(&fp, format!("{}\n", text));
    }
    normalized
}

fn rotate_log_if_needed(log_file: &Path, max_bytes: u64, backup_count: usize) {
    let Ok(meta) = fs::metadata(log_file) else {
        return;
    };
    if meta.len() < max_bytes {
        return;
    }
    for i in (1..=backup_count).rev() {
        let dst = log_file.with_file_name(format!("orlo-desktop.log.{}", i));
        if i == backup_count {
            let _ = fs::remove_file(&dst);
        }
        let src = if i == 1 {
            log_file.to_path_buf()
        } else {
            log_file.with_file_name(format!("orlo-desktop.log.{}", i - 1))
        };
        if src.is_file() {
            let _ = fs::rename(&src, &dst);
        }
    }
}

pub fn append_log_entry(data_dir: &Path, level: &str, logger: &str, msg: &str) {
    let norm_level = level.trim().to_ascii_uppercase();
    let lvl = if VALID_LEVELS.contains(&norm_level.as_str()) {
        norm_level
    } else {
        "INFO".to_string()
    };
    let entry = json!({
        "ts": format_systime_log_ts(SystemTime::now()),
        "level": lvl,
        "logger": logger,
        "msg": msg,
    });

    if let Ok(mut buf) = log_ring_buffer().lock() {
        if buf.len() >= 600 {
            buf.pop_front();
        }
        buf.push_back(entry.clone());
    }

    let _guard = log_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let settings = load_app_settings(data_dir);
    let max_mb = settings["logging"]["max_mb"].as_u64().unwrap_or(5);
    let backup_count = settings["logging"]["backup_count"].as_u64().unwrap_or(5) as usize;
    let log_dir = data_dir.join("runs").join("logs");
    if fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let log_file = log_dir.join("orlo-desktop.log");
    rotate_log_if_needed(&log_file, max_mb * 1024 * 1024, backup_count);
    if let Ok(mut fh) = OpenOptions::new().create(true).append(true).open(&log_file) {
        if let Ok(line) = serde_json::to_string(&entry) {
            let _ = writeln!(fh, "{}", line);
        }
    }
}

fn parse_log_line(raw: &str) -> Option<Value> {
    let line = raw.trim();
    if line.is_empty() {
        return None;
    }
    if line.starts_with('{') {
        if let Ok(obj) = serde_json::from_str::<Value>(line) {
            if let Some(map) = obj.as_object() {
                if map.contains_key("msg") {
                    let ts = map.get("ts").and_then(|v| v.as_str()).unwrap_or("");
                    let level = map
                        .get("level")
                        .and_then(|v| v.as_str())
                        .unwrap_or("INFO")
                        .to_ascii_uppercase();
                    let logger = map
                        .get("logger")
                        .and_then(|v| v.as_str())
                        .unwrap_or("workflow");
                    let msg = map.get("msg").and_then(|v| v.as_str()).unwrap_or("");
                    return Some(json!({
                        "ts": ts,
                        "level": level,
                        "logger": logger,
                        "msg": msg,
                    }));
                }
            }
        }
    }
    let line_level = if line.contains(" ERROR ") || line.contains("[ERROR]") {
        "ERROR"
    } else if line.contains(" WARNING ") || line.contains(" WARN ") || line.contains("[WARN]") {
        "WARNING"
    } else if line.contains(" DEBUG ") || line.contains("[DEBUG]") {
        "DEBUG"
    } else {
        "INFO"
    };
    Some(json!({
        "ts": "",
        "level": line_level,
        "logger": "workflow.raw",
        "msg": line,
    }))
}

pub fn read_recent_logs(
    data_dir: &Path,
    level: Option<&str>,
    source: Option<&str>,
    search: Option<&str>,
    limit: usize,
) -> Value {
    let log_dir = data_dir.join("runs").join("logs");
    let log_file = log_dir.join("orlo-desktop.log");
    let lim = limit.clamp(10, 1000);

    let mut entries: Vec<Value> = Vec::new();
    if log_file.is_file() {
        if let Ok(mut fh) = File::open(&log_file) {
            if let Ok(meta) = fh.metadata() {
                let size = meta.len();
                let read_bytes = size.min(512 * 1024);
                let sought = size > read_bytes;
                if sought {
                    let _ = fh.seek(SeekFrom::Start(size - read_bytes));
                }
                let mut buf = Vec::with_capacity(read_bytes as usize);
                if fh.read_to_end(&mut buf).is_ok() {
                    let chunk = String::from_utf8_lossy(&buf);
                    let mut lines: Vec<&str> = chunk.lines().collect();
                    if sought && !lines.is_empty() {
                        lines.remove(0);
                    }
                    for raw in lines {
                        if let Some(parsed) = parse_log_line(raw) {
                            entries.push(parsed);
                        }
                    }
                }
            }
        }
    }

    if entries.is_empty() && !log_file.is_file() {
        if let Ok(buf) = log_ring_buffer().lock() {
            entries = buf.iter().cloned().collect();
        }
    }

    let lvl_filter = level
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty() && s != "ALL");
    let src_filter = source
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "all");
    let q_filter = search
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let filtered: Vec<Value> = entries
        .into_iter()
        .filter(|e| {
            let e_lvl = e.get("level").and_then(|v| v.as_str()).unwrap_or("INFO");
            let e_logger = e
                .get("logger")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let e_msg = e
                .get("msg")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();

            if let Some(ref lf) = lvl_filter {
                if e_lvl != lf && !(lf == "WARN" && e_lvl == "WARNING") {
                    return false;
                }
            }
            if let Some(ref sf) = src_filter {
                if !e_logger.contains(sf) && !e_msg.contains(sf) {
                    return false;
                }
            }
            if let Some(ref q) = q_filter {
                if !e_msg.contains(q)
                    && !e_logger.contains(q)
                    && !e_lvl.to_ascii_lowercase().contains(q)
                {
                    return false;
                }
            }
            true
        })
        .collect();

    let total_matched = filtered.len();
    let start = total_matched.saturating_sub(lim);
    let tail_entries: Vec<Value> = filtered.into_iter().skip(start).collect();

    let mut files_meta: Vec<(SystemTime, Value)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&log_dir) {
        for item in rd.flatten() {
            let p = item.path();
            if !p.is_file() {
                continue;
            }
            if let Ok(meta) = item.metadata() {
                let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                files_meta.push((
                    mtime,
                    json!({
                        "name": item.file_name().to_string_lossy().to_string(),
                        "path": norm_slash(&p),
                        "size_bytes": meta.len(),
                        "updated_at": format_systime_log_ts(mtime),
                    }),
                ));
            }
        }
    }
    files_meta.sort_by(|a, b| b.0.cmp(&a.0));
    let files: Vec<Value> = files_meta.into_iter().map(|(_, v)| v).collect();

    let settings = load_app_settings(data_dir);
    let log_dir_str = norm_slash(&log_dir);
    let log_file_str = norm_slash(&log_file);
    json!({
        "entries": tail_entries,
        "total_matched": total_matched,
        "total": tail_entries.len(),
        "files": files,
        "log_dir": log_dir_str,
        "log_file": log_file_str,
        "path": log_file_str,
        "logging": settings["logging"],
        "_engine": "rust-native",
    })
}

pub fn clear_logs(data_dir: &Path) -> Value {
    if let Ok(mut buf) = log_ring_buffer().lock() {
        buf.clear();
    }
    let _guard = log_write_lock().lock().unwrap_or_else(|e| e.into_inner());
    let log_file = data_dir.join("runs").join("logs").join("orlo-desktop.log");
    let ok = if log_file.is_file() {
        fs::write(&log_file, "").is_ok()
    } else {
        true
    };
    json!({ "ok": ok, "_engine": "rust-native" })
}

pub fn ensure_log_file(data_dir: &Path) -> Result<PathBuf, String> {
    let log_dir = data_dir.join("runs").join("logs");
    fs::create_dir_all(&log_dir).map_err(|e| format!("Failed to create log dir: {}", e))?;
    let log_file = log_dir.join("orlo-desktop.log");
    if !log_file.is_file() {
        fs::write(&log_file, "").map_err(|e| format!("Failed to init log file: {}", e))?;
    }
    Ok(log_file)
}

pub fn describe_paths(data_dir: &Path) -> Value {
    let web_dist = get_web_dist_dir(data_dir);
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| data_dir.to_path_buf());
    let resolved = crate::paths::resolve_initial_data_dir_with_info();
    let trusted = crate::workspace::TrustedWorkspaceRoots::load(data_dir, &[]);
    json!({
        "frozen": false,
        "bundle_dir": norm_slash(&exe_dir),
        "data_dir": norm_slash(data_dir),
        "data_dir_source": resolved.source,
        "pointer_file": resolved.pointer_file.as_deref().map(norm_slash),
        "pointer_configured": resolved.pointer_configured,
        "data_dir_warning": resolved.warning,
        "trusted_readonly_roots": trusted.readonly_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
        "trusted_writable_roots": trusted.writable_roots.iter().map(|p| norm_slash(p)).collect::<Vec<_>>(),
        "web_dist_dir": norm_slash(&web_dist),
        "web_dist_exists": web_dist.is_dir(),
    })
}

pub fn load_env_overrides(data_dir: &Path) -> Value {
    let fp = data_dir.join("env_overrides.json");
    let mut extra_path_dirs: Vec<Value> = Vec::new();
    let mut tool_paths = Map::new();
    if let Ok(text) = fs::read_to_string(&fp) {
        if let Ok(raw) = serde_json::from_str::<Value>(&text) {
            if let Some(arr) = raw.get("extra_path_dirs").and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        extra_path_dirs.push(json!(s));
                    }
                }
            }
            if let Some(obj) = raw.get("tool_paths").and_then(|v| v.as_object()) {
                for (k, v) in obj {
                    if let Some(vs) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        let ks = k.trim();
                        if !ks.is_empty() {
                            tool_paths.insert(ks.to_string(), json!(vs));
                        }
                    }
                }
            }
        }
    }
    json!({
        "extra_path_dirs": extra_path_dirs,
        "tool_paths": tool_paths,
    })
}

fn common_cli_dirs() -> Vec<PathBuf> {
    let home = PathBuf::from(user_home_dir());
    let mut candidates = vec![
        home.join(".local").join("bin"),
        home.join(".cargo").join("bin"),
        home.join(".bun").join("bin"),
        home.join(".gemini").join("bin"),
        home.join(".dsh").join("bin"),
        home.join(".opencode").join("bin"),
        home.join(".trae-cli").join("bin"),
        home.join(".trae").join("bin"),
        home.join(".codebuddy").join("bin"),
        home.join("scoop").join("shims"),
    ];
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home.join("AppData").join("Roaming"));
        let localapp = std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home.join("AppData").join("Local"));
        let prog_files = std::env::var("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(r"C:\Program Files"));
        candidates.extend([
            appdata.join("npm"),
            localapp.join("Programs").join("Git").join("cmd"),
            localapp.join("Programs").join("Git").join("bin"),
            prog_files.join("Git").join("cmd"),
            prog_files.join("nodejs"),
            localapp.join("Microsoft").join("WinGet").join("Links"),
            localapp.join("DSH"),
            localapp.join("Programs").join("DSH"),
            localapp.join("opencode"),
            localapp.join("traecli"),
            localapp.join("Programs").join("trae-cli"),
        ]);
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.extend([PathBuf::from("/usr/local/bin"), PathBuf::from("/opt/homebrew/bin")]);
    }
    candidates.into_iter().filter(|p| p.is_dir()).collect()
}

pub fn find_executable_in_dirs(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }

    #[cfg(target_os = "windows")]
    const WIN_EXTS: &[&str] = &[".exe", ".cmd", ".bat", ".com"];

    let direct = Path::new(trimmed);
    if direct.is_absolute() || trimmed.contains('/') || trimmed.contains('\\') {
        #[cfg(target_os = "windows")]
        {
            if direct.extension().is_none() {
                for ext in WIN_EXTS {
                    let cand = PathBuf::from(format!("{}{}", trimmed, ext));
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
            }
        }
        if direct.is_file() {
            return Some(direct.to_path_buf());
        }
        return None;
    }

    #[cfg(target_os = "windows")]
    {
        let lower = trimmed.to_ascii_lowercase();
        let has_win_ext = WIN_EXTS.iter().any(|ext| lower.ends_with(ext));
        for dir in dirs {
            if has_win_ext {
                let candidate = dir.join(trimmed);
                if candidate.is_file() {
                    return Some(candidate);
                }
            } else {
                // Strictly prefer real Win32 executables/shims (.exe/.cmd/.bat/.com) so extensionless
                // npm POSIX shims (`#!/bin/sh`, e.g. `%APPDATA%\npm\dsh`) never trigger Win32 os error 193.
                for ext in WIN_EXTS {
                    let candidate = dir.join(format!("{}{}", trimmed, ext));
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
        return None;
    }

    #[cfg(not(target_os = "windows"))]
    {
        for dir in dirs {
            let candidate = dir.join(trimmed);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
    }
}

pub fn augmented_search_dirs(data_dir: &Path) -> (Vec<PathBuf>, Vec<String>) {
    let overrides = load_env_overrides(data_dir);
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some(path_os) = std::env::var_os("PATH") {
        for p in std::env::split_paths(&path_os) {
            let key = norm_slash(&p).to_ascii_lowercase();
            if !key.is_empty() && seen.insert(key) {
                dirs.push(p);
            }
        }
    }

    let mut extra: Vec<PathBuf> = Vec::new();
    if let Some(arr) = overrides.get("extra_path_dirs").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let p = PathBuf::from(s);
                if p.is_dir() {
                    extra.push(p);
                }
            }
        }
    }
    extra.extend(common_cli_dirs());

    let mut added: Vec<String> = Vec::new();
    for d in extra {
        let norm = norm_slash(&d);
        let key = norm.to_ascii_lowercase();
        if seen.insert(key) {
            added.push(norm);
            dirs.push(d);
        }
    }
    (dirs, added)
}

pub fn probe_env(data_dir: &Path, tools: &[&str]) -> Value {
    let overrides = load_env_overrides(data_dir);
    let tool_overrides = overrides.get("tool_paths").and_then(|v| v.as_object());
    let (dirs, added) = augmented_search_dirs(data_dir);

    let mut probed = Map::new();
    for name in tools {
        if let Some(custom) = tool_overrides
            .and_then(|m| m.get(*name))
            .and_then(|v| v.as_str())
        {
            let cp = PathBuf::from(custom);
            if cp.is_file() {
                probed.insert(
                    (*name).to_string(),
                    json!({
                        "found": true,
                        "path": norm_slash(&cp),
                        "source": "override",
                    }),
                );
                continue;
            }
        }
        let lookup = name.strip_suffix("-acp").unwrap_or(name);
        if let Some(found) = find_executable_in_dirs(lookup, &dirs) {
            probed.insert(
                (*name).to_string(),
                json!({
                    "found": true,
                    "path": norm_slash(&found),
                    "source": "PATH",
                }),
            );
        } else {
            probed.insert(
                (*name).to_string(),
                json!({
                    "found": false,
                    "path": Value::Null,
                    "source": "missing",
                }),
            );
        }
    }

    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };

    json!({
        "platform": platform,
        "added_path_dirs": added,
        "tools": probed,
        "sandbox": crate::process_guard::probe_os_sandbox_capabilities(data_dir),
    })
}

pub fn get_settings(
    data_dir: &Path,
    supervisor_providers: &[Value],
    notifier: &NotifierManager,
    cli_probe_cache: &Mutex<Option<Value>>,
    refresh: bool,
) -> Value {
    let app_cfg = load_app_settings(data_dir);

    let privacy_path = data_dir.join("registry").join("privacy.json");
    let mut privacy_cfg = json!({
        "enabled": true,
        "max_string_chars": 1200,
        "max_list_items": 30,
        "redact_keywords": [],
        "redact_regex": [],
    });
    if let Ok(text) = fs::read_to_string(&privacy_path) {
        if let Ok(raw) = serde_json::from_str::<Value>(&text) {
            if raw.is_object() {
                deep_merge(&mut privacy_cfg, &raw);
            }
        }
    }

    let notif_path = data_dir.join("registry").join("notifications.json");
    let mut notif_channels = notifier.load_channels();
    if let Ok(text) = fs::read_to_string(&notif_path) {
        if let Ok(raw) = serde_json::from_str::<Value>(&text) {
            if let Some(arr) = raw.get("channels").and_then(|v| v.as_array()) {
                notif_channels = arr.clone();
            }
        }
    }

    let env_overrides = load_env_overrides(data_dir);

    let cli_probe = {
        let mut cache = cli_probe_cache.lock().unwrap_or_else(|e| e.into_inner());
        if refresh || cache.is_none() {
            let mut probed = probe_env(data_dir, CLI_PROBE_TOOLS);
            if let Some(tools_map) = probed.get_mut("tools").and_then(|v| v.as_object_mut()) {
                for prov in supervisor_providers {
                    let pid = prov
                        .get("provider_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if pid == "mock-acp" || pid.is_empty() {
                        continue;
                    }
                    let cmd_name = prov
                        .get("command")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(pid);
                    let key = if tools_map.contains_key(cmd_name) {
                        cmd_name
                    } else {
                        pid
                    };
                    if prov
                        .get("available")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        let resolved = prov
                            .get("resolved_argv")
                            .and_then(|v| v.as_array())
                            .and_then(|a| a.first())
                            .and_then(|v| v.as_str())
                            .unwrap_or(cmd_name);
                        tools_map.insert(
                            key.to_string(),
                            json!({ "found": true, "path": resolved }),
                        );
                    }
                }
            }
            *cache = Some(probed);
        }
        cache.clone().unwrap_or_else(|| json!({ "tools": {} }))
    };

    let mut runtime_obj = describe_paths(data_dir)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let rust_bin = std::env::current_exe()
        .map(|p| norm_slash(&p))
        .unwrap_or_else(|_| "wf".to_string());
    let db_path = norm_slash(&data_dir.join("runs").join("runtime.db"));
    let log_dir = norm_slash(&data_dir.join("runs").join("logs"));
    let log_file = norm_slash(&data_dir.join("runs").join("logs").join("orlo-desktop.log"));

    runtime_obj.insert("python_bin".to_string(), json!("rust-native"));
    runtime_obj.insert("rust_bin".to_string(), json!(rust_bin));
    runtime_obj.insert("db_path".to_string(), json!(db_path));
    runtime_obj.insert("log_dir".to_string(), json!(log_dir));
    runtime_obj.insert("log_file".to_string(), json!(log_file));
    runtime_obj.insert("engine".to_string(), json!("rust-native"));

    json!({
        "runtime": runtime_obj,
        "logging": app_cfg["logging"],
        "general": app_cfg["general"],
        "memory_extraction": app_cfg["memory_extraction"],
        "harness_evolution": app_cfg["harness_evolution"],
        "update": app_cfg["update"],
        "privacy": privacy_cfg,
        "notifications": { "channels": notif_channels },
        "env_overrides": env_overrides,
        "cli_probe": cli_probe,
    })
}

pub fn update_settings(
    data_dir: &Path,
    payload: &Value,
    supervisor_providers: &[Value],
    notifier: &NotifierManager,
    cli_probe_cache: &Mutex<Option<Value>>,
) -> Value {
    let mut patch_app = Map::new();
    if let Some(l) = payload.get("logging").filter(|v| v.is_object()) {
        patch_app.insert("logging".to_string(), l.clone());
    }
    if let Some(g) = payload.get("general").filter(|v| v.is_object()) {
        patch_app.insert("general".to_string(), g.clone());
    }
    if let Some(m) = payload.get("memory_extraction").filter(|v| v.is_object()) {
        patch_app.insert("memory_extraction".to_string(), m.clone());
    }
    if let Some(he) = payload.get("harness_evolution").filter(|v| v.is_object()) {
        patch_app.insert("harness_evolution".to_string(), he.clone());
    }
    if let Some(up) = payload.get("update").filter(|v| v.is_object()) {
        patch_app.insert("update".to_string(), up.clone());
    }
    if !patch_app.is_empty() {
        let keys: Vec<String> = patch_app.keys().cloned().collect();
        save_app_settings(data_dir, &Value::Object(patch_app));
        append_log_entry(
            data_dir,
            "INFO",
            "workflow.settings",
            &format!("Updated app settings: keys={:?}", keys),
        );
    }

    if let Some(p_in) = payload.get("privacy").and_then(|v| v.as_object()) {
        let privacy_path = data_dir.join("registry").join("privacy.json");
        let mut existing: Map<String, Value> = fs::read_to_string(&privacy_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        if let Some(v) = p_in.get("enabled").and_then(|b| b.as_bool()) {
            existing.insert("enabled".to_string(), json!(v));
        }
        if let Some(v) = p_in.get("max_string_chars").and_then(|n| n.as_i64()) {
            existing.insert("max_string_chars".to_string(), json!(v.clamp(100, 20000)));
        }
        if let Some(v) = p_in.get("max_list_items").and_then(|n| n.as_i64()) {
            existing.insert("max_list_items".to_string(), json!(v.clamp(5, 500)));
        }
        if let Some(arr) = p_in.get("redact_keywords").and_then(|a| a.as_array()) {
            let cleaned: Vec<Value> = arr
                .iter()
                .filter_map(|k| k.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(|s| json!(s))
                .collect();
            existing.insert("redact_keywords".to_string(), Value::Array(cleaned));
        }
        if let Some(parent) = privacy_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string_pretty(&Value::Object(existing.clone())) {
            let _ = fs::write(&privacy_path, format!("{}\n", text));
        }
        append_log_entry(
            data_dir,
            "INFO",
            "workflow.settings",
            &format!(
                "Updated privacy gate config (enabled={:?})",
                existing.get("enabled")
            ),
        );
    }

    if let Some(channels) = payload
        .get("notifications")
        .and_then(|v| v.get("channels"))
        .and_then(|v| v.as_array())
    {
        let notif_path = data_dir.join("registry").join("notifications.json");
        if let Some(parent) = notif_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let body = json!({ "channels": channels });
        if let Ok(text) = serde_json::to_string_pretty(&body) {
            let _ = fs::write(&notif_path, format!("{}\n", text));
        }
        append_log_entry(
            data_dir,
            "INFO",
            "workflow.settings",
            &format!("Updated notification channels ({} channels)", channels.len()),
        );
    }

    if let Some(ov_in) = payload.get("env_overrides").and_then(|v| v.as_object()) {
        let extra_dirs: Vec<Value> = ov_in
            .get("extra_path_dirs")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()))
                    .map(|s| json!(s))
                    .collect()
            })
            .unwrap_or_default();
        let mut tool_paths = Map::new();
        if let Some(tp) = ov_in.get("tool_paths").and_then(|v| v.as_object()) {
            for (k, v) in tp {
                let ks = k.trim();
                if let Some(vs) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !ks.is_empty() {
                        tool_paths.insert(ks.to_string(), json!(vs));
                    }
                }
            }
        }
        let cleaned = json!({
            "extra_path_dirs": extra_dirs,
            "tool_paths": tool_paths,
        });
        let fp = data_dir.join("env_overrides.json");
        if let Ok(text) = serde_json::to_string_pretty(&cleaned) {
            let _ = fs::write(&fp, format!("{}\n", text));
        }
        if let Ok(mut cache) = cli_probe_cache.lock() {
            *cache = None;
        }
        crate::acp::invalidate_providers_cache(Some(data_dir));
        append_log_entry(
            data_dir,
            "INFO",
            "workflow.settings",
            "Updated env_overrides.json",
        );
    }

    get_settings(data_dir, supervisor_providers, notifier, cli_probe_cache, false)
}

pub fn open_local_dir(data_dir: &Path, target: &str) -> Result<Value, String> {
    let dir = if target.trim().eq_ignore_ascii_case("logs") {
        data_dir.join("runs").join("logs")
    } else {
        data_dir.to_path_buf()
    };
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建目录：{}", e))?;
    let canon = fs::canonicalize(&dir).unwrap_or(dir);
    let display = norm_slash(&canon);
    let spawn_res = if cfg!(target_os = "windows") {
        let win_path = display.replace('/', "\\");
        std::process::Command::new("explorer")
            .arg(win_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open")
            .arg(&canon)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    } else {
        std::process::Command::new("xdg-open")
            .arg(&canon)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    };
    spawn_res.map_err(|e| format!("无法打开目录：{}", e))?;
    Ok(json!({ "ok": true, "path": display }))
}

pub struct NotifierManager {
    data_dir: PathBuf,
    http_client: reqwest::Client,
    history: Mutex<VecDeque<Value>>,
}

impl NotifierManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            data_dir,
            http_client,
            history: Mutex::new(VecDeque::with_capacity(100)),
        }
    }

    pub fn load_channels(&self) -> Vec<Value> {
        let reg_dir = self.data_dir.join("registry");
        let mut order: Vec<String> = Vec::new();
        let mut map: std::collections::HashMap<String, Map<String, Value>> =
            std::collections::HashMap::new();

        let cfg_path = reg_dir.join("notifications.json");
        if let Ok(text) = fs::read_to_string(&cfg_path) {
            if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                if let Some(arr) = raw.get("channels").and_then(|v| v.as_array()) {
                    for ch in arr {
                        if let Some(obj) = ch.as_object() {
                            if let Some(cid) = obj.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                order.push(cid.to_string());
                                map.insert(cid.to_string(), obj.clone());
                            }
                        }
                    }
                }
            }
        }

        let ov_path = reg_dir.join("local.overrides.json");
        if let Ok(text) = fs::read_to_string(&ov_path) {
            if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                if let Some(arr) = raw
                    .get("notifications")
                    .and_then(|v| v.get("channels"))
                    .and_then(|v| v.as_array())
                {
                    for ch in arr {
                        if let Some(obj) = ch.as_object() {
                            if let Some(cid) = obj.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                if let Some(existing) = map.get_mut(cid) {
                                    for (k, v) in obj {
                                        existing.insert(k.clone(), v.clone());
                                    }
                                } else {
                                    order.push(cid.to_string());
                                    map.insert(cid.to_string(), obj.clone());
                                }
                            }
                        }
                    }
                }
            }
        }

        order
            .into_iter()
            .filter_map(|id| map.remove(&id).map(Value::Object))
            .collect()
    }

    pub fn list_history(&self, limit: usize) -> Vec<Value> {
        let lim = limit.clamp(1, 100);
        let buf = self.history.lock().unwrap_or_else(|e| e.into_inner());
        buf.iter().rev().take(lim).cloned().collect()
    }

    fn build_payload(kind: &str, title: &str, message: &str, link: Option<&str>) -> Value {
        let link_line = link.map(|l| format!("\nLink: {}", l)).unwrap_or_default();
        let body_text = format!("{}\n{}{}", title, message, link_line);
        match kind {
            "wecom" => {
                let extra = link
                    .map(|l| format!("\n[查看详情]({})", l))
                    .unwrap_or_default();
                json!({
                    "msgtype": "markdown",
                    "markdown": { "content": format!("**{}**\n{}{}", title, message, extra) }
                })
            }
            "feishu" => json!({
                "msg_type": "text",
                "content": { "text": body_text }
            }),
            "dingtalk" => {
                let extra = link
                    .map(|l| format!("\n[打开工作台]({})", l))
                    .unwrap_or_default();
                json!({
                    "msgtype": "markdown",
                    "markdown": { "title": title, "text": format!("### {}\n{}{}", title, message, extra) }
                })
            }
            "slack" => json!({ "text": body_text }),
            _ => json!({
                "title": title,
                "message": message,
                "link": link,
                "ts": utc_now_iso(),
            }),
        }
    }

    pub async fn notify(
        &self,
        event_type: &str,
        title: &str,
        message: &str,
        link: Option<&str>,
        metadata: Option<&Value>,
    ) -> Value {
        // Hard Privacy Gate: sanitize title, message, and metadata BEFORE any outbound delivery.
        let gate = PrivacyGate::from_data_dir(&self.data_dir);
        let safe_title = gate.sanitize_text(title);
        let safe_msg = gate.sanitize_text(message);
        let safe_meta = gate.sanitize_json(&metadata.cloned().unwrap_or_else(|| json!({})));

        let channels = self.load_channels();
        let mut deliveries: Vec<Value> = Vec::new();

        for ch in channels {
            if !ch.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            if let Some(allowed) = ch.get("events").and_then(|v| v.as_array()) {
                if !allowed.is_empty()
                    && !allowed.iter().any(|ev| ev.as_str() == Some(event_type))
                {
                    continue;
                }
            }
            let cid = ch.get("id").and_then(|v| v.as_str()).unwrap_or("unknown");
            let ckind = ch.get("kind").and_then(|v| v.as_str()).unwrap_or("log");
            if ckind == "log" {
                append_log_entry(
                    &self.data_dir,
                    "INFO",
                    "workflow.notify",
                    &format!("[{}] {} — {}", event_type, safe_title, safe_msg),
                );
                deliveries.push(json!({ "channel": cid, "kind": "log", "ok": true }));
                continue;
            }
            let url = ch
                .get("webhook_url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if url.is_empty() {
                deliveries.push(json!({
                    "channel": cid,
                    "kind": ckind,
                    "ok": false,
                    "error": "missing webhook_url",
                }));
                continue;
            }
            let timeout_sec = ch
                .get("timeout_sec")
                .and_then(|v| v.as_f64())
                .unwrap_or(6.0)
                .clamp(1.0, 30.0);
            let payload = Self::build_payload(ckind, &safe_title, &safe_msg, link);
            match self
                .http_client
                .post(url)
                .timeout(Duration::from_secs_f64(timeout_sec))
                .json(&payload)
                .send()
                .await
            {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    deliveries.push(json!({
                        "channel": cid,
                        "kind": ckind,
                        "ok": (200..300).contains(&code),
                        "status_code": code,
                    }));
                }
                Err(e) => {
                    deliveries.push(json!({
                        "channel": cid,
                        "kind": ckind,
                        "ok": false,
                        "error": e.to_string(),
                    }));
                }
            }
        }

        let record = json!({
            "ts": utc_now_iso(),
            "event_type": event_type,
            "title": safe_title,
            "message": safe_msg,
            "link": link,
            "metadata": safe_meta,
            "deliveries": deliveries,
        });
        if let Ok(mut buf) = self.history.lock() {
            if buf.len() >= 100 {
                buf.pop_front();
            }
            buf.push_back(record.clone());
        }
        record
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_logs_and_env_probe_parity() {
        let dir = std::env::temp_dir().join(format!("ade_settings_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();

        let saved = save_app_settings(
            &dir,
            &json!({ "logging": { "level": "debug", "max_mb": 99 } }),
        );
        assert_eq!(saved["logging"]["level"], "DEBUG");
        assert_eq!(saved["logging"]["max_mb"], 50);
        assert_eq!(saved["general"]["multi_agent_approval_enabled"], true);
        assert_eq!(saved["memory_extraction"]["silent_enabled"], true);
        assert_eq!(saved["memory_extraction"]["interval_sec"], 300);

        let updated_ma = save_app_settings(
            &dir,
            &json!({
                "general": { "multi_agent_approval_enabled": false },
                "memory_extraction": { "interval_sec": 3, "min_new_events": 5 }
            }),
        );
        assert_eq!(updated_ma["general"]["multi_agent_approval_enabled"], false);
        assert_eq!(is_multi_agent_approval_enabled(&dir), false);
        assert_eq!(updated_ma["memory_extraction"]["interval_sec"], 10);
        assert_eq!(updated_ma["memory_extraction"]["min_new_events"], 5);

        let notifier = NotifierManager::new(dir.clone());
        let cache = Mutex::new(None);
        let updated_evo = update_settings(
            &dir,
            &json!({
                "harness_evolution": {
                    "auto_enabled": true,
                    "trigger": "always",
                    "verifier_cmd": "echo VERIFIER_OK"
                }
            }),
            &[],
            &notifier,
            &cache,
        );
        assert_eq!(updated_evo["harness_evolution"]["auto_enabled"], true);
        assert_eq!(updated_evo["harness_evolution"]["trigger"], "always");
        assert_eq!(updated_evo["harness_evolution"]["verifier_cmd"], "echo VERIFIER_OK");
        let reloaded_settings = get_settings(&dir, &[], &notifier, &cache, false);
        assert_eq!(reloaded_settings["harness_evolution"]["auto_enabled"], true);
        assert_eq!(reloaded_settings["harness_evolution"]["trigger"], "always");
        assert_eq!(reloaded_settings["harness_evolution"]["verifier_cmd"], "echo VERIFIER_OK");

        append_log_entry(&dir, "INFO", "workflow.server", "boot complete");
        append_log_entry(&dir, "ERROR", "workflow.acp", "boom error");
        let logs = read_recent_logs(&dir, Some("ERROR"), Some("acp"), Some("boom"), 50);
        assert_eq!(logs["total_matched"], 1);
        assert_eq!(logs["entries"][0]["level"], "ERROR");
        assert!(logs.get("files").is_some());
        assert!(logs.get("log_file").is_some());

        let fake_bin = dir.join("fake-agy.exe");
        fs::write(&fake_bin, "bin").unwrap();
        fs::write(
            dir.join("env_overrides.json"),
            json!({
                "extra_path_dirs": [norm_slash(&dir)],
                "tool_paths": { "agy-acp": norm_slash(&fake_bin) }
            })
            .to_string(),
        )
        .unwrap();
        let env_res = probe_env(&dir, DIAGNOSTICS_TOOLS);
        assert_eq!(env_res["tools"]["agy-acp"]["found"], true);
        assert_eq!(env_res["tools"]["agy-acp"]["source"], "override");
        assert!(env_res["tools"].get("uv").is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn notifier_sanitizes_with_privacy_gate_before_recording() {
        let dir = std::env::temp_dir().join(format!("ade_notify_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry").join("privacy.json"),
            json!({
                "enabled": true,
                "redact_keywords": ["TOPSECRET_CLIENT"]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("notifications.json"),
            json!({
                "channels": [{ "id": "local-log", "kind": "log", "enabled": true }]
            })
            .to_string(),
        )
        .unwrap();

        let notifier = NotifierManager::new(dir.clone());
        let rec = notifier
            .notify(
                "bot_succeeded",
                "Alert TOPSECRET_CLIENT",
                "host=10.20.30.40 api_key=MYSECRETKEY1234",
                Some("http://127.0.0.1:8765/#inbox"),
                Some(&json!({ "client": "TOPSECRET_CLIENT" })),
            )
            .await;

        assert!(!rec["title"].as_str().unwrap().contains("TOPSECRET_CLIENT"));
        assert!(!rec["message"].as_str().unwrap().contains("10.20.30.40"));
        assert!(!rec["message"].as_str().unwrap().contains("MYSECRETKEY1234"));
        assert!(!rec["metadata"]["client"].as_str().unwrap().contains("TOPSECRET_CLIENT"));
        assert_eq!(notifier.list_history(10).len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }
}
