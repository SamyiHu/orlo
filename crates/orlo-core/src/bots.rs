//! Event-driven Background Sentinel Bot Engine (pure Rust, zero Python).
//!
//! 4-stage pipeline matching `runtime/bots.py`:
//!   1. Trigger   (`file_watch` | `cron` | `git_watch` | `webhook` | `manual`)
//!   2. Prefilter (zero-cost filename glob, keyword/regex match, min_matches, cooldown)
//!   3. Runner    (`workflow` graph via `RunEngine` | `agent_thread` via `SupervisorManager`)
//!   4. Delivery  (`silent_log` | `gate_review` | `open_session`)

use crate::engine::RunEngine;
use crate::paths::user_home_dir;
use crate::settings::{utc_now_iso, utc_ymdhms_weekday_from_unix_secs, NotifierManager};
use crate::store::{self, BotRunRecord};
use crate::supervisor::SupervisorManager;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;
use tokio::sync::broadcast;

fn bot_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$").expect("bot id re"))
}

fn default_glob() -> String {
    "*".to_string()
}
fn default_debounce() -> f64 {
    2.0
}
fn default_min_matches() -> i64 {
    1
}
fn default_max_bytes() -> i64 {
    512_000
}
fn default_manual() -> String {
    "manual".to_string()
}
fn default_workflow_kind() -> String {
    "workflow".to_string()
}
fn default_gate_review() -> String {
    "gate_review".to_string()
}
fn default_true() -> bool {
    true
}
fn default_read_only() -> String {
    "read_only".to_string()
}
fn default_max_steps() -> i64 {
    12
}
fn default_timeout_sec() -> i64 {
    300
}
fn default_cooldown_sec() -> i64 {
    30
}
fn default_notify_on() -> Vec<String> {
    vec!["waiting_human".to_string(), "failed".to_string()]
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotTriggerConfig {
    #[serde(default = "default_manual")]
    pub kind: String,
    #[serde(default)]
    pub cron: Option<String>,
    #[serde(default)]
    pub watch_dir: Option<String>,
    #[serde(default = "default_glob")]
    pub glob: String,
    #[serde(default = "default_debounce")]
    pub debounce_sec: f64,
    #[serde(default)]
    pub webhook_secret: Option<String>,
    #[serde(default)]
    pub git_repo_dir: Option<String>,
    #[serde(default)]
    pub git_branch: Option<String>,
}

impl Default for BotTriggerConfig {
    fn default() -> Self {
        Self {
            kind: default_manual(),
            cron: None,
            watch_dir: None,
            glob: default_glob(),
            debounce_sec: default_debounce(),
            webhook_secret: None,
            git_repo_dir: None,
            git_branch: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotPrefilterConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub filename_glob: Option<String>,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub regex: Option<String>,
    #[serde(default = "default_min_matches")]
    pub min_matches: i64,
    #[serde(default = "default_max_bytes")]
    pub max_bytes: i64,
}

impl Default for BotPrefilterConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            filename_glob: None,
            keywords: Vec::new(),
            regex: None,
            min_matches: 1,
            max_bytes: 512_000,
        }
    }
}

