//! Unified background task tracker for managed shell/build/daemon commands and
//! ACP-reported background tool calls (builds, long-running servers, async jobs).
//!
//! Guarantees:
//! - Generic pure-Rust implementation (zero business/hardware-specific rules).
//! - On Windows, spawns PowerShell & `taskkill` with `CREATE_NO_WINDOW` (0 flashing consoles).
//! - Live logs are bounded both in RAM (`240` lines ring buffer) and persisted under
//!   `<data_dir>/runs/bg_tasks/<task_id>.log` for managed tasks.
//! - Retains at most `40` tasks (pruning oldest finished tasks first; never pruning running ones).

use crate::git::resolve_repo_cwd;
use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use crate::store::now_iso_utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{broadcast, oneshot};

const MAX_RETAINED_TASKS: usize = 40;
const MAX_LOG_RING_LINES: usize = 240;
const MAX_LAST_OUTPUT_CHARS: usize = 180;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn truncate_line(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let mut s: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
        s.push('…');
        s
    }
}

fn is_build_command(cmd_lower: &str) -> bool {
    [
        "cargo build",
        "cargo test",
        "cargo check",
        "npm run build",
        "vite build",
        "tauri build",
        "tsc",
        "make",
        "cmake",
        "pytest",
        "check.ps1",
        "build-desktop",
        "uv4",
        "ninja",
        "gradle",
        "mvn ",
    ]
    .iter()
    .any(|kw| cmd_lower.contains(kw))
}

fn is_daemon_command(cmd_lower: &str) -> bool {
    [
        "wf serve",
        "wf.exe serve",
        "orlo serve",
        "orlo.exe serve",
        "npm run dev",
        "pnpm dev",
        "pnpm run dev",
        "yarn dev",
        "bun dev",
        "vite dev",
        "tauri dev",
        "uvicorn",
        "gunicorn",
        "python -m http.server",
        "node server",
        "start-process",
        "cargo watch",
        "watch",
    ]
    .iter()
    .any(|kw| cmd_lower.contains(kw))
}

fn extract_cmd_string(raw_input: &Value) -> String {
    for key in ["CommandLine", "command", "cmd", "script"] {
        if let Some(s) = raw_input.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn input_flag_true(raw_input: &Value, keys: &[&str]) -> bool {
    for k in keys {
        if let Some(b) = raw_input.get(*k).and_then(|v| v.as_bool()) {
            if b {
                return true;
            }
        }
    }
    false
}

fn input_pos_num(raw_input: &Value, keys: &[&str]) -> Option<f64> {
    for k in keys {
        if let Some(n) = raw_input.get(*k).and_then(|v| v.as_f64()) {
            if n.is_finite() && n > 0.0 {
                return Some(n);
            }
        }
    }
    None
}

fn strip_tool_verb_prefix_lower(title: &str) -> String {
    let mut cur = title.trim().to_ascii_lowercase();
    loop {
        let next = if let Some(rest) = cur.strip_prefix("mcp tool ") {
            Some(rest.trim())
        } else if let Some(rest) = cur.strip_prefix("mcp tool:") {
            Some(rest.trim())
        } else if let Some(rest) = cur.strip_prefix("run ") {
            Some(rest.trim())
        } else if let Some(rest) = cur.strip_prefix("call ") {
            Some(rest.trim())
        } else if let Some(rest) = cur.strip_prefix("invoke ") {
            Some(rest.trim())
        } else if let Some(rest) = cur.strip_prefix("use ") {
            Some(rest.trim())
        } else {
            None
        };
        if let Some(n) = next {
            if !n.is_empty() && n.len() < cur.len() {
                cur = n.to_string();
                continue;
            }
        }
        break;
    }
    cur
}

fn has_async_exec_hint(raw_input: &Value) -> bool {
    if input_pos_num(
        raw_input,
        &["NotificationTimeoutSeconds", "notification_timeout_seconds"],
    )
    .is_some()
    {
        return true;
    }
    if let Some(wait_ms) =
        input_pos_num(raw_input, &["WaitMsBeforeAsync", "wait_ms_before_async"])
    {
        if wait_ms <= 2000.0 {
            return true;
        }
    }
    false
}

fn extract_one_shot_schedule(title: &str, raw_input: &Value) -> Option<(u64, String)> {
    if strip_tool_verb_prefix_lower(title) != "schedule" {
        return None;
    }
    if input_flag_true(raw_input, &["IsDaemon", "is_daemon"]) {
        return None;
    }
    let has_cron = raw_input
        .get("CronExpression")
        .or_else(|| raw_input.get("cron_expression"))
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if has_cron {
        return None;
    }
    let dur = input_pos_num(raw_input, &["DurationSeconds", "duration_seconds"])?;
    let secs = dur.round().max(1.0) as u64;
    let prompt = raw_input
        .get("Prompt")
        .or_else(|| raw_input.get("prompt"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    Some((secs, prompt))
}

fn extract_native_subagent_launch(title: &str, raw_input: &Value) -> Option<(String, String)> {
    let bare = strip_tool_verb_prefix_lower(title);
    if !matches!(bare.as_str(), "invoke_subagent" | "dispatch_agent" | "spawn_agent") {
        return None;
    }
    let role = raw_input
        .get("Role")
        .or_else(|| raw_input.get("role"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let type_name = raw_input
        .get("TypeName")
        .or_else(|| raw_input.get("type_name"))
        .or_else(|| raw_input.get("subagent_type"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let prompt = raw_input
        .get("Prompt")
        .or_else(|| raw_input.get("prompt"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let label = match (role, type_name) {
        (Some(r), Some(t)) if !r.eq_ignore_ascii_case(t) => format!("子智能体 · {} ({})", r, t),
        (Some(r), _) => format!("子智能体 · {}", r),
        (None, Some(t)) => format!("子智能体 · {}", t),
        (None, None) => "原生子智能体".to_string(),
    };
    Some((truncate_line(&label, 64), truncate_line(&prompt, 400)))
}

fn is_promotable_inflight_tool(title: &str, tool_kind: &str, raw_input: &Value) -> bool {
    let k = tool_kind.trim().to_ascii_lowercase();
    matches!(k.as_str(), "execute" | "command")
        || !extract_cmd_string(raw_input).is_empty()
        || extract_one_shot_schedule(title, raw_input).is_some()
}

fn infer_title(explicit: Option<&str>, command: &str, is_daemon: bool) -> String {
    if let Some(t) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return truncate_line(t, 64);
    }
    let clean = command.trim();
    if !clean.is_empty() {
        return truncate_line(clean, 56);
    }
    if is_daemon {
        "后台常驻任务".to_string()
    } else {
        "后台任务".to_string()
    }
}

fn sanitize_task_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect()
}

fn extract_external_task_id(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    for marker in ["task id:", "task_id:", "taskid:"] {
        if let Some(idx) = lower.find(marker) {
            let after = text[idx + marker.len()..].trim_start();
            let token: String = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(*c, '/' | '-' | '_' | '.'))
                .collect();
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    None
}

fn is_allowed_transcript_file(path: &Path) -> bool {
    let name_ok = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| matches!(s, "transcript.jsonl" | "transcript_full.jsonl"))
        .unwrap_or(false);
    name_ok && path.is_file()
}

fn percent_decode_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_file_uri_to_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '`' | ',' | ';' | ')' | ']' | '}'));
    let after_scheme = if let Some(rest) = trimmed.strip_prefix("file:///") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("file://localhost/") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("file://") {
        rest
    } else {
        return None;
    };
    let decoded = percent_decode_path(after_scheme);
    let bytes = decoded.as_bytes();
    let normalized = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        decoded
    } else if decoded.starts_with('/') {
        decoded
    } else {
        format!("/{}", decoded)
    };
    Some(PathBuf::from(normalized))
}

fn is_uuid_v4_like(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &ch) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if ch != b'-' {
                return false;
            }
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn default_subagent_brain_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    if let Some(h) = home {
        for rel in [
            ".gemini/antigravity/brain",
            ".gemini/antigravity-cli/brain",
        ] {
            let p = h.join(rel);
            if p.is_dir() {
                roots.push(p);
            }
        }
    }
    roots
}

fn extract_subagent_transcript_path(text: &str, brain_roots: &[PathBuf]) -> Option<PathBuf> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1. Direct JSON object fields (`logAbsoluteUri`, `transcript_path`, `conversationId`)
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        let mut uris = Vec::new();
        for key in ["logAbsoluteUri", "log_absolute_uri", "transcriptPath", "transcript_path"] {
            if let Some(s) = v.get(key).and_then(|x| x.as_str()) {
                uris.push(s.to_string());
            }
            if let Some(s) = v.get("result").and_then(|r| r.get(key)).and_then(|x| x.as_str()) {
                uris.push(s.to_string());
            }
        }
        for u in uris {
            let cand = parse_file_uri_to_path(&u).unwrap_or_else(|| PathBuf::from(u.trim()));
            if is_allowed_transcript_file(&cand) {
                return Some(cand);
            }
        }
        for key in ["conversationId", "conversation_id"] {
            if let Some(cid) = v
                .get(key)
                .or_else(|| v.get("result").and_then(|r| r.get(key)))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| is_uuid_v4_like(s))
            {
                for root in brain_roots {
                    let cand = root.join(cid).join(".system_generated").join("logs").join("transcript.jsonl");
                    if is_allowed_transcript_file(&cand) {
                        return Some(cand);
                    }
                }
            }
        }
    }

    // 2. Scan plain-text / embedded JSON tokens for `file://...transcript.jsonl` or local paths
    for tok in trimmed.split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']' | '{' | '}' | ',')) {
        if tok.is_empty() {
            continue;
        }
        if tok.contains("transcript.jsonl") || tok.contains("transcript_full.jsonl") {
            let cand = parse_file_uri_to_path(tok).unwrap_or_else(|| PathBuf::from(tok));
            if is_allowed_transcript_file(&cand) {
                return Some(cand);
            }
        }
        if is_uuid_v4_like(tok) {
            for root in brain_roots {
                let cand = root.join(tok).join(".system_generated").join("logs").join("transcript.jsonl");
                if is_allowed_transcript_file(&cand) {
                    return Some(cand);
                }
            }
        }
    }
    None
}

