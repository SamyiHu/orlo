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
use crate::store::now_iso_utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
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
        "npm run dev",
        "vite dev",
        "tauri dev",
        "uvicorn",
        "gunicorn",
        "python -m http.server",
        "node server",
        "start-process",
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
    expires_at_ms: Option<i64>,
}

pub struct BackgroundTaskManager {
    data_dir: PathBuf,
    events_tx: broadcast::Sender<Value>,
    tasks: StdMutex<HashMap<String, InternalBgTask>>,
}

impl BackgroundTaskManager {
    pub fn new(data_dir: PathBuf, events_tx: broadcast::Sender<Value>) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            events_tx,
            tasks: StdMutex::new(HashMap::new()),
        })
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
                    expires_at_ms: None,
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
        let status_lower = status.to_ascii_lowercase();
        let active_status = matches!(status_lower.as_str(), "in_progress" | "pending" | "running");

        let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let already_tracked = guard.contains_key(&key);
        let should_track = already_tracked
            || force_track_active
            || flag_bg
            || text_bg
            || one_shot_schedule.is_some()
            || (active_status && (is_daemon || is_build || has_async_hint));
        if !should_track {
            return None;
        }

        let mapped_status = if matches!(status_lower.as_str(), "failed" | "error") {
            "failed".to_string()
        } else if matches!(status_lower.as_str(), "cancelled" | "canceled" | "stopped") {
            "stopped".to_string()
        } else if text_bg || one_shot_schedule.is_some() || active_status {
            "running".to_string()
        } else {
            "completed".to_string()
        };

        let ext_id = extract_external_task_id(result_text);
        let (effective_title, effective_cmd, auto_complete_on_wake, expires_at_ms) =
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
                (t, c, true, Some(exp))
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
                    None,
                )
            };
        let rec_kind = if is_daemon {
            "daemon".to_string()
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
            }
            if auto_complete_on_wake {
                entry.auto_complete_on_wake = true;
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
                ring.push_back(format!("$ {}", effective_cmd));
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
                    expires_at_ms,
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
                if entry.record.status == "running"
                    && entry.record.session_id.as_deref() == Some(session_id)
                    && (entry.auto_complete_on_wake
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
                        expires_at_ms: None,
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
        let (items, expired) = {
            let mut guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let expired = Self::sweep_expired_locked(&mut guard, now_epoch_ms());
            let mut items: Vec<BackgroundTaskRecord> = guard
                .values()
                .filter(|t| match filter {
                    Some(sid) => t.record.session_id.as_deref() == Some(sid),
                    None => true,
                })
                .map(|t| t.record.clone())
                .collect();
            items.sort_by(|a, b| {
                let ra = if a.status == "running" { 0 } else { 1 };
                let rb = if b.status == "running" { 0 } else { 1 };
                (ra, std::cmp::Reverse(a.started_at_ms))
                    .cmp(&(rb, std::cmp::Reverse(b.started_at_ms)))
            });
            (items, expired)
        };
        for rec in &expired {
            self.emit_update(rec);
        }
        items
    }

    pub fn get_logs(&self, task_id: &str, tail_lines: usize) -> Result<Value, String> {
        let lim = tail_lines.clamp(10, 400);
        let (rec, ring_lines) = {
            let guard = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.get(task_id) else {
                return Err(format!("Background task not found: {}", task_id));
            };
            let lines: Vec<String> = entry.log_lines.iter().cloned().collect();
            (entry.record.clone(), lines)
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
        let start = lines.len().saturating_sub(lim);
        let mut tail = lines[start..].to_vec();
        if rec.source == "acp_tool" && rec.status == "running" && tail.len() <= 1 {
            tail.push("[状态] ACP 后台任务运行中，等待进程输出或完成通知…".to_string());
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
}