impl BotPrefilterConfig {
    pub fn has_active_rules(&self) -> bool {
        self.filename_glob
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            || !self.keywords.is_empty()
            || self
                .regex
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotTargetConfig {
    #[serde(default = "default_workflow_kind")]
    pub kind: String,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub params: serde_json::Map<String, Value>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub skill_id: Option<String>,
    #[serde(default)]
    pub prompt_template: String,
    #[serde(default)]
    pub use_worktree: bool,
}

impl Default for BotTargetConfig {
    fn default() -> Self {
        Self {
            kind: default_workflow_kind(),
            workflow_id: None,
            params: serde_json::Map::new(),
            provider_id: None,
            project_id: None,
            skill_id: None,
            prompt_template: String::new(),
            use_worktree: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotDeliveryConfig {
    #[serde(default = "default_gate_review")]
    pub mode: String,
    #[serde(default)]
    pub session_provider_id: Option<String>,
    #[serde(default)]
    pub session_project_id: Option<String>,
    #[serde(default)]
    pub session_prompt_template: String,
    #[serde(default = "default_true")]
    pub notify_desktop: bool,
}

impl Default for BotDeliveryConfig {
    fn default() -> Self {
        Self {
            mode: default_gate_review(),
            session_provider_id: None,
            session_project_id: None,
            session_prompt_template: String::new(),
            notify_desktop: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotPolicyConfig {
    #[serde(default = "default_read_only")]
    pub tool_scope: String,
    #[serde(default = "default_max_steps")]
    pub max_steps: i64,
    #[serde(default = "default_timeout_sec")]
    pub timeout_sec: i64,
    #[serde(default = "default_cooldown_sec")]
    pub cooldown_sec: i64,
}

impl Default for BotPolicyConfig {
    fn default() -> Self {
        Self {
            tool_scope: default_read_only(),
            max_steps: default_max_steps(),
            timeout_sec: default_timeout_sec(),
            cooldown_sec: default_cooldown_sec(),
        }
    }
}

pub const CURRENT_BOT_SCHEMA_VERSION: &str = "1.0";

fn default_bot_schema_version() -> String {
    CURRENT_BOT_SCHEMA_VERSION.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotConfig {
    #[serde(default = "default_bot_schema_version")]
    pub schema_version: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub trigger: BotTriggerConfig,
    #[serde(default)]
    pub prefilter: BotPrefilterConfig,
    #[serde(default, alias = "runner")]
    pub target: BotTargetConfig,
    #[serde(default)]
    pub delivery: BotDeliveryConfig,
    #[serde(default)]
    pub policy: BotPolicyConfig,
    #[serde(default = "default_notify_on")]
    pub notify_on: Vec<String>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn match_cron_field(expr: &str, value: u32, min_val: u32, max_val: u32) -> bool {
    let _ = max_val;
    for raw in expr.split(',') {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        let (base, step) = if let Some((b, s)) = part.split_once('/') {
            let st = s.trim().parse::<u32>().unwrap_or(1).max(1);
            (b.trim(), st)
        } else {
            (part, 1)
        };
        if base == "*" {
            if value >= min_val && (value - min_val) % step == 0 {
                return true;
            }
            continue;
        }
        if let Some((lo_s, hi_s)) = base.split_once('-') {
            if let (Ok(lo), Ok(hi)) = (lo_s.trim().parse::<u32>(), hi_s.trim().parse::<u32>()) {
                if value >= lo && value <= hi && (value - lo) % step == 0 {
                    return true;
                }
            }
            continue;
        }
        if let Ok(exact) = base.parse::<u32>() {
            if exact == value {
                return true;
            }
        }
    }
    false
}

/// Returns the local system UTC offset in seconds (e.g. `+28800` for UTC+8).
#[cfg(target_os = "windows")]
pub fn local_utc_offset_secs() -> i64 {
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SystemTimeWin {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    #[repr(C)]
    struct TimeZoneInformation {
        bias: i32,
        standard_name: [u16; 32],
        standard_date: SystemTimeWin,
        standard_bias: i32,
        daylight_name: [u16; 32],
        daylight_date: SystemTimeWin,
        daylight_bias: i32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTimeZoneInformation(lp_time_zone_information: *mut TimeZoneInformation) -> u32;
    }

    let mut tzi = std::mem::MaybeUninit::<TimeZoneInformation>::zeroed();
    let tz_id = unsafe { GetTimeZoneInformation(tzi.as_mut_ptr()) };
    if tz_id == u32::MAX {
        return 0;
    }
    let tzi = unsafe { tzi.assume_init() };
    let extra_bias = match tz_id {
        1 => tzi.standard_bias,
        2 => tzi.daylight_bias,
        _ => 0,
    };
    -((tzi.bias + extra_bias) as i64) * 60
}

#[cfg(not(target_os = "windows"))]
pub fn local_utc_offset_secs() -> i64 {
    0
}

/// Matches a 5-field cron expression after shifting UTC `unix_secs` by `offset_secs`.
pub fn cron_matches_with_offset(expr: &str, unix_secs: i64, offset_secs: i64) -> bool {
    cron_matches(expr, unix_secs + offset_secs)
}

/// Matches a 5-field cron expression against the host's local system clock.
pub fn cron_matches_local(expr: &str, unix_secs: i64) -> bool {
    cron_matches_with_offset(expr, unix_secs, local_utc_offset_secs())
}

/// Matches a 5-field cron expression (`minute hour dom month dow`; Sunday=0 or 7).
pub fn cron_matches(expr: &str, unix_secs: i64) -> bool {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    let (_y, mon, dom, hour, minute, _s, cron_dow) = utc_ymdhms_weekday_from_unix_secs(unix_secs);
    let dow_ok = match_cron_field(fields[4], cron_dow, 0, 7)
        || (cron_dow == 0 && match_cron_field(fields[4], 7, 0, 7));
    match_cron_field(fields[0], minute, 0, 59)
        && match_cron_field(fields[1], hour, 0, 23)
        && match_cron_field(fields[2], dom, 1, 31)
        && match_cron_field(fields[3], mon, 1, 12)
        && dow_ok
}

fn glob_matches(pattern: &str, text: &str) -> bool {
    let pat = pattern.trim().to_ascii_lowercase();
    let txt = text.to_ascii_lowercase();
    if pat.is_empty() || pat == "*" {
        return true;
    }
    let mut regex_s = String::from("^");
    for ch in pat.chars() {
        match ch {
            '*' => regex_s.push_str(".*"),
            '?' => regex_s.push('.'),
            other => regex_s.push_str(&regex::escape(&other.to_string())),
        }
    }
    regex_s.push('$');
    Regex::new(&regex_s)
        .map(|re| re.is_match(&txt))
        .unwrap_or(false)
}

fn expand_dir(raw: &str, data_dir: &Path) -> PathBuf {
    let root_s = data_dir.to_string_lossy().to_string();
    let home_s = user_home_dir();
    let s = raw
        .replace("${ORLO_ROOT}", &root_s)
        .replace("${WORKFLOW_ROOT}", &root_s)
        .replace("${USER_HOME}", &home_s);
    let p = PathBuf::from(s);
    if p.is_absolute() {
        p
    } else {
        data_dir.join(p)
    }
}

/// Constant-time equality check for webhook secrets.
fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn evaluate_prefilter(
    prefilter: &BotPrefilterConfig,
    sample_file: Option<&Path>,
    sample_text: Option<&str>,
) -> Value {
    if !prefilter.enabled && !prefilter.has_active_rules() {
        return json!({
            "matched": true,
            "match_count": 0,
            "detail": "未启用预过滤规则（直接放行）",
            "snippets": [],
        });
    }
    if !prefilter.has_active_rules() {
        return json!({
            "matched": true,
            "match_count": 0,
            "detail": "预过滤未配置具体规则（直接放行）",
            "snippets": [],
        });
    }

    if let (Some(fg), Some(sf)) = (prefilter.filename_glob.as_deref(), sample_file) {
        if !fg.trim().is_empty() {
            let name = sf.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !glob_matches(fg, name) {
                return json!({
                    "matched": false,
                    "match_count": 0,
                    "detail": format!("文件名 '{}' 不匹配规则 '{}'", name, fg),
                    "snippets": [],
                });
            }
        }
    }

    let need_content = !prefilter.keywords.is_empty()
        || prefilter
            .regex
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    if !need_content {
        return json!({
            "matched": true,
            "match_count": 1,
            "detail": format!("文件名匹配 '{}'", prefilter.filename_glob.as_deref().unwrap_or("*")),
            "snippets": [],
        });
    }

    let owned_text: Option<String> = if let Some(t) = sample_text {
        Some(t.to_string())
    } else if let Some(sf) = sample_file.filter(|p| p.is_file()) {
        let cap = prefilter.max_bytes.max(1024) as usize;
        match fs::read(sf) {
            Ok(bytes) => {
                let slice = &bytes[..bytes.len().min(cap)];
                Some(String::from_utf8_lossy(slice).into_owned())
            }
            Err(e) => {
                return json!({
                    "matched": false,
                    "match_count": 0,
                    "detail": format!("读取样本文件失败: {}", e),
                    "snippets": [],
                });
            }
        }
    } else {
        None
    };

    let Some(text) = owned_text else {
        return json!({
            "matched": false,
            "match_count": 0,
            "detail": "缺少可检测的文本内容，预过滤拦截",
            "snippets": [],
        });
    };

    let compiled_re = match prefilter
        .regex
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(pat) => match Regex::new(&format!("(?i){}", pat)) {
            Ok(r) => Some(r),
            Err(e) => {
                return json!({
                    "matched": false,
                    "match_count": 0,
                    "detail": format!("正则表达式语法错误: {}", e),
                    "snippets": [],
                });
            }
        },
        None => None,
    };

    let lower_keywords: Vec<String> = prefilter
        .keywords
        .iter()
        .map(|k| k.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let mut match_count = 0i64;
    let mut snippets = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        let low = line.to_ascii_lowercase();
        let hit = lower_keywords.iter().any(|kw| low.contains(kw))
            || compiled_re.as_ref().map(|re| re.is_match(line)).unwrap_or(false);
        if hit {
            match_count += 1;
            if snippets.len() < 5 {
                let trimmed = line.trim();
                let mut snip: String = trimmed.chars().take(160).collect();
                if trimmed.chars().count() > 160 {
                    snip.push_str("...");
                }
                snippets.push(format!("L{}: {}", idx + 1, snip));
            }
        }
    }

    let threshold = prefilter.min_matches.max(1);
    if match_count >= threshold {
        json!({
            "matched": true,
            "match_count": match_count,
            "detail": format!("命中 {} 处异常信号（阈值 >= {}）", match_count, threshold),
            "snippets": snippets,
        })
    } else {
        json!({
            "matched": false,
            "match_count": match_count,
            "detail": format!("仅命中 {} 处（低于阈值 {}），零成本拦截未唤醒 Agent", match_count, threshold),
            "snippets": snippets,
        })
    }
}

pub fn get_bot_templates() -> Vec<Value> {
    vec![
        json!({
            "template_id": "dir_log_sentinel",
            "name": "目录日志异常哨兵",
            "category": "文件监听",
            "summary": "监听指定目录的新增/变更日志或 CSV，先经零成本关键词与正则预过滤，命中异常后才唤醒工作流并送入人工确认门。",
            "config": {
                "id": "log_anomaly_sentinel",
                "name": "目录日志异常哨兵",
                "description": "监听日志目录中的新文件，仅在命中 ERROR/FAIL/异常关键词时唤醒分析工作流。",
                "enabled": false,
                "trigger": {
                    "kind": "file_watch",
                    "watch_dir": "${ORLO_ROOT}/fixtures",
                    "glob": "*.csv",
                    "debounce_sec": 2.0
                },
                "prefilter": {
                    "enabled": true,
                    "filename_glob": "*.csv",
                    "keywords": ["FAIL", "ERROR", "TIMEOUT"],
                    "regex": "",
                    "min_matches": 1
                },
                "target": {
                    "kind": "workflow",
                    "workflow_id": "pr_code_audit",
                    "params": {}
                },
                "delivery": { "mode": "gate_review", "notify_desktop": true },
                "policy": { "tool_scope": "read_only", "max_steps": 10, "timeout_sec": 300, "cooldown_sec": 60 },
                "notify_on": ["waiting_human", "failed"]
            }
        }),
        json!({
            "template_id": "cron_repo_health",
            "name": "定时仓库健康巡检",
            "category": "定时巡检",
            "summary": "按 Cron 计划定期检查仓库状态、未清理变更或测试健康度，巡检结束后自动在日常工作台新建会话呈现摘要。",
            "config": {
                "id": "daily_repo_health_bot",
                "name": "定时仓库健康巡检",
                "description": "每个工作日 09:00 自动检查仓库健康状态，汇总风险并开启关联对话会话。",
                "enabled": false,
                "trigger": { "kind": "cron", "cron": "0 9 * * 1-5" },
                "prefilter": { "enabled": false, "keywords": [], "min_matches": 1 },
                "target": {
                    "kind": "agent_thread",
                    "provider_id": "dsh-acp",
                    "project_id": "workflow-self",
                    "prompt_template": "请对当前仓库执行一次只读健康巡检（触发方式：{trigger_kind}，时间：{trigger_detail}）。"
                },
                "delivery": { "mode": "open_session", "notify_desktop": true },
                "policy": { "tool_scope": "read_only", "max_steps": 8, "timeout_sec": 240, "cooldown_sec": 300 },
                "notify_on": ["failed", "succeeded"]
            }
        }),
        json!({
            "template_id": "git_change_review",
            "name": "Git 变更自动审阅",
            "category": "代码守护",
            "summary": "监听仓库 HEAD 提交或工作区变更，触发只读代码审阅并自动打开带上下文的日常工作台会话。",
            "config": {
                "id": "git_commit_review_bot",
                "name": "Git 变更自动审阅",
                "description": "检测到新 Git 提交时，自动执行只读代码审阅并在工作台生成审阅会话。",
                "enabled": false,
                "trigger": {
                    "kind": "git_watch",
                    "git_repo_dir": "${ORLO_ROOT}",
                    "git_branch": "main"
                },
                "prefilter": { "enabled": false, "keywords": [], "min_matches": 1 },
                "target": {
                    "kind": "agent_thread",
                    "provider_id": "dsh-acp",
                    "project_id": "workflow-self",
                    "prompt_template": "检测到仓库新变更（{trigger_detail}），请以只读模式审阅最近提交的 Diff。"
                },
                "delivery": { "mode": "open_session", "notify_desktop": true },
                "policy": { "tool_scope": "read_only", "max_steps": 10, "timeout_sec": 300, "cooldown_sec": 60 },
                "notify_on": ["failed"]
            }
        }),
    ]
}

pub fn generate_bot_draft_from_prompt(prompt: &str) -> Value {
    let text = prompt.trim();
    let low = text.to_ascii_lowercase();
    let templates = get_bot_templates();
    let mut base = if ["git", "commit", "提交", "审阅", "review", "diff"]
        .iter()
        .any(|k| low.contains(k) || text.contains(k))
    {
        templates[2]["config"].clone()
    } else if ["每天", "定时", "cron", "早上", "巡检", "每小时", "每周", "schedule"]
        .iter()
        .any(|k| low.contains(k) || text.contains(k))
    {
        let mut t = templates[1]["config"].clone();
        if let Ok(re) = Regex::new(r"(\d{1,2})\s*(?:点|:00|时)") {
            if let Some(cap) = re.captures(text) {
                let hr = cap[1].parse::<u32>().unwrap_or(9).min(23);
                t["trigger"]["cron"] = json!(format!("0 {} * * *", hr));
            }
        }
        t
    } else {
        templates[0]["config"].clone()
    };

    if let Ok(re) = Regex::new(r"(?i)\b(ERROR|WARN|FAIL|FATAL|TIMEOUT|EXCEPTION|CRITICAL|PANIC)\b") {
        let mut kws = Vec::new();
        for m in re.find_iter(text) {
            let up = m.as_str().to_ascii_uppercase();
            if !kws.contains(&up) {
                kws.push(up);
            }
        }
        if !kws.is_empty() {
            base["prefilter"]["enabled"] = json!(true);
            base["prefilter"]["keywords"] = json!(kws);
        }
    }
    if let Ok(re) = Regex::new(r"(\*\.[a-zA-Z0-9]{1,8})") {
        if let Some(cap) = re.captures(text) {
            let g = cap[1].to_string();
            base["trigger"]["glob"] = json!(g.clone());
            if base["prefilter"]["enabled"].as_bool().unwrap_or(false) {
                base["prefilter"]["filename_glob"] = json!(g);
            }
        }
    }
    if low.contains("silent") || text.contains("静默") || text.contains("仅记录") {
        base["delivery"]["mode"] = json!("silent_log");
    } else if low.contains("session") || text.contains("会话") || text.contains("对话") {
        base["delivery"]["mode"] = json!("open_session");
    } else if low.contains("gate") || text.contains("审批") || text.contains("人工") || text.contains("确认") {
        base["delivery"]["mode"] = json!("gate_review");
    }

    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..6];
    base["id"] = json!(format!("bot_{}", suffix));
    if !text.is_empty() {
        let short: String = text.chars().take(28).collect();
        let name = if text.chars().count() > 28 {
            format!("{}...", short)
        } else {
            short
        };
        base["name"] = json!(name);
        base["description"] = json!(text);
    }
    base
}

fn today_utc_date() -> String {
    utc_now_iso().chars().take(10).collect()
}

fn parse_iso_to_unix_rough(iso: &str) -> Option<i64> {
    // Parse YYYY-MM-DDTHH:MM:SS... UTC ISO string without external chrono crate
    let s = iso.trim();
    if s.len() < 19 {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: i64 = s[5..7].parse().ok()?;
    let d: i64 = s[8..10].parse().ok()?;
    let hh: i64 = s[11..13].parse().ok()?;
    let mm: i64 = s[14..16].parse().ok()?;
    let ss: i64 = s[17..19].parse().ok()?;
    // Howard Hinnant days_from_civil
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3_600 + mm * 60 + ss)
}

pub struct BotManager {
    data_dir: PathBuf,
    engine: Arc<RunEngine>,
    supervisor: Arc<SupervisorManager>,
    notifier: Arc<NotifierManager>,
    global_events_tx: broadcast::Sender<Value>,
    running_bots: Mutex<HashSet<String>>,
}

impl BotManager {
    pub fn new(
        data_dir: PathBuf,
        engine: Arc<RunEngine>,
        supervisor: Arc<SupervisorManager>,
        notifier: Arc<NotifierManager>,
        global_events_tx: broadcast::Sender<Value>,
    ) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            engine,
            supervisor,
            notifier,
            global_events_tx,
            running_bots: Mutex::new(HashSet::new()),
        })
    }

    fn publish(&self, event_type: &str, data: Value) {
        let _ = self.global_events_tx.send(json!({
            "type": event_type,
            "ts": utc_now_iso(),
            "data": data,
        }));
    }

    pub fn discover_bots(&self) -> Vec<BotConfig> {
        let wf_dir = self.data_dir.join("workflows");
        let Ok(rd) = fs::read_dir(&wf_dir) else {
            return Vec::new();
        };
        let mut paths: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        paths.sort();
        let mut out = Vec::new();
        for p in paths {
            let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !fname.ends_with(".bot.json") || !p.is_file() {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(cfg) = serde_json::from_str::<BotConfig>(&raw) {
                    out.push(cfg);
                }
            }
        }
        out
    }

    pub fn get_bot(&self, bot_id: &str) -> Result<BotConfig, String> {
        self.discover_bots()
            .into_iter()
            .find(|b| b.id == bot_id)
            .ok_or_else(|| format!("NOT_FOUND: Bot not found: {}", bot_id))
    }

    fn in_cooldown(&self, bot: &BotConfig) -> bool {
        if bot.policy.cooldown_sec <= 0 {
            return false;
        }
        let Ok(st) = store::get_bot_state(&self.data_dir, &bot.id) else {
            return false;
        };
        let Some(last_ts) = st.last_triggered_at.as_deref() else {
            return false;
        };
        let Some(last_unix) = parse_iso_to_unix_rough(last_ts) else {
            return false;
        };
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        (now_unix - last_unix) < bot.policy.cooldown_sec
    }

    fn is_enabled(&self, bot: &BotConfig) -> bool {
        store::get_bot_state(&self.data_dir, &bot.id)
            .ok()
            .and_then(|st| st.enabled_override)
            .unwrap_or(bot.enabled)
    }

    fn compute_runtime_status(&self, bot: &BotConfig, st: &store::BotStateRecord, eff: bool) -> String {
        if self
            .running_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&bot.id)
        {
            return "running".to_string();
        }
        if !eff {
            return "paused".to_string();
        }
        if st.last_error.is_some() {
            return "error".to_string();
        }
        if self.in_cooldown(bot) {
            return "cooldown".to_string();
        }
        "watching".to_string()
    }

    pub fn get_bot_detail(&self, bot_id: &str) -> Result<Value, String> {
        let b = self.get_bot(bot_id)?;
        let st = store::get_bot_state(&self.data_dir, &b.id)?;
        let eff = st.enabled_override.unwrap_or(b.enabled);
        let rt_status = self.compute_runtime_status(&b, &st, eff);
        let today = today_utc_date();
        let today_hits = if st.today_date.as_deref() == Some(today.as_str()) {
            st.today_hits
        } else {
            0
        };
        let recent = store::list_bot_runs(&self.data_dir, Some(&b.id), None, 8).unwrap_or_default();
        let mut obj = serde_json::to_value(&b).unwrap_or_else(|_| json!({}));
        if let Some(m) = obj.as_object_mut() {
            m.insert("effective_enabled".to_string(), json!(eff));
            m.insert("runtime_status".to_string(), json!(rt_status));
            m.insert("last_triggered_at".to_string(), json!(st.last_triggered_at));
            m.insert("last_heartbeat_at".to_string(), json!(st.last_heartbeat_at));
            m.insert("today_hits".to_string(), json!(today_hits));
            m.insert("last_error".to_string(), json!(st.last_error));
            m.insert("recent_runs".to_string(), json!(recent));
        }
        Ok(obj)
    }

    pub fn list_bots(&self) -> Vec<Value> {
        self.discover_bots()
            .into_iter()
            .filter_map(|b| self.get_bot_detail(&b.id).ok())
            .collect()
    }

    pub fn save_bot_config(&self, cfg: BotConfig) -> Result<Value, String> {
        if !bot_id_re().is_match(&cfg.id) {
            return Err(format!(
                "Invalid bot id '{}': must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{{1,63}}$",
                cfg.id
            ));
        }
        let wf_dir = self.data_dir.join("workflows");
        fs::create_dir_all(&wf_dir).map_err(|e| format!("create workflows dir failed: {}", e))?;
        let target = wf_dir.join(format!("{}.bot.json", cfg.id));
        let text = serde_json::to_string_pretty(&cfg).unwrap_or_default() + "\n";
        fs::write(&target, text).map_err(|e| format!("write bot config failed: {}", e))?;
        let _ = store::save_bot_state(
            &self.data_dir,
            &cfg.id,
            Some(cfg.enabled),
            None,
            None,
            None,
            Some(if cfg.enabled { "watching" } else { "paused" }),
            None,
            None,
            None,
            None,
            false,
        );
        self.publish("bot_updated", json!({ "bot_id": cfg.id, "enabled": cfg.enabled }));
        self.get_bot_detail(&cfg.id)
    }

    pub fn delete_bot_config(&self, bot_id: &str) -> Result<Value, String> {
        if !bot_id_re().is_match(bot_id) {
            return Err(format!("Invalid bot id: {}", bot_id));
        }
        let wf_dir = self.data_dir.join("workflows");
        let direct = wf_dir.join(format!("{}.bot.json", bot_id));
        let mut removed = false;
        if direct.is_file() {
            fs::remove_file(&direct).map_err(|e| format!("delete bot file failed: {}", e))?;
            removed = true;
        } else if let Ok(rd) = fs::read_dir(&wf_dir) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.file_name().and_then(|s| s.to_str()).map(|s| s.ends_with(".bot.json")).unwrap_or(false) {
                    if let Ok(raw) = fs::read_to_string(&p) {
                        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                            if v.get("id").and_then(|x| x.as_str()) == Some(bot_id) {
                                let _ = fs::remove_file(&p);
                                removed = true;
                                break;
                            }
                        }
                    }
                }
            }
        }
        if !removed {
            return Err(format!("NOT_FOUND: Bot not found: {}", bot_id));
        }
        self.publish("bot_deleted", json!({ "bot_id": bot_id }));
        Ok(json!({ "deleted": true, "bot_id": bot_id }))
    }

    pub fn set_enabled(&self, bot_id: &str, enabled: bool) -> Result<Value, String> {
        let b = self.get_bot(bot_id)?;
        let rt = if enabled { "watching" } else { "paused" };
        store::save_bot_state(
            &self.data_dir,
            &b.id,
            Some(enabled),
            None,
            None,
            None,
            Some(rt),
            None,
            None,
            None,
            None,
            enabled,
        )?;
        self.publish("bot_updated", json!({ "bot_id": b.id, "enabled": enabled }));
        Ok(json!({ "bot_id": b.id, "effective_enabled": enabled, "runtime_status": rt }))
    }

    /// FAIL-CLOSED webhook secret check: missing configured secret or missing header always returns false.
    pub fn verify_webhook_secret(&self, bot: &BotConfig, provided: Option<&str>) -> bool {
        let Some(expected) = bot.trigger.webhook_secret.as_deref().filter(|s| !s.is_empty()) else {
            return false;
        };
        let Some(got) = provided.filter(|s| !s.is_empty()) else {
            return false;
        };
        ct_eq(expected, got)
    }

    pub fn list_feed(&self, bot_id: Option<&str>, status: Option<&str>, limit: usize) -> Vec<Value> {
        let bots_map: HashMap<String, BotConfig> = self
            .discover_bots()
            .into_iter()
            .map(|b| (b.id.clone(), b))
            .collect();
        let runs = store::list_bot_runs(&self.data_dir, bot_id, status, limit).unwrap_or_default();
        runs.into_iter()
            .map(|r| {
                let mut val = serde_json::to_value(&r).unwrap_or_else(|_| json!({}));
                if let Some(m) = val.as_object_mut() {
                    let bot = bots_map.get(&r.bot_id);
                    m.insert(
                        "bot_name".to_string(),
                        json!(bot.map(|b| b.name.as_str()).unwrap_or(&r.bot_id)),
                    );
                    m.insert(
                        "workflow_id".to_string(),
                        json!(bot.and_then(|b| b.target.workflow_id.as_deref())),
                    );
                }
                val
            })
            .collect()
    }

    pub async fn dry_run_bot(
        &self,
        bot_id: &str,
        sample_file: Option<&str>,
        sample_text: Option<&str>,
        execute_target: bool,
    ) -> Result<Value, String> {
        let bot = self.get_bot(bot_id)?;
        let t0 = Instant::now();
        let resolved_file: Option<PathBuf> = if let Some(sf) = sample_file.filter(|s| !s.trim().is_empty()) {
            let p = expand_dir(sf, &self.data_dir);
            if p.is_file() { Some(p) } else { None }
        } else if sample_text.is_none() {
            let fallback = self.data_dir.join("fixtures").join("ft_lot_f407_51core_sample.csv");
            if fallback.is_file() { Some(fallback) } else { None }
        } else {
            None
        };

        let pf_res = evaluate_prefilter(&bot.prefilter, resolved_file.as_deref(), sample_text);
        let trigger_detail = resolved_file
            .as_ref()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| "inline_sample".to_string());
        let matched = pf_res["matched"].as_bool().unwrap_or(false);
        let detail = pf_res["detail"].as_str().unwrap_or("").to_string();

        if !matched {
            let rec = BotRunRecord {
                bot_run_id: format!("brun_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                bot_id: bot.id.clone(),
                trigger_kind: "manual".to_string(),
                trigger_detail: format!("[DryRun] {}", trigger_detail),
                status: "FILTERED".to_string(),
                target_kind: bot.target.kind.clone(),
                summary: format!("[演练] 预过滤拦截：{}", detail),
                prefilter_matched: false,
                prefilter_detail: detail.clone(),
                duration_ms: Some(t0.elapsed().as_millis() as i64),
                delivery_mode: bot.delivery.mode.clone(),
                is_dry_run: true,
                created_at: utc_now_iso(),
                finished_at: Some(utc_now_iso()),
                ..Default::default()
            };
            let _ = store::save_bot_run(&self.data_dir, &rec);
            self.publish("bot_run_updated", serde_json::to_value(&rec).unwrap_or_default());
            return Ok(json!({
                "bot_run": rec,
                "sample_file": trigger_detail,
                "prefilter": pf_res,
                "executed_target": false,
                "stages": [
                    { "stage": "trigger", "status": "ok", "detail": format!("演练样本：{}", trigger_detail) },
                    { "stage": "prefilter", "status": "blocked", "detail": detail },
                    { "stage": "runner", "status": "skipped", "detail": "预过滤未命中，未唤醒执行器（零 Token 消耗）" },
                    { "stage": "delivery", "status": "skipped", "detail": format!("交付策略：{}", bot.delivery.mode) }
                ]
            }));
        }

        if execute_target {
            let mut extra = serde_json::Map::new();
            if let Some(ref rf) = resolved_file {
                extra.insert("matched_file".to_string(), json!(rf.to_string_lossy().replace('\\', "/")));
            }
            let rec = self
                .trigger_bot(
                    &bot.id,
                    "manual",
                    &format!("[DryRun] {}", trigger_detail),
                    Some(Value::Object(extra)),
                    true,
                    true,
                    true,
                    Some(&detail),
                )
                .await?;
            return Ok(json!({
                "bot_run": rec,
                "sample_file": trigger_detail,
                "prefilter": pf_res,
                "executed_target": true,
                "stages": [
                    { "stage": "trigger", "status": "ok", "detail": format!("演练样本：{}", trigger_detail) },
                    { "stage": "prefilter", "status": "ok", "detail": detail },
                    { "stage": "runner", "status": if rec.status != "FAILED" { "ok" } else { "error" }, "detail": rec.summary },
                    { "stage": "delivery", "status": "ok", "detail": format!("交付策略：{}", bot.delivery.mode) }
                ]
            }));
        }

        let runner_desc = if bot.target.kind == "workflow" {
            format!("将启动工作流 '{}'", bot.target.workflow_id.as_deref().unwrap_or(""))
        } else {
            format!("将启动只读 Agent 会话 ({})", bot.target.provider_id.as_deref().unwrap_or("default"))
        };
        let rec = BotRunRecord {
            bot_run_id: format!("brun_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
            bot_id: bot.id.clone(),
            trigger_kind: "manual".to_string(),
            trigger_detail: format!("[DryRun] {}", trigger_detail),
            status: "SUCCEEDED".to_string(),
            target_kind: bot.target.kind.clone(),
            summary: format!("[演练通过] {} → {}", detail, runner_desc),
            prefilter_matched: true,
            prefilter_detail: detail.clone(),
            duration_ms: Some(t0.elapsed().as_millis() as i64),
            delivery_mode: bot.delivery.mode.clone(),
            is_dry_run: true,
            created_at: utc_now_iso(),
            finished_at: Some(utc_now_iso()),
            ..Default::default()
        };
        let _ = store::save_bot_run(&self.data_dir, &rec);
        self.publish("bot_run_updated", serde_json::to_value(&rec).unwrap_or_default());
        Ok(json!({
            "bot_run": rec,
            "sample_file": trigger_detail,
            "prefilter": pf_res,
            "executed_target": false,
            "stages": [
                { "stage": "trigger", "status": "ok", "detail": format!("演练样本：{}", trigger_detail) },
                { "stage": "prefilter", "status": "ok", "detail": detail },
                { "stage": "runner", "status": "simulated", "detail": runner_desc },
                { "stage": "delivery", "status": "simulated", "detail": format!("交付策略：{}", bot.delivery.mode) }
            ]
        }))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn trigger_bot(
        &self,
        bot_id: &str,
        trigger_kind: &str,
        trigger_detail: &str,
        extra_params: Option<Value>,
        bypass_cooldown: bool,
        bypass_prefilter: bool,
        is_dry_run: bool,
        prefilter_detail_override: Option<&str>,
    ) -> Result<BotRunRecord, String> {
        let bot = self.get_bot(bot_id)?;
        let t0 = Instant::now();

        if !bypass_cooldown && self.in_cooldown(&bot) {
            let rec = BotRunRecord {
                bot_run_id: format!("brun_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                bot_id: bot.id.clone(),
                trigger_kind: trigger_kind.to_string(),
                trigger_detail: trigger_detail.to_string(),
                status: "SKIPPED".to_string(),
                target_kind: bot.target.kind.clone(),
                summary: format!("Skipped due to cooldown ({}s)", bot.policy.cooldown_sec),
                prefilter_matched: false,
                prefilter_detail: format!("冷却窗口拦截（{}s）", bot.policy.cooldown_sec),
                duration_ms: Some(t0.elapsed().as_millis() as i64),
                delivery_mode: bot.delivery.mode.clone(),
                is_dry_run,
                created_at: utc_now_iso(),
                finished_at: Some(utc_now_iso()),
                ..Default::default()
            };
            let _ = store::save_bot_run(&self.data_dir, &rec);
            self.publish("bot_run_updated", serde_json::to_value(&rec).unwrap_or_default());
            return Ok(rec);
        }

        let mut pf_detail = prefilter_detail_override.unwrap_or("").to_string();
        if !bypass_prefilter && (bot.prefilter.enabled || bot.prefilter.has_active_rules()) {
            let matched_file_raw = extra_params
                .as_ref()
                .and_then(|v| v.get("matched_file"))
                .and_then(|v| v.as_str())
                .map(PathBuf::from);
            let sample_txt = extra_params
                .as_ref()
                .and_then(|v| v.get("sample_text"))
                .and_then(|v| v.as_str());
            if matched_file_raw.is_some() || sample_txt.is_some() {
                let pf_res = evaluate_prefilter(&bot.prefilter, matched_file_raw.as_deref(), sample_txt);
                pf_detail = pf_res["detail"].as_str().unwrap_or("").to_string();
                if !pf_res["matched"].as_bool().unwrap_or(false) {
                    let rec = BotRunRecord {
                        bot_run_id: format!("brun_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                        bot_id: bot.id.clone(),
                        trigger_kind: trigger_kind.to_string(),
                        trigger_detail: trigger_detail.to_string(),
                        status: "FILTERED".to_string(),
                        target_kind: bot.target.kind.clone(),
                        summary: format!("预过滤拦截：{}", pf_detail),
                        prefilter_matched: false,
                        prefilter_detail: pf_detail,
                        duration_ms: Some(t0.elapsed().as_millis() as i64),
                        delivery_mode: bot.delivery.mode.clone(),
                        is_dry_run,
                        created_at: utc_now_iso(),
                        finished_at: Some(utc_now_iso()),
                        ..Default::default()
                    };
                    let _ = store::save_bot_run(&self.data_dir, &rec);
                    self.publish("bot_run_updated", serde_json::to_value(&rec).unwrap_or_default());
                    return Ok(rec);
                }
            }
        }

        let now_iso = utc_now_iso();
        if !is_dry_run {
            let today = today_utc_date();
            let cur_st = store::get_bot_state(&self.data_dir, &bot.id).ok();
            let hits = match cur_st {
                Some(s) if s.today_date.as_deref() == Some(today.as_str()) => s.today_hits + 1,
                _ => 1,
            };
            let _ = store::save_bot_state(
                &self.data_dir,
                &bot.id,
                None,
                Some(&now_iso),
                None,
                None,
                Some("running"),
                None,
                Some(hits),
                Some(&today),
                None,
                true,
            );
        }
        self.running_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(bot.id.clone());

        let mut rec = BotRunRecord {
            bot_run_id: format!("brun_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
            bot_id: bot.id.clone(),
            trigger_kind: trigger_kind.to_string(),
            trigger_detail: trigger_detail.to_string(),
            status: "RUNNING".to_string(),
            target_kind: bot.target.kind.clone(),
            summary: format!("Triggered by {}", trigger_kind),
            prefilter_matched: true,
            prefilter_detail: if pf_detail.is_empty() { "通过预过滤".to_string() } else { pf_detail },
            delivery_mode: bot.delivery.mode.clone(),
            is_dry_run,
            created_at: now_iso,
            ..Default::default()
        };
        let _ = store::save_bot_run(&self.data_dir, &rec);
        self.publish("bot_run_updated", serde_json::to_value(&rec).unwrap_or_default());

        let exec_res: Result<(), String> = async {
            match bot.target.kind.as_str() {
                "workflow" => {
                    let wf_id = bot
                        .target
                        .workflow_id
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| format!("Bot '{}' missing target.workflow_id", bot.id))?;
                    let mut merged = bot.target.params.clone();
                    if let Some(Value::Object(em)) = extra_params {
                        for (k, v) in em {
                            merged.insert(k, v);
                        }
                    }
                    let run = self
                        .engine
                        .start_and_execute(
                            wf_id,
                            Some(Value::Object(merged)),
                            &format!("bot:{}", bot.id),
                        )
                        .await
                        .map_err(|e| e.message)?;
                    rec.target_ref_id = Some(run.run_id.clone());
                    rec.run_id = Some(run.run_id.clone());
                    rec.summary = if run.summary.is_empty() {
                        format!("Workflow {} -> {}", wf_id, run.status)
                    } else {
                        run.summary.clone()
                    };
                    if run.status == "WAITING_HUMAN" {
                        rec.status = "WAITING_HUMAN".to_string();
                        rec.gate_id = Some(run.run_id.clone());
                    } else if run.status == "SUCCEEDED" {
                        rec.status = "SUCCEEDED".to_string();
                    } else {
                        rec.status = "FAILED".to_string();
                        rec.error = Some(run.summary);
                    }
                    Ok(())
                }
                "agent_thread" => {
                    let perm = if bot.policy.tool_scope == "read_only" {
                        "auto_wf_read"
                    } else {
                        "ask_all"
                    };
                    let tpl = if bot.target.prompt_template.is_empty() {
                        "Bot {bot_id} 触发（{trigger_kind}: {trigger_detail}），请分析并给出结论。"
                    } else {
                        bot.target.prompt_template.as_str()
                    };
                    let prompt = tpl
                        .replace("{bot_id}", &bot.id)
                        .replace("{trigger_kind}", trigger_kind)
                        .replace("{trigger_detail}", trigger_detail);
                    let bot_wt = if bot.target.use_worktree {
                        if let Some(ref pid) = bot.target.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                            crate::git::create_worktree(&self.data_dir, pid, &format!("bot-{}", bot.id), None)
                                .await
                                .ok()
                                .and_then(|v| v.get("path").and_then(|p| p.as_str()).map(String::from))
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    let created = self
                        .supervisor
                        .create_thread_session(crate::supervisor::CreateThreadOpts {
                            session_id: None,
                            provider_id: bot.target.provider_id.clone(),
                            title: Some(format!("[Bot] {}", bot.name)),
                            project_id: bot.target.project_id.clone(),
                            cwd: bot_wt.clone(),
                            worktree_path: bot_wt,
                            permission_policy: Some(perm.to_string()),
                            supervision_mode: Some(
                                if bot.policy.tool_scope == "read_only" {
                                    "triage"
                                } else {
                                    "dev"
                                }
                                .to_string(),
                            ),
                            scope_kind: Some("bot".to_string()),
                            initial_prompt: Some(prompt),
                            inject_memory: Some(true),
                            extra_preamble: None,
                            disabled_mcp_servers: None,
                            attachments: Vec::new(),
                            auto_title: Some(false),
                            tool_packs: Vec::new(),
                            allowed_tools: Vec::new(),
                            config_overrides: HashMap::new(),
                        })
                        .await
                        .map_err(|e| e.message)?;
                    let sid = created["session"]["session_id"]
                        .as_str()
                        .unwrap_or("")
                        .to_string();
                    rec.target_ref_id = Some(sid.clone());
                    rec.session_id = Some(sid.clone());
                    rec.status = "SUCCEEDED".to_string();
                    rec.summary = format!("Launched bot thread session {}", sid);
                    Ok(())
                }
                other => Err(format!("Unsupported bot target kind: {}", other)),
            }
        }
        .await;

        if let Err(err) = exec_res {
            rec.status = "FAILED".to_string();
            rec.error = Some(err.clone());
            rec.summary = format!("Bot execution failed: {}", err);
            if !is_dry_run {
                let _ = store::save_bot_state(
                    &self.data_dir,
                    &bot.id,
                    None,
                    None,
                    None,
                    None,
                    Some("error"),
                    None,
                    None,
                    None,
                    Some(&err),
                    false,
                );
            }
        } else if bot.delivery.mode == "open_session"
            && rec.session_id.is_none()
            && matches!(rec.status.as_str(), "SUCCEEDED" | "WAITING_HUMAN")
        {
            let seed = if bot.delivery.session_prompt_template.is_empty() {
                format!(
                    "哨兵 Bot「{}」已触发（{}: {}），运行结果：{}。请基于上述上下文继续排查或总结。",
                    bot.name, trigger_kind, trigger_detail, rec.summary
                )
            } else {
                bot.delivery.session_prompt_template.clone()
            };
            let delivery_pid = bot
                .delivery
                .session_project_id
                .clone()
                .or_else(|| bot.target.project_id.clone());
            let delivery_wt = if bot.target.use_worktree {
                if let Some(ref pid) = delivery_pid.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    crate::git::create_worktree(&self.data_dir, pid, &format!("bot-{}", bot.id), None)
                        .await
                        .ok()
                        .and_then(|v| v.get("path").and_then(|p| p.as_str()).map(String::from))
                } else {
                    None
                }
            } else {
                None
            };
            if let Ok(created) = self
                .supervisor
                .create_thread_session(crate::supervisor::CreateThreadOpts {
                    session_id: None,
                    provider_id: bot
                        .delivery
                        .session_provider_id
                        .clone()
                        .or_else(|| bot.target.provider_id.clone()),
                    title: Some(format!("[哨兵] {}", bot.name)),
                    project_id: delivery_pid,
                    cwd: delivery_wt.clone(),
                    worktree_path: delivery_wt,
                    permission_policy: Some(
                        if bot.policy.tool_scope == "read_only" {
                            "auto_wf_read"
                        } else {
                            "ask_all"
                        }
                        .to_string(),
                    ),
                    supervision_mode: Some("triage".to_string()),
                    scope_kind: Some("bot".to_string()),
                    initial_prompt: Some(seed),
                    inject_memory: Some(true),
                    extra_preamble: None,
                    disabled_mcp_servers: None,
                    attachments: Vec::new(),
                    auto_title: Some(false),
                    tool_packs: Vec::new(),
                    allowed_tools: Vec::new(),
                    config_overrides: HashMap::new(),
                })
                .await
            {
                if let Some(sid) = created["session"]["session_id"].as_str() {
                    rec.session_id = Some(sid.to_string());
                }
            }
        }

        self.running_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&bot.id);
        rec.duration_ms = Some(t0.elapsed().as_millis() as i64);
        rec.finished_at = Some(utc_now_iso());
        let _ = store::save_bot_run(&self.data_dir, &rec);
        self.publish("bot_run_updated", serde_json::to_value(&rec).unwrap_or_default());

        if !is_dry_run && rec.status != "FAILED" {
            let eff = self.is_enabled(&bot);
            let next_rt = if eff && bot.policy.cooldown_sec > 0 {
                "cooldown"
            } else if eff {
                "watching"
            } else {
                "paused"
            };
            let _ = store::save_bot_state(
                &self.data_dir,
                &bot.id,
                None,
                None,
                None,
                None,
                Some(next_rt),
                None,
                None,
                None,
                None,
                false,
            );
        }

        let ev_key = rec.status.to_ascii_lowercase();
        let should_notify = bot.delivery.notify_desktop
            && ((bot.delivery.mode != "silent_log" && bot.notify_on.iter().any(|x| x == &ev_key))
                || rec.status == "FAILED");
        if should_notify {
            let meta = json!({
                "bot_id": bot.id,
                "bot_run_id": rec.bot_run_id,
                "target_ref_id": rec.target_ref_id,
                "session_id": rec.session_id,
                "run_id": rec.run_id,
            });
            let _ = self
                .notifier
                .notify(
                    &format!("bot_{}", ev_key),
                    &format!("[Bot: {}] {}", bot.name, rec.status),
                    &rec.summary,
                    Some("http://127.0.0.1:8765/#inbox"),
                    Some(&meta),
                )
                .await;
        }
        Ok(rec)
    }

    async fn git_head_sig(&self, repo_dir: &Path, branch: Option<&str>) -> Option<String> {
        if !repo_dir.is_dir() {
            return None;
        }
        let mut cmd = Command::new("git");
        cmd.arg("rev-parse")
            .arg(branch.unwrap_or("HEAD"))
            .current_dir(repo_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = tokio::time::timeout(Duration::from_secs(5), cmd.output())
            .await
            .ok()?
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    }

    pub async fn poll_once(&self) -> Vec<BotRunRecord> {
        let bots = self.discover_bots();
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        let hb_iso = utc_now_iso();
        let local_offset = local_utc_offset_secs();
        let (ly, lmon, ldom, lhour, lmin, _ls, _ldow) =
            utc_ymdhms_weekday_from_unix_secs(now_unix + local_offset);
        let local_minute_key = format!("{:04}-{:02}-{:02}T{:02}:{:02}", ly, lmon, ldom, lhour, lmin);
        let mut triggered = Vec::new();

        for bot in bots {
            if !self.is_enabled(&bot) {
                continue;
            }
            let rt = if self.in_cooldown(&bot) { "cooldown" } else { "watching" };
            let _ = store::save_bot_state(
                &self.data_dir,
                &bot.id,
                None,
                None,
                None,
                None,
                Some(rt),
                Some(&hb_iso),
                None,
                None,
                None,
                false,
            );

            match bot.trigger.kind.as_str() {
                "cron" => {
                    if let Some(expr) = bot.trigger.cron.as_deref() {
                        if let Ok(st) = store::get_bot_state(&self.data_dir, &bot.id) {
                            if st.last_cron_minute.as_deref() != Some(local_minute_key.as_str())
                                && cron_matches_with_offset(expr, now_unix, local_offset)
                            {
                                let _ = store::save_bot_state(
                                    &self.data_dir,
                                    &bot.id,
                                    None,
                                    None,
                                    Some(&local_minute_key),
                                    None,
                                    None,
                                    None,
                                    None,
                                    None,
                                    None,
                                    false,
                                );
                                if let Ok(rec) = self
                                    .trigger_bot(
                                        &bot.id,
                                        "cron",
                                        &format!("{} @ {}", expr, local_minute_key),
                                        None,
                                        false,
                                        false,
                                        false,
                                        None,
                                    )
                                    .await
                                {
                                    triggered.push(rec);
                                }
                            }
                        }
                    }
                }
                "file_watch" => {
                    if let Some(wdir_raw) = bot.trigger.watch_dir.as_deref() {
                        let wdir = expand_dir(wdir_raw, &self.data_dir);
                        if !wdir.is_dir() {
                            continue;
                        }
                        let st = store::get_bot_state(&self.data_dir, &bot.id).ok();
                        let prev_snap: HashMap<String, String> = st
                            .as_ref()
                            .and_then(|s| s.watch_snapshot.as_object())
                            .map(|m| {
                                m.iter()
                                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                                    .collect()
                            })
                            .unwrap_or_default();
                        let mut cur_snap = serde_json::Map::new();
                        let mut changed_files = Vec::new();
                        let now_sys = SystemTime::now();
                        let mut stack = vec![wdir.clone()];
                        while let Some(dir) = stack.pop() {
                            if let Ok(rd) = fs::read_dir(&dir) {
                                for entry in rd.flatten() {
                                    let p = entry.path();
                                    if p.is_dir() {
                                        stack.push(p);
                                        continue;
                                    }
                                    if !p.is_file() {
                                        continue;
                                    }
                                    let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                                    let rel = p
                                        .strip_prefix(&wdir)
                                        .unwrap_or(&p)
                                        .to_string_lossy()
                                        .replace('\\', "/");
                                    if !glob_matches(&bot.trigger.glob, fname)
                                        && !glob_matches(&bot.trigger.glob, &rel)
                                    {
                                        continue;
                                    }
                                    if let Ok(meta) = p.metadata() {
                                        let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                                        let mtime_ns = mtime
                                            .duration_since(UNIX_EPOCH)
                                            .unwrap_or_default()
                                            .as_nanos();
                                        let sig = format!("{}:{}", mtime_ns, meta.len());
                                        cur_snap.insert(rel.clone(), json!(sig));
                                        let age_sec = now_sys
                                            .duration_since(mtime)
                                            .unwrap_or_default()
                                            .as_secs_f64();
                                        if prev_snap.get(&rel) != Some(&sig)
                                            && age_sec >= bot.trigger.debounce_sec.max(0.0)
                                        {
                                            changed_files.push(p.to_string_lossy().replace('\\', "/"));
                                        }
                                    }
                                }
                            }
                        }
                        if prev_snap.is_empty() && !cur_snap.is_empty() {
                            let _ = store::save_bot_state(
                                &self.data_dir,
                                &bot.id,
                                None,
                                None,
                                None,
                                Some(&Value::Object(cur_snap)),
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            );
                        } else if !changed_files.is_empty() {
                            let _ = store::save_bot_state(
                                &self.data_dir,
                                &bot.id,
                                None,
                                None,
                                None,
                                Some(&Value::Object(cur_snap)),
                                None,
                                None,
                                None,
                                None,
                                None,
                                false,
                            );
                            let first = changed_files[0].clone();
                            if let Ok(rec) = self
                                .trigger_bot(
                                    &bot.id,
                                    "file_watch",
                                    &first,
                                    Some(json!({ "matched_file": first, "changed_files": changed_files })),
                                    false,
                                    false,
                                    false,
                                    None,
                                )
                                .await
                            {
                                triggered.push(rec);
                            }
                        }
                    }
                }
                "git_watch" => {
                    let repo_raw = bot
                        .trigger
                        .git_repo_dir
                        .as_deref()
                        .unwrap_or("${ORLO_ROOT}");
                    let repo_dir = expand_dir(repo_raw, &self.data_dir);
                    let Some(sig) = self
                        .git_head_sig(&repo_dir, bot.trigger.git_branch.as_deref())
                        .await
                    else {
                        continue;
                    };
                    let mut snap = store::get_bot_state(&self.data_dir, &bot.id)
                        .ok()
                        .and_then(|s| s.watch_snapshot.as_object().cloned())
                        .unwrap_or_default();
                    let prev_head = snap.get("git_head").and_then(|v| v.as_str()).map(String::from);
                    if prev_head.is_none() {
                        snap.insert("git_head".to_string(), json!(sig));
                        let _ = store::save_bot_state(
                            &self.data_dir,
                            &bot.id,
                            None,
                            None,
                            None,
                            Some(&Value::Object(snap)),
                            None,
                            None,
                            None,
                            None,
                            None,
                            false,
                        );
                    } else if prev_head.as_deref() != Some(sig.as_str()) {
                        let old = prev_head.unwrap_or_default();
                        snap.insert("git_head".to_string(), json!(sig));
                        let _ = store::save_bot_state(
                            &self.data_dir,
                            &bot.id,
                            None,
                            None,
                            None,
                            Some(&Value::Object(snap)),
                            None,
                            None,
                            None,
                            None,
                            None,
                            false,
                        );
                        let detail = format!(
                            "{} -> {}",
                            old.chars().take(8).collect::<String>(),
                            sig.chars().take(8).collect::<String>()
                        );
                        if let Ok(rec) = self
                            .trigger_bot(
                                &bot.id,
                                "git_watch",
                                &detail,
                                Some(json!({ "prev_head": old, "new_head": sig })),
                                false,
                                false,
                                false,
                                None,
                            )
                            .await
                        {
                            triggered.push(rec);
                        }
                    }
                }
                _ => {}
            }
        }
        triggered
    }

    pub async fn run_loop(
        self: Arc<Self>,
        mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
        interval_sec: u64,
    ) {
        let step = Duration::from_secs(interval_sec.max(1));
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            let _ = self.poll_once().await;
            tokio::select! {
                _ = tokio::time::sleep(step) => {}
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_prefilter_and_webhook_fail_closed_work() {
        // 2026-12-20T09:00:00Z is Sunday (0)
        let unix_sun_9am = parse_iso_to_unix_rough("2026-12-20T09:00:00Z").unwrap();
        assert!(cron_matches("0 9 * * 0", unix_sun_9am));
        assert!(cron_matches("0 9 * * 7", unix_sun_9am));
        assert!(!cron_matches("0 9 * * 1-5", unix_sun_9am));
        assert!(cron_matches("*/15 * * * *", unix_sun_9am));

        let pf = BotPrefilterConfig {
            enabled: true,
            filename_glob: Some("*.csv".to_string()),
            keywords: vec!["FAIL".to_string()],
            min_matches: 1,
            ..Default::default()
        };
        let miss = evaluate_prefilter(&pf, Some(Path::new("lot1.csv")), Some("id,status\n1,PASS\n"));
        assert_eq!(miss["matched"].as_bool(), Some(false));
        let hit = evaluate_prefilter(&pf, Some(Path::new("lot1.csv")), Some("id,status\n1,FAIL\n"));
        assert_eq!(hit["matched"].as_bool(), Some(true));
        let wrong_ext = evaluate_prefilter(&pf, Some(Path::new("lot1.txt")), Some("1,FAIL\n"));
        assert_eq!(wrong_ext["matched"].as_bool(), Some(false));

        let cfg: BotConfig = serde_json::from_value(json!({
            "id": "wh_bot",
            "name": "Webhook",
            "trigger": { "kind": "webhook" },
            "runner": { "kind": "workflow", "workflow_id": "sample_audit_flow" }
        }))
        .unwrap();
        assert_eq!(cfg.target.workflow_id.as_deref(), Some("sample_audit_flow"));
        // Fail-closed check using ct_eq directly
        assert!(cfg.trigger.webhook_secret.is_none());
        assert!(!ct_eq("abc", "abd"));
        assert!(ct_eq("s3cr3t", "s3cr3t"));
    }

    #[test]
    fn cron_local_timezone_offset_works() {
        let offset = local_utc_offset_secs();
        assert!((-12 * 3600..=14 * 3600).contains(&offset));
        // 1_700_006_400 == 2023-11-15T00:00:00Z == 2023-11-15T08:00:00+08:00
        assert!(cron_matches_with_offset("0 8 * * *", 1_700_006_400, 8 * 3600));
        assert!(!cron_matches_with_offset("0 8 * * *", 1_700_006_400, 0));
    }
}