/// Passively discovers a newly created local subagent `transcript.jsonl` when the upstream
/// ACP harness omits `conversationId` / `logAbsoluteUri` on `tool_call_update`.
/// Strictly read-only, bounded to <= 8 recently modified files (first 24 KB each).
fn discover_recent_subagent_transcript(
    prompt: &str,
    started_at_ms: i64,
    brain_roots: &[PathBuf],
) -> Option<PathBuf> {
    let first_line = prompt
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let needle: String = first_line.chars().take(36).collect();
    if needle.chars().count() < 8 {
        return None;
    }
    let escaped_needle = serde_json::to_string(&needle)
        .ok()
        .map(|s| s.trim_matches('"').to_string())
        .unwrap_or_else(|| needle.clone());
    let min_mtime_ms = started_at_ms.saturating_sub(15_000);

    let mut candidates: Vec<(i64, PathBuf)> = Vec::new();
    for root in brain_roots {
        let Ok(rd) = fs::read_dir(root) else {
            continue;
        };
        for entry in rd.flatten() {
            let tp = entry
                .path()
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            if !is_allowed_transcript_file(&tp) {
                continue;
            }
            let mtime_ms = fs::metadata(&tp)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if mtime_ms >= min_mtime_ms {
                candidates.push((mtime_ms, tp));
            }
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));

    for (_, path) in candidates.into_iter().take(8) {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let mut buf = Vec::with_capacity(24 * 1024);
        if file.take(24 * 1024).read_to_end(&mut buf).is_err() {
            continue;
        }
        let head = String::from_utf8_lossy(&buf);
        if head.contains(&needle) || head.contains(&escaped_needle) {
            return Some(path);
        }
    }
    None
}

fn unquote_nested_json_str(raw: &str) -> String {
    let t = raw.trim();
    if t.starts_with('"') && t.ends_with('"') && t.len() >= 2 {
        if let Ok(inner) = serde_json::from_str::<String>(t) {
            return inner;
        }
    }
    t.to_string()
}

fn summarize_transcript_tool_call(tc: &Value) -> Option<String> {
    let name = tc
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let mut detail = String::new();
    if let Some(args) = tc.get("args").and_then(|v| v.as_object()) {
        for key in [
            "toolSummary",
            "Path",
            "path",
            "CommandLine",
            "command",
            "query",
            "Description",
            "Role",
        ] {
            if let Some(val) = args.get(key) {
                let s = match val {
                    Value::String(raw) => unquote_nested_json_str(raw),
                    other => other.to_string(),
                };
                let cleaned = s.split_whitespace().collect::<Vec<_>>().join(" ");
                if !cleaned.is_empty() {
                    detail = if matches!(key, "Path" | "path") {
                        cleaned
                            .rsplit(['/', '\\'])
                            .next()
                            .unwrap_or(&cleaned)
                            .to_string()
                    } else {
                        cleaned
                    };
                    break;
                }
            }
        }
    }
    if detail.is_empty() {
        Some(format!("[工具] {}", name))
    } else {
        Some(format!("[工具] {}: {}", name, truncate_line(&detail, 96)))
    }
}

/// Strictly read-only, bounded, PrivacyGate-sanitized summarizer for local subagent `transcript.jsonl`.
fn summarize_subagent_transcript_lines(
    path: &Path,
    gate: &PrivacyGate,
    max_lines: usize,
) -> Option<(Vec<String>, Option<String>)> {
    if !is_allowed_transcript_file(path) {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let file_len = file.metadata().ok().map(|m| m.len()).unwrap_or(0);
    const MAX_TAIL_BYTES: u64 = 512 * 1024;
    let skipped_head = file_len > MAX_TAIL_BYTES;
    if skipped_head {
        let _ = file.seek(SeekFrom::Start(file_len - MAX_TAIL_BYTES));
    }
    let mut raw = String::new();
    let _ = file.read_to_string(&mut raw);
    let mut raw_lines = raw.lines();
    if skipped_head {
        let _ = raw_lines.next();
    }

    let mut steps: Vec<String> = Vec::new();
    let mut model_name: Option<String> = None;
    let mut step_count: usize = 0;

    for line in raw_lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let src = v.get("source").and_then(|x| x.as_str()).unwrap_or("");
        let typ = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
        if matches!(src, "SYSTEM" | "SYSTEM_SDK") || typ == "SYSTEM_MESSAGE" {
            continue;
        }
        step_count += 1;
        if let Some(m) = v.get("model").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            model_name = Some(m.to_string());
        }
        if let Some(th) = v
            .get("thinking")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let compact = th.split_whitespace().collect::<Vec<_>>().join(" ");
            steps.push(format!("[思考] {}", truncate_line(&compact, 140)));
        }
        if let Some(tcs) = v.get("tool_calls").and_then(|x| x.as_array()) {
            for tc in tcs.iter().take(6) {
                if let Some(summary) = summarize_transcript_tool_call(tc) {
                    steps.push(summary);
                }
            }
        }
        if typ != "GENERIC" {
            let reply = v
                .get("content")
                .or_else(|| v.get("text"))
                .or_else(|| v.get("response"))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(r) = reply {
                let compact = r.split_whitespace().collect::<Vec<_>>().join(" ");
                steps.push(format!("[输出] {}", truncate_line(&compact, 180)));
            }
        }
    }

    if steps.is_empty() && step_count == 0 {
        return None;
    }

    let sanitized_steps: Vec<String> = steps
        .into_iter()
        .map(|s| gate.sanitize_text(&s))
        .collect();
    let latest = sanitized_steps
        .last()
        .map(|s| truncate_line(s, MAX_LAST_OUTPUT_CHARS));

    let mut out = Vec::new();
    let header = match model_name {
        Some(m) => format!("[子代理轨迹] 模型 {} · 已执行 {} 步", m, step_count),
        None => format!("[子代理轨迹] 已执行 {} 步", step_count),
    };
    out.push(gate.sanitize_text(&header));
    let body_cap = max_lines.saturating_sub(1).max(1);
    let start = sanitized_steps.len().saturating_sub(body_cap);
    out.extend(sanitized_steps[start..].iter().cloned());
    Some((out, latest))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackgroundTaskRecord {
    pub task_id: String,
    pub session_id: Option<String>,
    pub project_id: Option<String>,
    pub title: String,
    pub command: String,
    pub cwd: String,
    pub kind: String, // "daemon" | "build" | "command" | "delegation" | "acp_tool"
    pub is_daemon: bool,
    pub status: String, // "running" | "completed" | "failed" | "stopped"
    pub source: String, // "managed" | "acp_tool" | "delegation"
    pub pid: Option<u32>,
    pub exit_code: Option<i32>,
    pub started_at: String,
    pub started_at_ms: i64,
    pub finished_at: Option<String>,
    pub log_path: Option<String>,
    pub last_output: String,
    pub can_stop: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct SpawnBgTaskRequest {
    pub command: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub is_daemon: bool,
}

struct InternalBgTask {
    record: BackgroundTaskRecord,
    log_lines: VecDeque<String>,
    kill_tx: Option<oneshot::Sender<()>>,
    external_id: Option<String>,
    auto_complete_on_wake: bool,
    min_wake_age_ms: i64,
    expires_at_ms: Option<i64>,
    is_native_subagent: bool,
    subagent_prompt: String,
    transcript_path: Option<PathBuf>,
}

pub struct BackgroundTaskManager {
    data_dir: PathBuf,
    events_tx: broadcast::Sender<Value>,
    tasks: StdMutex<HashMap<String, InternalBgTask>>,
    brain_roots_override: StdMutex<Option<Vec<PathBuf>>>,
}

impl BackgroundTaskManager {
    pub fn new(data_dir: PathBuf, events_tx: broadcast::Sender<Value>) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            events_tx,
            tasks: StdMutex::new(HashMap::new()),
            brain_roots_override: StdMutex::new(None),
        })
    }

    fn effective_brain_roots(&self) -> Vec<PathBuf> {
        if let Ok(guard) = self.brain_roots_override.lock() {
            if let Some(ref custom) = *guard {
                return custom.clone();
            }
        }
        default_subagent_brain_roots()
    }

    #[cfg(test)]
    fn set_brain_roots_for_test(&self, roots: Vec<PathBuf>) {
        if let Ok(mut guard) = self.brain_roots_override.lock() {
            *guard = Some(roots);
        }
    }

    fn emit_update(&self, rec: &BackgroundTaskRecord) {
        let _ = self.events_tx.send(json!({
            "type": "bg_task_update",
            "task": rec,
        }));
    }

    fn prune_locked(map: &mut HashMap<String, InternalBgTask>) {
        if map.len() <= MAX_RETAINED_TASKS {
            return;
        }
        let mut finished: Vec<(String, i64)> = map
            .iter()
            .filter(|(_, t)| t.record.status != "running")
            .map(|(k, t)| (k.clone(), t.record.started_at_ms))
            .collect();
        finished.sort_by_key(|(_, ts)| *ts);
        let overflow = map.len().saturating_sub(MAX_RETAINED_TASKS);
        for (id, _) in finished.into_iter().take(overflow) {
            map.remove(&id);
        }
    }

    fn resolve_safe_cwd(&self, req: &SpawnBgTaskRequest) -> Result<PathBuf, String> {
        if let Some(pid) = req.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return resolve_repo_cwd(&self.data_dir, pid, req.cwd.as_deref())
                .map_err(|e| e.message);
        }
        let Some(raw_cwd) = req.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(fs::canonicalize(&self.data_dir).unwrap_or_else(|_| self.data_dir.clone()));
        };
        let target = PathBuf::from(raw_cwd);
        let resolved = if target.is_absolute() {
            target
        } else {
            self.data_dir.join(target)
        };
        let canon = fs::canonicalize(&resolved)
            .map_err(|_| format!("工作目录不存在：{}", raw_cwd))?;
        let base_canon =
            fs::canonicalize(&self.data_dir).unwrap_or_else(|_| self.data_dir.clone());
        if canon.starts_with(&base_canon) {
            return Ok(canon);
        }
        // Also permit registered project roots
        let projects = crate::store::list_projects(&self.data_dir);
        if let Some(arr) = projects.get("projects").and_then(|v| v.as_array()) {
            for p in arr {
                if let Some(pp) = p.get("path").and_then(|v| v.as_str()) {
                    let pc = fs::canonicalize(pp).unwrap_or_else(|_| PathBuf::from(pp));
                    if canon.starts_with(&pc) {
                        return Ok(canon);
                    }
                }
            }
        }
        Err("工作目录不在受信任的数据目录或已注册项目范围内".to_string())
    }

    fn append_log_line_locked(entry: &mut InternalBgTask, line: &str) {
        let clean = line.trim_end_matches(&['\r', '\n'][..]);
        if clean.is_empty() {
            return;
        }
        entry.record.last_output = truncate_line(clean, MAX_LAST_OUTPUT_CHARS);
        entry.log_lines.push_back(clean.to_string());
        while entry.log_lines.len() > MAX_LOG_RING_LINES {
            entry.log_lines.pop_front();
        }
    }

    pub fn spawn_command(
        self: &Arc<Self>,
        req: SpawnBgTaskRequest,
    ) -> Result<BackgroundTaskRecord, String> {
        let cmd_str = req.command.trim();
        if cmd_str.is_empty() {
            return Err("后台命令不能为空".to_string());
        }
        let cwd = self.resolve_safe_cwd(&req)?;
        let cmd_lower = cmd_str.to_ascii_lowercase();
        let is_daemon = req.is_daemon || is_daemon_command(&cmd_lower);
        let kind = if is_daemon {
            "daemon".to_string()
        } else if is_build_command(&cmd_lower) {
            "build".to_string()
        } else {
            "command".to_string()
        };
        let task_id = format!("bg_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let log_dir = self.data_dir.join("runs").join("bg_tasks");
        let _ = fs::create_dir_all(&log_dir);
        let log_path = log_dir.join(format!("{}.log", task_id));
        let _ = fs::write(&log_path, format!("$ {}\n", cmd_str));

        #[cfg(target_os = "windows")]
        let mut child_cmd = {
            let mut c = Command::new("powershell");
            c.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str])
                .creation_flags(CREATE_NO_WINDOW);
            c
        };
        #[cfg(not(target_os = "windows"))]
        let mut child_cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", cmd_str]);
            c
        };

        let mut child = child_cmd
            .current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("启动后台任务失败：{}", e))?;

        let pid = child.id();
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let rec = BackgroundTaskRecord {
            task_id: task_id.clone(),
            session_id: req
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            project_id: req
                .project_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from),
            title: infer_title(req.title.as_deref(), cmd_str, is_daemon),
            command: truncate_line(cmd_str, 400),
            cwd: norm_slash(&cwd),
            kind,
            is_daemon,
            status: "running".to_string(),
            source: "managed".to_string(),
            pid,
            exit_code: None,
            started_at: now_iso_utc(),
            started_at_ms: now_epoch_ms(),
            finished_at: None,
            log_path: Some(norm_slash(&log_path)),
            last_output: String::new(),
            can_stop: true,
            sub_session_id: None,
            provider_id: None,
            model: None,
            role: None,
        };

        {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let mut ring = VecDeque::new();
            ring.push_back(format!("$ {}", cmd_str));
            guard.insert(
                task_id.clone(),
                InternalBgTask {
                    record: rec.clone(),
                    log_lines: ring,
                    kill_tx: Some(kill_tx),
                    external_id: None,
                    auto_complete_on_wake: false,
                    min_wake_age_ms: 0,
                    expires_at_ms: None,
                    is_native_subagent: false,
                    subagent_prompt: String::new(),
                    transcript_path: None,
                },
            );
            Self::prune_locked(&mut guard);
        }
        self.emit_update(&rec);

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        if let Some(out) = stdout {
            let mgr = Arc::clone(self);
            let tid = task_id.clone();
            let lp = log_path.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                let mut file = OpenOptions::new().create(true).append(true).open(&lp).ok();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(f) = file.as_mut() {
                        let _ = writeln!(f, "{}", line);
                    }
                    let mut guard = mgr.tasks.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(entry) = guard.get_mut(&tid) {
                        Self::append_log_line_locked(entry, &line);
                    }
                }
            });
        }
        if let Some(err) = stderr {
            let mgr = Arc::clone(self);
            let tid = task_id.clone();
            let lp = log_path.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                let mut file = OpenOptions::new().create(true).append(true).open(&lp).ok();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(f) = file.as_mut() {
                        let _ = writeln!(f, "{}", line);
                    }
                    let mut guard = mgr.tasks.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(entry) = guard.get_mut(&tid) {
                        Self::append_log_line_locked(entry, &line);
                    }
                }
            });
        }

        let mgr = Arc::clone(self);
        let tid = task_id.clone();
        tokio::spawn(async move {
            let (final_status, exit_code) = tokio::select! {
                res = child.wait() => {
                    match res {
                        Ok(st) => {
                            let code = st.code();
                            let s = if st.success() { "completed" } else { "failed" };
                            (s, code)
                        }
                        Err(_) => ("failed", None),
                    }
                }
                _ = &mut kill_rx => {
                    if let Some(p) = pid {
                        kill_process_tree(p).await;
                    }
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    ("stopped", None)
                }
            };
            let updated_rec = {
                let mut guard = mgr.tasks.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = guard.get_mut(&tid) {
                    entry.kill_tx = None;
                    entry.record.status = final_status.to_string();
                    entry.record.exit_code = exit_code;
                    entry.record.finished_at = Some(now_iso_utc());
                    entry.record.can_stop = false;
                    Some(entry.record.clone())
                } else {
                    None
                }
            };
            if let Some(r) = updated_rec {
                mgr.emit_update(&r);
            }
        });

        Ok(rec)
    }

    /// Detects and tracks background/daemon/long-running ACP tool calls automatically.
    /// Returns the updated record when the tool call is tracked as a background task.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_acp_tool_task(
        &self,
        session_id: &str,
        project_id: Option<&str>,
        cwd: Option<&str>,
        tool_call_id: &str,
        title: &str,
        tool_kind: &str,
        raw_input: &Value,
        status: &str,
        result_text: &str,
    ) -> Option<BackgroundTaskRecord> {
        self.upsert_acp_tool_task_inner(
            session_id,
            project_id,
            cwd,
            tool_call_id,
            title,
            tool_kind,
            raw_input,
            status,
            result_text,
            false,
        )
    }

    /// Promotes an in-flight ACP tool call to a tracked background task when the agent
    /// begins emitting thoughts/messages while the tool call is still `in_progress`.
    /// Returns `None` immediately when already tracked so streaming deltas never spam updates.
    #[allow(clippy::too_many_arguments)]
    pub fn promote_inflight_acp_tool(
        &self,
        session_id: &str,
        project_id: Option<&str>,
        cwd: Option<&str>,
        tool_call_id: &str,
        title: &str,
        tool_kind: &str,
        raw_input: &Value,
        status: &str,
    ) -> Option<BackgroundTaskRecord> {
        let status_lower = status.to_ascii_lowercase();
        if !matches!(status_lower.as_str(), "in_progress" | "running") {
            return None;
        }
        if !is_promotable_inflight_tool(title, tool_kind, raw_input) {
            return None;
        }
        let safe_tc = sanitize_task_id(tool_call_id);
        let key = format!(
            "acp_{}",
            if safe_tc.is_empty() {
                "task".to_string()
            } else {
                safe_tc
            }
        );
        {
            let guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if guard.contains_key(&key) {
                return None;
            }
        }
        self.upsert_acp_tool_task_inner(
            session_id,
            project_id,
            cwd,
            tool_call_id,
            title,
            tool_kind,
            raw_input,
            status,
            "",
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_acp_tool_task_inner(
        &self,
        session_id: &str,
        project_id: Option<&str>,
        cwd: Option<&str>,
        tool_call_id: &str,
        title: &str,
        _tool_kind: &str,
        raw_input: &Value,
        status: &str,
        result_text: &str,
        force_track_active: bool,
    ) -> Option<BackgroundTaskRecord> {
        let lower_title = title.to_ascii_lowercase();
        let lower_res = result_text.to_ascii_lowercase();
        let cmd_str = extract_cmd_string(raw_input);
        let lower_cmd = cmd_str.to_ascii_lowercase();

        // Handle manage_task / orlo_bg_tasks targeting an existing tracked background task
        let action_val = raw_input
            .get("Action")
            .or_else(|| raw_input.get("action"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if lower_title.contains("manage_task") || lower_title.contains("orlo_bg_tasks") {
            let target_id_opt = raw_input
                .get("TaskId")
                .or_else(|| raw_input.get("task_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if action_val == "kill" || action_val == "stop" {
                if let Some(target_id) = target_id_opt {
                    let short_id = target_id.rsplit('/').next().unwrap_or(target_id);
                    let mut stopped_rec = None;
                    {
                        let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
                        for entry in guard.values_mut() {
                            if entry.record.status == "running"
                                && (entry.record.task_id == target_id
                                    || entry.external_id.as_deref() == Some(target_id)
                                    || entry
                                        .external_id
                                        .as_deref()
                                        .map(|ext| ext.ends_with(target_id) || ext.ends_with(short_id))
                                        .unwrap_or(false)
                                    || entry.record.last_output.contains(target_id))
                            {
                                entry.record.status = "stopped".to_string();
                                entry.record.finished_at = Some(now_iso_utc());
                                entry.record.can_stop = false;
                                stopped_rec = Some(entry.record.clone());
                                break;
                            }
                        }
                    }
                    if let Some(r) = stopped_rec {
                        self.emit_update(&r);
                        return Some(r);
                    }
                }
                return None;
            }
            if matches!(action_val.as_str(), "status" | "list" | "send_input")
                && !result_text.trim().is_empty()
            {
                let mut updated_rec = None;
                {
                    let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
                    let matched_key = if let Some(target_id) = target_id_opt {
                        let short_id = target_id.rsplit('/').next().unwrap_or(target_id);
                        guard
                            .iter()
                            .find(|(_, entry)| {
                                entry.record.status == "running"
                                    && entry.record.session_id.as_deref() == Some(session_id)
                                    && (entry.record.task_id == target_id
                                        || entry.external_id.as_deref() == Some(target_id)
                                        || entry
                                            .external_id
                                            .as_deref()
                                            .map(|ext| {
                                                ext.ends_with(target_id) || ext.ends_with(short_id)
                                            })
                                            .unwrap_or(false))
                            })
                            .map(|(k, _)| k.clone())
                    } else {
                        None
                    };
                    let target_key = matched_key.or_else(|| {
                        let running_in_session: Vec<String> = guard
                            .iter()
                            .filter(|(_, entry)| {
                                entry.record.status == "running"
                                    && entry.record.source == "acp_tool"
                                    && !entry.auto_complete_on_wake
                                    && entry.record.session_id.as_deref() == Some(session_id)
                            })
                            .map(|(k, _)| k.clone())
                            .collect();
                        if running_in_session.len() == 1 {
                            running_in_session.into_iter().next()
                        } else {
                            None
                        }
                    });
                    if let Some(k) = target_key {
                        if let Some(entry) = guard.get_mut(&k) {
                            if entry.external_id.is_none() {
                                if let Some(tid) = target_id_opt {
                                    entry.external_id = Some(tid.to_string());
                                }
                            }
                            for line in result_text.lines().take(MAX_LOG_RING_LINES) {
                                Self::append_log_line_locked(entry, line);
                            }
                            updated_rec = Some(entry.record.clone());
                        }
                    }
                }
                if let Some(r) = updated_rec {
                    self.emit_update(&r);
                    return Some(r);
                }
                return None;
            }
        }

        let safe_tc = sanitize_task_id(tool_call_id);
        let key = format!(
            "acp_{}",
            if safe_tc.is_empty() {
                "task".to_string()
            } else {
                safe_tc
            }
        );

        let flag_bg = input_flag_true(
            raw_input,
            &[
                "IsDaemon",
                "is_daemon",
                "run_in_background",
                "background",
                "async_mode",
                "detached",
            ],
        );
        let text_bg = lower_res.contains("running as a background task")
            || lower_res.contains("background task with task id")
            || lower_res.contains("started in background")
            || lower_res.contains("background job");
        let is_daemon = input_flag_true(raw_input, &["IsDaemon", "is_daemon"])
            || is_daemon_command(&lower_cmd);
        let is_build = is_build_command(&lower_cmd);
        let has_async_hint = has_async_exec_hint(raw_input);
        let one_shot_schedule = extract_one_shot_schedule(title, raw_input);
        let native_subagent = extract_native_subagent_launch(title, raw_input);
        let status_lower = status.to_ascii_lowercase();
        let active_status = matches!(status_lower.as_str(), "in_progress" | "pending" | "running");
        let failed_or_stopped = matches!(
            status_lower.as_str(),
            "failed" | "error" | "cancelled" | "canceled" | "stopped"
        );

        let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let already_tracked = guard.contains_key(&key);
        let should_track = already_tracked
            || force_track_active
            || flag_bg
            || text_bg
            || one_shot_schedule.is_some()
            || (native_subagent.is_some() && !failed_or_stopped)
            || (active_status && (is_daemon || is_build || has_async_hint));
        if !should_track {
            return None;
        }

        let mapped_status = if matches!(status_lower.as_str(), "failed" | "error") {
            "failed".to_string()
        } else if matches!(status_lower.as_str(), "cancelled" | "canceled" | "stopped") {
            "stopped".to_string()
        } else if text_bg
            || one_shot_schedule.is_some()
            || native_subagent.is_some()
            || active_status
        {
            "running".to_string()
        } else {
            "completed".to_string()
        };

        let ext_id = extract_external_task_id(result_text);
        let is_native_sub = native_subagent.is_some();
        let brain_roots = if is_native_sub {
            self.effective_brain_roots()
        } else {
            Vec::new()
        };
        let detected_transcript = if is_native_sub {
            extract_subagent_transcript_path(result_text, &brain_roots)
        } else {
            None
        };
        let sub_prompt_raw = native_subagent
            .as_ref()
            .map(|(_, p)| p.clone())
            .unwrap_or_default();
        let (effective_title, effective_cmd, auto_complete_on_wake, min_wake_age_ms, expires_at_ms) =
            if let Some((secs, ref prompt)) = one_shot_schedule {
                let t = if prompt.is_empty() {
                    format!("定时等待 ({}s)", secs)
                } else {
                    truncate_line(&format!("定时等待 ({}s) · {}", secs, prompt), 64)
                };
                let c = if prompt.is_empty() {
                    format!("schedule {}s", secs)
                } else {
                    truncate_line(prompt, 400)
                };
                let exp = now_epoch_ms().saturating_add((secs as i64).saturating_mul(1000));
                (t, c, true, 0, Some(exp))
            } else if let Some((ref sub_title, ref sub_prompt)) = native_subagent {
                // Native async subagents return immediately, then the parent emits a brief
                // closing message before waiting; require >=2.5s elapsed before wake-completing.
                (sub_title.clone(), sub_prompt.clone(), true, 2500, None)
            } else {
                let summary_title = raw_input
                    .get("toolSummary")
                    .or_else(|| raw_input.get("title"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(title);
                (
                    infer_title(Some(summary_title), &cmd_str, is_daemon),
                    truncate_line(&cmd_str, 400),
                    false,
                    0,
                    None,
                )
            };
        let rec_kind = if is_daemon {
            "daemon".to_string()
        } else if is_native_sub {
            "delegation".to_string()
        } else if is_build {
            "build".to_string()
        } else {
            "acp_tool".to_string()
        };

        let now_iso = now_iso_utc();
        let rec = if let Some(entry) = guard.get_mut(&key) {
            if !effective_cmd.is_empty() {
                entry.record.command = effective_cmd;
            }
            if !effective_title.trim().is_empty() && effective_title != "tool" {
                entry.record.title = effective_title;
            }
            entry.record.is_daemon = entry.record.is_daemon || is_daemon;
            if entry.record.is_daemon {
                entry.record.kind = "daemon".to_string();
            } else if is_native_sub {
                entry.record.kind = "delegation".to_string();
            }
            if is_native_sub {
                entry.is_native_subagent = true;
                if !sub_prompt_raw.is_empty() {
                    entry.subagent_prompt = sub_prompt_raw;
                }
            }
            if let Some(tp) = detected_transcript {
                entry.transcript_path = Some(tp);
            }
            if auto_complete_on_wake {
                entry.auto_complete_on_wake = true;
                if min_wake_age_ms > entry.min_wake_age_ms {
                    entry.min_wake_age_ms = min_wake_age_ms;
                }
                if entry.expires_at_ms.is_none() {
                    entry.expires_at_ms = expires_at_ms;
                }
            }
            if let Some(eid) = ext_id {
                entry.external_id = Some(eid);
            }
            if !result_text.trim().is_empty() {
                for line in result_text.lines().take(MAX_LOG_RING_LINES) {
                    Self::append_log_line_locked(entry, line);
                }
            }
            if entry.record.status != "stopped" || mapped_status == "running" {
                entry.record.status = mapped_status.clone();
            }
            if entry.record.status == "running" {
                entry.record.finished_at = None;
            } else if entry.record.finished_at.is_none() {
                entry.record.finished_at = Some(now_iso);
            }
            entry.record.can_stop = false;
            entry.record.clone()
        } else {
            let mut ring = VecDeque::new();
            if !effective_cmd.is_empty() {
                if is_native_sub {
                    ring.push_back(format!("[任务] {}", effective_cmd));
                } else {
                    ring.push_back(format!("$ {}", effective_cmd));
                }
            }
            let mut last_output = String::new();
            if !result_text.trim().is_empty() {
                for line in result_text.lines().take(MAX_LOG_RING_LINES) {
                    let clean = line.trim_end_matches(&['\r', '\n'][..]);
                    if !clean.is_empty() {
                        last_output = truncate_line(clean, MAX_LAST_OUTPUT_CHARS);
                        ring.push_back(clean.to_string());
                    }
                }
                while ring.len() > MAX_LOG_RING_LINES {
                    ring.pop_front();
                }
            }
            let is_running = mapped_status == "running";
            let rec = BackgroundTaskRecord {
                task_id: key.clone(),
                session_id: Some(session_id.to_string()),
                project_id: project_id.map(String::from),
                title: effective_title,
                command: effective_cmd,
                cwd: cwd.unwrap_or("").to_string(),
                kind: rec_kind,
                is_daemon,
                status: mapped_status,
                source: "acp_tool".to_string(),
                pid: None,
                exit_code: None,
                started_at: now_iso.clone(),
                started_at_ms: now_epoch_ms(),
                finished_at: if is_running { None } else { Some(now_iso) },
                log_path: None,
                last_output,
                can_stop: false,
                sub_session_id: None,
                provider_id: None,
                model: None,
                role: None,
            };
            guard.insert(
                key,
                InternalBgTask {
                    record: rec.clone(),
                    log_lines: ring,
                    kill_tx: None,
                    external_id: ext_id,
                    auto_complete_on_wake,
                    min_wake_age_ms,
                    expires_at_ms,
                    is_native_subagent: is_native_sub,
                    subagent_prompt: sub_prompt_raw,
                    transcript_path: detected_transcript,
                },
            );
            Self::prune_locked(&mut guard);
            rec
        };
        drop(guard);
        self.emit_update(&rec);
        Some(rec)
    }

    fn sweep_expired_locked(
        map: &mut HashMap<String, InternalBgTask>,
        now_ms: i64,
    ) -> Vec<BackgroundTaskRecord> {
        let mut settled = Vec::new();
        for entry in map.values_mut() {
            if entry.record.status == "running"
                && entry
                    .expires_at_ms
                    .map(|exp| now_ms >= exp)
                    .unwrap_or(false)
            {
                entry.record.status = "completed".to_string();
                entry.record.finished_at = Some(now_iso_utc());
                entry.record.can_stop = false;
                settled.push(entry.record.clone());
            }
        }
        settled
    }

    /// Completes any wake-triggered one-shot timer tasks (and expired tasks) for a session
    /// when the agent resumes generating thoughts or messages.
    pub fn complete_wake_tasks_for_session(&self, session_id: &str) -> Vec<BackgroundTaskRecord> {
        let now_ms = now_epoch_ms();
        let settled = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let mut out = Vec::new();
            for entry in guard.values_mut() {
                let wake_eligible = entry.auto_complete_on_wake
                    && (entry.min_wake_age_ms <= 0
                        || now_ms.saturating_sub(entry.record.started_at_ms)
                            >= entry.min_wake_age_ms);
                if entry.record.status == "running"
                    && entry.record.session_id.as_deref() == Some(session_id)
                    && (wake_eligible
                        || entry
                            .expires_at_ms
                            .map(|exp| now_ms >= exp)
                            .unwrap_or(false))
                {
                    entry.record.status = "completed".to_string();
                    entry.record.finished_at = Some(now_iso_utc());
                    entry.record.can_stop = false;
                    out.push(entry.record.clone());
                }
            }
            out
        };
        for rec in &settled {
            self.emit_update(rec);
        }
        settled
    }

    /// Settles any non-daemon `acp_tool` tasks still marked `"running"` for a session
    /// when a turn ends, is cancelled, or the session closes.
    pub fn settle_non_daemon_acp_tasks(
        &self,
        session_id: &str,
        final_status: &str,
    ) -> Vec<BackgroundTaskRecord> {
        let target_status = match final_status {
            "completed" | "failed" | "stopped" => final_status,
            _ => "completed",
        };
        let settled = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let mut out = Vec::new();
            for entry in guard.values_mut() {
                if entry.record.status == "running"
                    && entry.record.source == "acp_tool"
                    && !entry.record.is_daemon
                    && entry.record.session_id.as_deref() == Some(session_id)
                {
                    entry.record.status = target_status.to_string();
                    entry.record.finished_at = Some(now_iso_utc());
                    entry.record.can_stop = false;
                    out.push(entry.record.clone());
                }
            }
            out
        };
        for rec in &settled {
            self.emit_update(rec);
        }
        settled
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_delegation_task(
        &self,
        task_id: &str,
        parent_session_id: Option<&str>,
        sub_session_id: Option<&str>,
        project_id: Option<&str>,
        role: &str,
        provider_id: &str,
        model: &str,
        prompt_preview: &str,
        status: &str,
        summary_output: &str,
    ) -> BackgroundTaskRecord {
        let safe_id = sanitize_task_id(task_id);
        let key = if safe_id.is_empty() {
            "dlg_task".to_string()
        } else {
            safe_id
        };
        let mapped_status = match status.trim().to_ascii_lowercase().as_str() {
            "completed" | "succeeded" | "done" | "ok" => "completed",
            "failed" | "error" | "rejected" | "timeout" => "failed",
            "cancelled" | "canceled" | "stopped" => "stopped",
            _ => "running",
        };
        let is_running = mapped_status == "running";
        let now_iso = now_iso_utc();
        let role_clean = if role.trim().is_empty() {
            "specialist"
        } else {
            role.trim()
        };
        let pid_clean = if provider_id.trim().is_empty() {
            "subagent"
        } else {
            provider_id.trim()
        };
        let model_opt = Some(model.trim().to_string()).filter(|s| !s.is_empty());
        let title = format!(
            "[{}] {} · {}",
            role_clean,
            pid_clean,
            truncate_line(prompt_preview, 40)
        );
        let rec = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = guard.get_mut(&key) {
                if let Some(sub) = sub_session_id.filter(|s| !s.trim().is_empty()) {
                    entry.record.sub_session_id = Some(sub.to_string());
                }
                if !prompt_preview.trim().is_empty() {
                    entry.record.command = truncate_line(prompt_preview, 400);
                    entry.record.title = title;
                }
                entry.record.provider_id = Some(pid_clean.to_string());
                entry.record.role = Some(role_clean.to_string());
                if model_opt.is_some() {
                    entry.record.model = model_opt;
                }
                if !summary_output.trim().is_empty() {
                    entry.record.last_output = truncate_line(summary_output, MAX_LAST_OUTPUT_CHARS);
                    Self::append_log_line_locked(entry, summary_output);
                }
                entry.record.status = mapped_status.to_string();
                entry.record.can_stop = is_running;
                if is_running {
                    entry.record.finished_at = None;
                } else if entry.record.finished_at.is_none() {
                    entry.record.finished_at = Some(now_iso);
                }
                entry.record.clone()
            } else {
                let mut ring = VecDeque::new();
                if !prompt_preview.trim().is_empty() {
                    ring.push_back(format!("[任务] {}", prompt_preview.trim()));
                }
                if !summary_output.trim().is_empty() {
                    ring.push_back(summary_output.trim().to_string());
                }
                let rec = BackgroundTaskRecord {
                    task_id: key.clone(),
                    session_id: parent_session_id.map(String::from),
                    project_id: project_id.map(String::from),
                    title,
                    command: truncate_line(prompt_preview, 400),
                    cwd: String::new(),
                    kind: "delegation".to_string(),
                    is_daemon: false,
                    status: mapped_status.to_string(),
                    source: "delegation".to_string(),
                    pid: None,
                    exit_code: None,
                    started_at: now_iso.clone(),
                    started_at_ms: now_epoch_ms(),
                    finished_at: if is_running { None } else { Some(now_iso) },
                    log_path: None,
                    last_output: truncate_line(summary_output, MAX_LAST_OUTPUT_CHARS),
                    can_stop: is_running,
                    sub_session_id: sub_session_id
                        .filter(|s| !s.trim().is_empty())
                        .map(String::from),
                    provider_id: Some(pid_clean.to_string()),
                    model: model_opt,
                    role: Some(role_clean.to_string()),
                };
                guard.insert(
                    key,
                    InternalBgTask {
                        record: rec.clone(),
                        log_lines: ring,
                        kill_tx: None,
                        external_id: sub_session_id.map(String::from),
                        auto_complete_on_wake: false,
                        min_wake_age_ms: 0,
                        expires_at_ms: None,
                        is_native_subagent: false,
                        subagent_prompt: String::new(),
                        transcript_path: None,
                    },
                );
                Self::prune_locked(&mut guard);
                rec
            }
        };
        self.emit_update(&rec);
        rec
    }

    pub fn get_sub_session_id(&self, task_id: &str) -> Option<String> {
        let guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(task_id)
            .and_then(|entry| entry.record.sub_session_id.clone())
    }

    pub fn list_tasks(&self, session_id: Option<&str>) -> Vec<BackgroundTaskRecord> {
        let filter = session_id.map(str::trim).filter(|s| !s.is_empty());
        let (mut items, expired, native_probes) = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let expired = Self::sweep_expired_locked(&mut guard, now_epoch_ms());
            let mut probes: Vec<(String, String, i64, Option<PathBuf>)> = Vec::new();
            let mut items: Vec<BackgroundTaskRecord> = guard
                .values()
                .filter(|t| match filter {
                    Some(sid) => t.record.session_id.as_deref() == Some(sid),
                    None => true,
                })
                .map(|t| {
                    if t.is_native_subagent && t.record.status == "running" {
                        probes.push((
                            t.record.task_id.clone(),
                            t.subagent_prompt.clone(),
                            t.record.started_at_ms,
                            t.transcript_path.clone(),
                        ));
                    }
                    t.record.clone()
                })
                .collect();
            items.sort_by(|a, b| {
                let ra = if a.status == "running" { 0 } else { 1 };
                let rb = if b.status == "running" { 0 } else { 1 };
                (ra, std::cmp::Reverse(a.started_at_ms))
                    .cmp(&(rb, std::cmp::Reverse(b.started_at_ms)))
            });
            (items, expired, probes)
        };
        if !native_probes.is_empty() {
            let roots = self.effective_brain_roots();
            let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("Subagent Transcript");
            let mut discovered: Vec<(String, PathBuf, Option<String>)> = Vec::new();
            for (tid, prompt, started_ms, tp_opt) in native_probes {
                let tp = tp_opt.or_else(|| discover_recent_subagent_transcript(&prompt, started_ms, &roots));
                if let Some(p) = tp {
                    let latest = summarize_subagent_transcript_lines(&p, &gate, 16)
                        .and_then(|(_, last)| last);
                    discovered.push((tid, p, latest));
                }
            }
            if !discovered.is_empty() {
                let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
                for (tid, p, latest) in discovered {
                    if let Some(entry) = guard.get_mut(&tid) {
                        if entry.transcript_path.is_none() {
                            entry.transcript_path = Some(p);
                        }
                        if let Some(ref l) = latest {
                            entry.record.last_output = l.clone();
                        }
                    }
                    if let Some(item) = items.iter_mut().find(|r| r.task_id == tid) {
                        if let Some(l) = latest {
                            item.last_output = l;
                        }
                    }
                }
            }
        }
        for rec in &expired {
            self.emit_update(rec);
        }
        items
    }

    pub fn get_logs(&self, task_id: &str, tail_lines: usize) -> Result<Value, String> {
        let lim = tail_lines.clamp(10, 400);
        let (mut rec, ring_lines, is_native_sub, sub_prompt, mut transcript_path) = {
            let guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.get(task_id) else {
                return Err(format!("Background task not found: {}", task_id));
            };
            let lines: Vec<String> = entry.log_lines.iter().cloned().collect();
            (
                entry.record.clone(),
                lines,
                entry.is_native_subagent,
                entry.subagent_prompt.clone(),
                entry.transcript_path.clone(),
            )
        };
        let mut lines = ring_lines;
        if let Some(ref lp) = rec.log_path {
            let p = Path::new(lp);
            if p.is_file() {
                if let Ok(content) = fs::read_to_string(p) {
                    let disk_lines: Vec<String> = content.lines().map(String::from).collect();
                    if disk_lines.len() >= lines.len() {
                        lines = disk_lines;
                    }
                }
            }
        }
        if is_native_sub {
            if transcript_path.is_none() {
                let roots = self.effective_brain_roots();
                if let Some(found) =
                    discover_recent_subagent_transcript(&sub_prompt, rec.started_at_ms, &roots)
                {
                    transcript_path = Some(found.clone());
                    let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(entry) = guard.get_mut(task_id) {
                        entry.transcript_path = Some(found);
                    }
                }
            }
            if let Some(ref tp) = transcript_path {
                let gate =
                    PrivacyGate::from_data_dir(&self.data_dir).with_source("Subagent Transcript");
                if let Some((summary_lines, latest_opt)) =
                    summarize_subagent_transcript_lines(tp, &gate, lim)
                {
                    lines.extend(summary_lines);
                    if let Some(latest) = latest_opt {
                        rec.last_output = latest.clone();
                        let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(entry) = guard.get_mut(task_id) {
                            entry.record.last_output = latest;
                        }
                    }
                }
            }
        }
        let start = lines.len().saturating_sub(lim);
        let mut tail = lines[start..].to_vec();
        if rec.source == "acp_tool" && rec.status == "running" && tail.len() <= 1 {
            tail.push(if is_native_sub {
                "[状态] 原生子智能体运行中，等待轨迹日志或完成唤醒…".to_string()
            } else {
                "[状态] ACP 后台任务运行中，等待进程输出或完成通知…".to_string()
            });
        }
        Ok(json!({
            "ok": true,
            "task": rec,
            "lines": tail,
            "text": tail.join("\n"),
        }))
    }

    pub fn stop_task(&self, task_id: &str) -> Result<BackgroundTaskRecord, String> {
        let (kill_tx, rec) = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.get_mut(task_id) else {
                return Err(format!("Background task not found: {}", task_id));
            };
            let tx = entry.kill_tx.take();
            if entry.record.status == "running" {
                entry.record.status = "stopped".to_string();
                entry.record.finished_at = Some(now_iso_utc());
                entry.record.can_stop = false;
            }
            (tx, entry.record.clone())
        };
        if let Some(tx) = kill_tx {
            let _ = tx.send(());
        }
        self.emit_update(&rec);
        Ok(rec)
    }

    pub fn remove_task(&self, task_id: &str) -> Result<bool, String> {
        let (kill_tx, removed_rec) = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let Some(mut entry) = guard.remove(task_id) else {
                return Ok(false);
            };
            let tx = entry.kill_tx.take();
            if entry.record.status == "running" {
                entry.record.status = "stopped".to_string();
                entry.record.finished_at = Some(now_iso_utc());
                entry.record.can_stop = false;
            }
            (tx, entry.record)
        };
        if let Some(tx) = kill_tx {
            let _ = tx.send(());
        }
        self.emit_update(&removed_rec);
        Ok(true)
    }

    pub fn clear_finished(&self, session_id: Option<&str>) -> usize {
        let filter = session_id.map(str::trim).filter(|s| !s.is_empty());
        let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let before = guard.len();
        guard.retain(|_, entry| {
            let scope_match = match filter {
                Some(sid) => entry.record.session_id.as_deref() == Some(sid),
                None => true,
            };
            if scope_match && entry.record.status != "running" {
                false
            } else {
                true
            }
        });
        before - guard.len()
    }
}

async fn kill_process_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status().await;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_temp_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ade_bg_test_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn managed_spawn_logs_completion_and_stop() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        // Short command completes & captures logs
        let short_cmd = if cfg!(target_os = "windows") {
            "Write-Output 'hello-bg-log'"
        } else {
            "echo hello-bg-log"
        };
        let rec = mgr
            .spawn_command(SpawnBgTaskRequest {
                command: short_cmd.to_string(),
                title: Some("Short echo".to_string()),
                session_id: Some("sess-1".to_string()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(rec.status, "running");

        for _ in 0..200 {
            let list = mgr.list_tasks(Some("sess-1"));
            if list.iter().any(|t| t.task_id == rec.task_id && t.status != "running") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let logs = mgr.get_logs(&rec.task_id, 50).unwrap();
        assert_eq!(logs["task"]["status"], "completed");
        assert!(logs["text"].as_str().unwrap_or("").contains("hello-bg-log"));

        // Long daemon command stops cleanly
        let long_cmd = if cfg!(target_os = "windows") {
            "Start-Sleep -Seconds 30"
        } else {
            "sleep 30"
        };
        let daemon = mgr
            .spawn_command(SpawnBgTaskRequest {
                command: long_cmd.to_string(),
                title: Some("Heartbeat daemon".to_string()),
                session_id: Some("sess-1".to_string()),
                is_daemon: true,
                ..Default::default()
            })
            .unwrap();
        assert!(daemon.is_daemon);
        assert_eq!(daemon.kind, "daemon");
        let stopped = mgr.stop_task(&daemon.task_id).unwrap();
        assert_eq!(stopped.status, "stopped");
        assert_eq!(mgr.clear_finished(Some("sess-1")), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_acp_backgrounded_command_and_kill_action() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        let updated = mgr
            .upsert_acp_tool_task(
                "thr_abc",
                Some("self"),
                Some("/repo"),
                "tc-42",
                "run_command",
                "execute",
                &json!({ "CommandLine": "npm run dev", "IsDaemon": true, "toolSummary": "Dev server startup" }),
                "completed",
                "Tool is running as a background task with task id: thr_abc/task-99",
            )
            .unwrap();
        assert_eq!(updated.status, "running");
        assert_eq!(updated.kind, "daemon");
        assert_eq!(updated.title, "Dev server startup");

        let killed = mgr
            .upsert_acp_tool_task(
                "thr_abc",
                Some("self"),
                Some("/repo"),
                "tc-43",
                "manage_task",
                "other",
                &json!({ "Action": "kill", "TaskId": "task-99" }),
                "completed",
                "Cancelled task-99",
            )
            .unwrap();
        assert_eq!(killed.status, "stopped");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upsert_delegation_task_tracks_sub_session_and_status() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(16);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        let running = mgr.upsert_delegation_task(
            "dlg_test01",
            Some("thr_parent"),
            Some("sub_worker01"),
            Some("proj_a"),
            "researcher",
            "dsh-acp",
            "DeepSeek-V4.1-Flash",
            "Read Config.h and summarize model macros",
            "running",
            "",
        );
        assert_eq!(running.kind, "delegation");
        assert_eq!(running.source, "delegation");
        assert_eq!(running.status, "running");
        assert!(running.can_stop);
        assert_eq!(
            mgr.get_sub_session_id("dlg_test01").as_deref(),
            Some("sub_worker01")
        );

        let done = mgr.upsert_delegation_task(
            "dlg_test01",
            Some("thr_parent"),
            Some("sub_worker01"),
            Some("proj_a"),
            "researcher",
            "dsh-acp",
            "DeepSeek-V4.1-Flash",
            "Read Config.h and summarize model macros",
            "completed",
            "SC92F8593 enabled on line 24",
        );
        assert_eq!(done.status, "completed");
        assert!(!done.can_stop);
        assert!(done.last_output.contains("SC92F8593"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tracks_acp_async_notify_command_and_captures_240_lines() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        let started = mgr
            .upsert_acp_tool_task(
                "thr_async",
                Some("proj"),
                Some("/repo"),
                "call_999",
                "python scripts/long_job.py",
                "execute",
                &json!({
                    "CommandLine": "python scripts/long_job.py",
                    "WaitMsBeforeAsync": 10000,
                    "NotificationTimeoutSeconds": 220,
                    "toolSummary": "Run long background script"
                }),
                "in_progress",
                "",
            )
            .unwrap();
        assert_eq!(started.status, "running");
        assert_eq!(started.title, "Run long background script");
        assert!(!started.can_stop);

        // Waiting status log fallback while running with no output yet
        let running_logs = mgr.get_logs(&started.task_id, 50).unwrap();
        assert!(running_logs["text"]
            .as_str()
            .unwrap_or("")
            .contains("ACP 后台任务运行中"));

        // manage_task status forwards intermediate progress
        let fwd = mgr
            .upsert_acp_tool_task(
                "thr_async",
                Some("proj"),
                Some("/repo"),
                "call_status_1",
                "Run manage_task",
                "other",
                &json!({ "Action": "status", "TaskId": "sess/task-654" }),
                "completed",
                "step 1: progress 45%\nstep 2: progress 80%",
            )
            .unwrap();
        assert_eq!(fwd.task_id, started.task_id);
        assert!(fwd.last_output.contains("progress 80%"));

        // Completion captures >24 lines (up to MAX_LOG_RING_LINES)
        let big_output = (1..=60)
            .map(|i| format!("line-{:03}", i))
            .collect::<Vec<_>>()
            .join("\n");
        let done = mgr
            .upsert_acp_tool_task(
                "thr_async",
                Some("proj"),
                Some("/repo"),
                "call_999",
                "python scripts/long_job.py",
                "execute",
                &json!({
                    "CommandLine": "python scripts/long_job.py",
                    "NotificationTimeoutSeconds": 220,
                    "toolSummary": "Run long background script"
                }),
                "completed",
                &big_output,
            )
            .unwrap();
        assert_eq!(done.status, "completed");
        let final_logs = mgr.get_logs(&started.task_id, 200).unwrap();
        assert!(final_logs["text"].as_str().unwrap_or("").contains("line-060"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn promotes_overlapping_inflight_tool_once_and_settles_on_turn_end() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        // Plain python command without NotificationTimeoutSeconds isn't tracked initially
        let initial = mgr.upsert_acp_tool_task(
            "thr_ov",
            None,
            None,
            "call_plain",
            "python worker.py",
            "execute",
            &json!({ "CommandLine": "python worker.py" }),
            "in_progress",
            "",
        );
        assert!(initial.is_none());

        // When LLM emits thought/message while still in_progress, promote_inflight_acp_tool tracks it once
        let promoted = mgr
            .promote_inflight_acp_tool(
                "thr_ov",
                None,
                None,
                "call_plain",
                "python worker.py",
                "execute",
                &json!({ "CommandLine": "python worker.py" }),
                "in_progress",
            )
            .unwrap();
        assert_eq!(promoted.status, "running");
        assert!(!promoted.can_stop);

        // Subsequent deltas must NOT re-emit
        let second = mgr.promote_inflight_acp_tool(
            "thr_ov",
            None,
            None,
            "call_plain",
            "python worker.py",
            "execute",
            &json!({ "CommandLine": "python worker.py" }),
            "in_progress",
        );
        assert!(second.is_none());

        // Non-daemon ACP task settles cleanly on cancel/turn_end
        let settled = mgr.settle_non_daemon_acp_tasks("thr_ov", "stopped");
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].status, "stopped");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tracks_one_shot_schedule_timer_and_completes_on_wake() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        // Even when ACP tool_call_update immediately reports completed for timer creation,
        // the one-shot schedule wait remains running until wakeup.
        let sched = mgr
            .upsert_acp_tool_task(
                "thr_sched",
                None,
                None,
                "call_sched_1",
                "Run schedule",
                "other",
                &json!({
                    "DurationSeconds": 60,
                    "Prompt": "Check worker progress"
                }),
                "completed",
                "",
            )
            .unwrap();
        assert_eq!(sched.status, "running");
        assert!(sched.title.contains("定时等待 (60s)"));
        assert!(!sched.can_stop);

        let woken = mgr.complete_wake_tasks_for_session("thr_sched");
        assert_eq!(woken.len(), 1);
        assert_eq!(woken[0].task_id, sched.task_id);
        assert_eq!(woken[0].status, "completed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tracks_native_subagent_across_immediate_post_launch_message_and_settles() {
        let dir = mk_temp_dir();
        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);

        // Native ACP `invoke_subagent` immediately returns completed with empty result_text,
        // then the parent emits a brief closing message (~1s later) before waiting for results.
        let sub = mgr
            .upsert_acp_tool_task(
                "thr_sub_nat",
                None,
                None,
                "call_sub_1",
                "Run invoke_subagent",
                "other",
                &json!({
                    "Role": "Visual UI Auditor",
                    "TypeName": "research",
                    "Prompt": "Inspect 5 screenshots"
                }),
                "completed",
                "",
            )
            .unwrap();
        assert_eq!(sub.status, "running");
        assert_eq!(sub.title, "子智能体 · Visual UI Auditor (research)");
        assert!(!sub.can_stop);

        // Immediate wake (<2.5s) from the parent's post-launch closing sentence must NOT settle it
        let too_early = mgr.complete_wake_tasks_for_session("thr_sub_nat");
        assert!(too_early.is_empty());

        // Turn end / settle transitions it cleanly to completed
        let settled = mgr.settle_non_daemon_acp_tasks("thr_sub_nat", "completed");
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].task_id, sub.task_id);
        assert_eq!(settled[0].status, "completed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_subagent_reads_local_transcript_summary_by_uri_and_passive_discovery() {
        let dir = mk_temp_dir();
        let brain_root = dir.join("mock_brain");
        let cid_uri = "11111111-2222-4333-8444-555555555555";
        let cid_auto = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        let log_dir_uri = brain_root.join(cid_uri).join(".system_generated").join("logs");
        let log_dir_auto = brain_root.join(cid_auto).join(".system_generated").join("logs");
        fs::create_dir_all(&log_dir_uri).unwrap();
        fs::create_dir_all(&log_dir_auto).unwrap();

        let tp_uri = log_dir_uri.join("transcript.jsonl");
        let tp_auto = log_dir_auto.join("transcript.jsonl");

        let sample_jsonl = |prompt_marker: &str| {
            [
                json!({"step_index": 0, "source": "SYSTEM_SDK", "type": "SYSTEM_MESSAGE", "content": "startup"}).to_string(),
                json!({"step_index": 1, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "content": format!("[Message] content={}", prompt_marker)}).to_string(),
                json!({
                    "step_index": 2,
                    "source": "MODEL",
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-high",
                    "thinking": "Inspecting UI screenshots for contrast and layout alignment.",
                    "tool_calls": [
                        {"name": "read_file", "args": {"Path": "\"E:\\\\repo\\\\web\\\\src\\\\App.tsx\""}},
                        {"name": "mcp_agy-fast_fast_batch_search", "args": {"toolSummary": "\"Search layout tokens\""}}
                    ]
                }).to_string(),
                json!({
                    "step_index": 3,
                    "source": "MODEL",
                    "type": "GENERIC",
                    "content": "giant raw tool output that should not flood summary"
                }).to_string(),
                json!({
                    "step_index": 4,
                    "source": "MODEL",
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-high",
                    "content": "Audit complete: all 5 screenshots pass P0 checks."
                }).to_string(),
            ]
            .join("\n")
        };
        fs::write(&tp_uri, sample_jsonl("URI_SUBAGENT_PROMPT_MARKER_901")).unwrap();
        fs::write(&tp_auto, sample_jsonl("AUTO_DISCOVER_SUBAGENT_MARKER_902 inspect diff")).unwrap();

        let (tx, _rx) = broadcast::channel(32);
        let mgr = BackgroundTaskManager::new(dir.clone(), tx);
        mgr.set_brain_roots_for_test(vec![brain_root.clone()]);

        // Case 1: `result_text` contains `conversationId` -> direct lookup
        let sub1 = mgr
            .upsert_acp_tool_task(
                "thr_sub_tr1",
                None,
                None,
                "call_tr_1",
                "Run invoke_subagent",
                "other",
                &json!({
                    "Role": "UI Auditor",
                    "TypeName": "research",
                    "Prompt": "URI_SUBAGENT_PROMPT_MARKER_901"
                }),
                "completed",
                &json!({ "conversationId": cid_uri }).to_string(),
            )
            .unwrap();
        assert_eq!(sub1.kind, "delegation");
        let logs1 = mgr.get_logs(&sub1.task_id, 80).unwrap();
        let txt1 = logs1["text"].as_str().unwrap_or("");
        assert!(txt1.contains("[子代理轨迹] 模型 gemini-4-neon-high"), "got: {}", txt1);
        assert!(txt1.contains("[思考] Inspecting UI screenshots"), "got: {}", txt1);
        assert!(txt1.contains("[工具] read_file: App.tsx"), "got: {}", txt1);
        assert!(txt1.contains("[工具] mcp_agy-fast_fast_batch_search: Search layout tokens"), "got: {}", txt1);
        assert!(txt1.contains("[输出] Audit complete: all 5 screenshots pass P0 checks."), "got: {}", txt1);
        assert!(!txt1.contains("giant raw tool output"), "GENERIC raw dump must not flood summary");

        // Case 2: `result_text` is empty -> passive discovery matches recent transcript by prompt
        let sub2 = mgr
            .upsert_acp_tool_task(
                "thr_sub_tr2",
                None,
                None,
                "call_tr_2",
                "Run invoke_subagent",
                "other",
                &json!({
                    "Role": "Code Reviewer",
                    "TypeName": "research",
                    "Prompt": "AUTO_DISCOVER_SUBAGENT_MARKER_902 inspect diff"
                }),
                "completed",
                "",
            )
            .unwrap();
        let listed = mgr.list_tasks(Some("thr_sub_tr2"));
        assert_eq!(listed.len(), 1);
        assert!(
            listed[0].last_output.contains("Audit complete"),
            "list_tasks must refresh live transcript summary into last_output, got: {}",
            listed[0].last_output
        );
        let logs2 = mgr.get_logs(&sub2.task_id, 80).unwrap();
        assert!(logs2["text"].as_str().unwrap_or("").contains("[工具] read_file: App.tsx"));

        let _ = fs::remove_dir_all(&dir);
    }
}
