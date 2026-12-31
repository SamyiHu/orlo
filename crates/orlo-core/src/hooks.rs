//! Deterministic Harness Hooks (`PreToolUse` / `PostTurn` / `PreMerge`) and real
//! runtime `auto_review_on_diff` completion gates.
//!
//! Pure Rust, zero external runtime dependencies, additive schema with `extra` lossless round-trip.

use crate::orchestrator::{DelegateRequest, OrchestratorManager};
use crate::privacy::PrivacyGate;
use crate::supervisor::{PostTurnContext, SupervisorManager};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::process::Command;

fn default_true() -> bool {
    true
}
fn default_timeout_sec() -> u64 {
    30
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookRule {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// `"pre_tool_use" | "post_turn" | "pre_merge"`
    pub event: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Optional project scope filter (`None` = applies globally)
    #[serde(default)]
    pub project_id: Option<String>,
    /// Optional regex against tool title/kind (for `pre_tool_use`)
    #[serde(default)]
    pub tool_pattern: Option<String>,
    /// Optional regex against serialized command/input (for `block_if_match`)
    #[serde(default)]
    pub match_pattern: Option<String>,
    /// `"block_if_match" | "run_command" | "auto_review_diff"`
    pub action: String,
    /// Shell command to run when `action == "run_command"`
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default = "default_timeout_sec")]
    pub timeout_sec: u64,
    /// When true, failure blocks merge (`pre_merge`) or blocks tool (`pre_tool_use`)
    #[serde(default = "default_true")]
    pub blocking: bool,
    /// Only trigger `post_turn` checks when uncommitted git diff exists (default true)
    #[serde(default = "default_true")]
    pub only_when_diff: bool,
    #[serde(default)]
    pub reason: String,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookRegistryData {
    #[serde(default = "default_hooks_version")]
    pub schema_version: String,
    #[serde(default)]
    pub hooks: Vec<HookRule>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

fn default_hooks_version() -> String {
    "1.0".to_string()
}

impl Default for HookRegistryData {
    fn default() -> Self {
        Self {
            schema_version: default_hooks_version(),
            hooks: default_builtin_hooks(),
            extra: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreToolBlock {
    pub hook_id: String,
    pub hook_name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HookExecResult {
    pub hook_id: String,
    pub hook_name: String,
    pub event: String,
    pub action: String,
    pub passed: bool,
    pub blocking: bool,
    pub duration_ms: u64,
    pub summary: String,
    #[serde(default)]
    pub output_preview: String,
}

pub fn default_builtin_hooks() -> Vec<HookRule> {
    vec![HookRule {
        id: "builtin_block_destructive_git".to_string(),
        name: "拦截破坏性 Git / 删库 / 系统盘清空命令".to_string(),
        event: "pre_tool_use".to_string(),
        enabled: true,
        project_id: None,
        tool_pattern: Some(
            r"(?i)\b(?:execute|command|run_command|bash|sh|powershell|pwsh|cmd|terminal|shell|sql|query|orlo_run_checks|orlo_bg_run|orlo_code_exec)\b"
                .to_string(),
        ),
        match_pattern: Some(
            r#"(?i)(?:\bgit\s+push\b[^\n|;]*\s(?:--force|-f)(?:['"\s;]|$)|\bgit\s+reset\s+--hard\s+origin/|\brm\s+-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*\s+(?:/(?:['"\s;]|$)|[a-z]:[/\\]{1,2}(?:['"\s;]|$))|\b(?:remove-item|ri)\b[^\n|;]*(?:-recurse\b[^\n|;]*-force\b|-force\b[^\n|;]*-recurse\b)[^\n|;]*(?:['"]?[a-z]:[/\\]{1,2}(?:['"\s;]|$)|\$env:(?:userprofile|systemroot|windir)[/\\]{0,2}(?:['"\s;]|$))|\b(?:remove-item|ri)\s+['"]?(?:[a-z]:[/\\]{1,2}(?:['"\s;]|$)|\$env:(?:userprofile|systemroot|windir)[/\\]{0,2}(?:['"\s;]|$))[^\n|;]*-recurse\b|\b(?:rd|rmdir)\s+(?:/s\s+/q|/q\s+/s)\s+['"]?[a-z]:[/\\]{1,2}(?:['"\s;]|$)|\bformat(?:\.com)?\s+[a-z]:(?:['"\s;]|$)|\bdiskpart\b|\bdrop\s+(?:database|schema)\b)"#
                .to_string(),
        ),
        action: "block_if_match".to_string(),
        command: None,
        timeout_sec: 5,
        blocking: true,
        only_when_diff: false,
        reason: "Deterministic PreToolUse Hook 拦截了高危破坏性命令（强制推送、根目录/系统盘递归删除、磁盘格式化或删库）。".to_string(),
        extra: BTreeMap::new(),
    }]
}

fn hooks_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("registry").join("hooks.json")
}

pub fn load_hooks(data_dir: &Path) -> HookRegistryData {
    let fp = hooks_file_path(data_dir);
    let Ok(text) = fs::read_to_string(&fp) else {
        return HookRegistryData::default();
    };
    match serde_json::from_str::<HookRegistryData>(&text) {
        Ok(mut parsed) => {
            for b in default_builtin_hooks() {
                if !parsed.hooks.iter().any(|h| h.id == b.id) {
                    parsed.hooks.insert(0, b);
                }
            }
            parsed
        }
        Err(_) => HookRegistryData::default(),
    }
}

pub fn save_hooks(data_dir: &Path, reg: &HookRegistryData) -> Result<(), String> {
    let fp = hooks_file_path(data_dir);
    if let Some(parent) = fp.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create registry dir failed: {}", e))?;
    }
    let text = serde_json::to_string_pretty(reg).map_err(|e| e.to_string())?;
    fs::write(&fp, format!("{}\n", text)).map_err(|e| format!("write hooks.json failed: {}", e))
}

pub fn upsert_hook(data_dir: &Path, mut rule: HookRule) -> Result<HookRule, String> {
    rule.id = rule.id.trim().to_string();
    if rule.id.is_empty()
        || !rule
            .id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err("Hook id must be non-empty ASCII alphanumeric/underscore/dash".to_string());
    }
    if !matches!(rule.event.as_str(), "pre_tool_use" | "post_turn" | "pre_merge") {
        return Err(format!("Unsupported hook event '{}'", rule.event));
    }
    if !matches!(
        rule.action.as_str(),
        "block_if_match" | "run_command" | "auto_review_diff"
    ) {
        return Err(format!("Unsupported hook action '{}'", rule.action));
    }
    let mut reg = load_hooks(data_dir);
    if let Some(slot) = reg.hooks.iter_mut().find(|h| h.id == rule.id) {
        *slot = rule.clone();
    } else {
        reg.hooks.push(rule.clone());
    }
    save_hooks(data_dir, &reg)?;
    Ok(rule)
}

pub fn delete_hook(data_dir: &Path, hook_id: &str) -> Result<bool, String> {
    let mut reg = load_hooks(data_dir);
    let before = reg.hooks.len();
    reg.hooks.retain(|h| h.id != hook_id);
    if reg.hooks.len() == before {
        return Ok(false);
    }
    save_hooks(data_dir, &reg)?;
    Ok(true)
}

/// Evaluates deterministic `pre_tool_use` hooks before auto-approve or execution.
pub fn evaluate_pre_tool_hooks(
    data_dir: &Path,
    project_id: Option<&str>,
    tool_title: &str,
    tool_kind: &str,
    raw_input: &Value,
) -> Option<PreToolBlock> {
    let reg = load_hooks(data_dir);
    let hay = format!(
        "{} {} {}",
        tool_title,
        tool_kind,
        match raw_input {
            Value::String(s) => s.clone(),
            other => serde_json::to_string(other).unwrap_or_default(),
        }
    );
    for rule in reg.hooks {
        if !rule.enabled || rule.event != "pre_tool_use" || rule.action != "block_if_match" {
            continue;
        }
        if let Some(ref pid) = rule.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if project_id != Some(*pid) {
                continue;
            }
        }
        if let Some(ref tp) = rule.tool_pattern.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(re) = Regex::new(tp) {
                if !re.is_match(tool_title) && !re.is_match(tool_kind) {
                    continue;
                }
            }
        }
        if let Some(ref mp) = rule.match_pattern.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(re) = Regex::new(mp) {
                if re.is_match(&hay) {
                    let reason = if rule.reason.trim().is_empty() {
                        format!("Blocked by deterministic pre_tool_use hook '{}'", rule.name)
                    } else {
                        rule.reason.clone()
                    };
                    return Some(PreToolBlock {
                        hook_id: rule.id,
                        hook_name: rule.name,
                        reason,
                    });
                }
            }
        }
    }
    None
}

async fn run_hook_command(cwd: &Path, command: &str, timeout_sec: u64) -> (bool, u64, String) {
    let t0 = Instant::now();
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-Command", command]);
        #[cfg(target_os = "windows")]
        c.creation_flags(0x08000000);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(cwd)
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                false,
                t0.elapsed().as_millis() as u64,
                format!("spawn failed: {}", e),
            );
        }
    };
    match tokio::time::timeout(
        Duration::from_secs(timeout_sec.clamp(3, 120)),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => {
            let ok = out.status.success();
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let combined = format!(
                "{}{}",
                stdout.trim(),
                if !stderr.trim().is_empty() {
                    format!("\n{}", stderr.trim())
                } else {
                    String::new()
                }
            );
            let preview: String = combined.trim().chars().take(600).collect();
            (ok, t0.elapsed().as_millis() as u64, preview)
        }
        Ok(Err(e)) => (
            false,
            t0.elapsed().as_millis() as u64,
            format!("wait failed: {}", e),
        ),
        Err(_) => (
            false,
            t0.elapsed().as_millis() as u64,
            format!("hook timed out after {}s", timeout_sec),
        ),
    }
}

/// Runs all enabled `pre_merge` verification hooks inside a worktree prior to merging.
/// Returns `Err(reason)` if any blocking hook fails.
pub async fn run_pre_merge_hooks(
    data_dir: &Path,
    project_id: &str,
    worktree_dir: &Path,
) -> Result<Vec<HookExecResult>, String> {
    let reg = load_hooks(data_dir);
    let gate = PrivacyGate::from_data_dir(data_dir).with_source("PreMerge Hook");
    let mut results = Vec::new();
    for rule in reg.hooks {
        if !rule.enabled || rule.event != "pre_merge" || rule.action != "run_command" {
            continue;
        }
        if let Some(ref pid) = rule.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if *pid != project_id {
                continue;
            }
        }
        let Some(cmd_str) = rule.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let (ok, dur_ms, raw_out) = run_hook_command(worktree_dir, cmd_str, rule.timeout_sec).await;
        let preview = gate.sanitize_text(&raw_out);
        let summary = if ok {
            format!("PreMerge Hook '{}' 通过 ({}ms)", rule.name, dur_ms)
        } else {
            format!("PreMerge Hook '{}' 失败 ({}ms): {}", rule.name, dur_ms, preview)
        };
        let res = HookExecResult {
            hook_id: rule.id.clone(),
            hook_name: rule.name.clone(),
            event: "pre_merge".to_string(),
            action: "run_command".to_string(),
            passed: ok,
            blocking: rule.blocking,
            duration_ms: dur_ms,
            summary: summary.clone(),
            output_preview: preview,
        };
        results.push(res);
        if !ok && rule.blocking {
            return Err(summary);
        }
    }
    Ok(results)
}

async fn collect_git_diff_snapshot(cwd: &Path) -> Option<(Vec<String>, String, String)> {
    let mut st_cmd = Command::new("git");
    st_cmd
        .args(["status", "--porcelain=v1"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    st_cmd.creation_flags(0x08000000);
    let st_out = tokio::time::timeout(Duration::from_secs(6), st_cmd.output())
        .await
        .ok()?
        .ok()?;
    if !st_out.status.success() {
        return None;
    }
    let status_txt = String::from_utf8_lossy(&st_out.stdout);
    let changed: Vec<String> = status_txt
        .lines()
        .filter(|l| l.len() >= 4)
        .map(|l| l[3..].trim().trim_matches('"').replace('\\', "/"))
        .filter(|s| !s.is_empty())
        .collect();
    if changed.is_empty() {
        return None;
    }

    let mut diff_cmd = Command::new("git");
    diff_cmd
        .args(["diff", "--stat"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    diff_cmd.creation_flags(0x08000000);
    let diff_stat = tokio::time::timeout(Duration::from_secs(6), diff_cmd.output())
        .await
        .ok()
        .and_then(|r| r.ok())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let mut patch_cmd = Command::new("git");
    patch_cmd
        .args(["diff", "--unified=2"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    patch_cmd.creation_flags(0x08000000);
    let patch_excerpt = tokio::time::timeout(Duration::from_secs(6), patch_cmd.output())
        .await
        .ok()
        .and_then(|r| r.ok())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .chars()
                .take(3600)
                .collect::<String>()
        })
        .unwrap_or_default();

    let mut hasher = Sha256::new();
    hasher.update(status_txt.as_bytes());
    hasher.update(patch_excerpt.as_bytes());
    let digest = hasher.finalize();
    let hash_hex: String = digest.iter().map(|b| format!("{:02x}", b)).collect();

    let summary_diff = format!(
        "Changed files ({}): {}\n\n{}\n\n{}",
        changed.len(),
        changed.join(", "),
        diff_stat,
        patch_excerpt
    );
    Some((changed, summary_diff, hash_hex))
}

fn reviewed_diff_cache() -> &'static Mutex<HashMap<String, String>> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parse_review_verdict(reply: &str) -> &'static str {
    for line in reply.lines() {
        let trimmed = line.trim();
        let up = trimmed.to_ascii_uppercase();
        if up.contains("PASS / WARN / BLOCK") || up.contains("PASS/WARN/BLOCK") {
            continue;
        }
        if up.starts_with("VERDICT: BLOCK")
            || up.starts_with("VERDICT:BLOCK")
            || up.starts_with("BLOCK:")
            || up == "BLOCK"
            || trimmed.starts_with("结论：BLOCK")
            || trimmed.starts_with("结论: BLOCK")
            || trimmed.starts_with("阻断：")
        {
            return "BLOCK";
        }
        if up.starts_with("VERDICT: WARN")
            || up.starts_with("VERDICT:WARN")
            || up.starts_with("WARN:")
            || up == "WARN"
            || trimmed.starts_with("结论：WARN")
            || trimmed.starts_with("结论: WARN")
        {
            return "WARN";
        }
    }
    "PASS"
}

/// Runs deterministic `post_turn` verification hooks AND real runtime `auto_review_on_diff`
/// enforcement (when the active orchestrator profile sets `auto_review_on_diff: true` or an
/// `auto_review_diff` hook is enabled and real uncommitted Git changes exist).
pub async fn run_post_turn_hooks(
    data_dir: &Path,
    supervisor: &Arc<SupervisorManager>,
    orchestrator: &Arc<OrchestratorManager>,
    ctx: PostTurnContext,
) -> Vec<HookExecResult> {
    if ctx.scope_kind != "thread" {
        return Vec::new();
    }
    let cwd_raw = ctx
        .worktree_path
        .as_deref()
        .or(ctx.cwd.as_deref())
        .unwrap_or("");
    let cwd = PathBuf::from(cwd_raw);
    if !cwd.is_dir() {
        return Vec::new();
    }

    let diff_opt = collect_git_diff_snapshot(&cwd).await;
    let has_diff = diff_opt.is_some();
    let gate = PrivacyGate::from_data_dir(data_dir).with_source("PostTurn Hook");
    let reg = load_hooks(data_dir);
    let mut results = Vec::new();
    let mut explicit_auto_review_hook = false;

    for rule in reg.hooks {
        if !rule.enabled || rule.event != "post_turn" {
            continue;
        }
        if let Some(ref pid) = rule.project_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if ctx.project_id.as_deref() != Some(*pid) {
                continue;
            }
        }
        if rule.only_when_diff && !has_diff {
            continue;
        }
        match rule.action.as_str() {
            "run_command" => {
                let Some(cmd_str) = rule.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let (ok, dur_ms, raw_out) = run_hook_command(&cwd, cmd_str, rule.timeout_sec).await;
                let preview = gate.sanitize_text(&raw_out);
                let summary = format!(
                    "PostTurn 验证「{}」{} ({}ms)",
                    rule.name,
                    if ok { "通过" } else { "未通过" },
                    dur_ms
                );
                let res = HookExecResult {
                    hook_id: rule.id.clone(),
                    hook_name: rule.name.clone(),
                    event: "post_turn".to_string(),
                    action: "run_command".to_string(),
                    passed: ok,
                    blocking: rule.blocking,
                    duration_ms: dur_ms,
                    summary: summary.clone(),
                    output_preview: preview.clone(),
                };
                supervisor
                    .emit_session_event(
                        &ctx.session_id,
                        "hook_verification",
                        json!({
                            "hook_id": res.hook_id,
                            "hook_name": res.hook_name,
                            "passed": res.passed,
                            "blocking": res.blocking,
                            "duration_ms": res.duration_ms,
                            "summary": res.summary,
                            "output_preview": res.output_preview,
                        }),
                    )
                    .await;
                results.push(res);
            }
            "auto_review_diff" => {
                explicit_auto_review_hook = true;
            }
            _ => {}
        }
    }

    let profile_id = orchestrator.get_session_profile_id(Some(&ctx.session_id));
    let prof = orchestrator.get_profile(Some(&profile_id));
    let profile_auto_review = prof
        .get("auto_review_on_diff")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if (profile_auto_review || explicit_auto_review_hook) && ctx.supervision_mode == "dev" {
        if let Some((changed_files, diff_body, diff_hash)) = diff_opt {
            let already_reviewed = reviewed_diff_cache()
                .lock()
                .map(|m| m.get(&ctx.session_id).map(|h| h == &diff_hash).unwrap_or(false))
                .unwrap_or(false);
            if !already_reviewed {
                if let Ok(mut m) = reviewed_diff_cache().lock() {
                    if m.len() >= 128 {
                        m.clear();
                    }
                    m.insert(ctx.session_id.clone(), diff_hash.clone());
                }
                let t0 = Instant::now();
                let safe_diff = gate.redact_with_limit(&diff_body, 4000);
                let review_prompt = format!(
                    "你是由 Orlo Deterministic PostTurn Hook 自动触发的独立只读代码审阅员（写审分离 Completion Gate）。\n\
                     请审查下方经过 PrivacyGate 脱敏的 Git Diff，指出任何潜在 Bug、回归风险、越权或规范违背。\n\
                     请简洁给出结论（PASS / WARN / BLOCK）及要点列表。\n\n{}",
                    safe_diff
                );
                let has_reviewer_role = prof
                    .get("roles")
                    .and_then(|r| r.get("reviewer"))
                    .is_some();
                let review_res = orchestrator
                    .delegate_readonly_hook(DelegateRequest {
                        prompt: review_prompt,
                        parent_session_id: Some(ctx.session_id.clone()),
                        role: if has_reviewer_role {
                            Some("reviewer".to_string())
                        } else {
                            None
                        },
                        group_id: None,
                        provider_id: if has_reviewer_role {
                            None
                        } else {
                            Some(ctx.provider_id.clone())
                        },
                        model: None,
                        effort: None,
                        supervision_mode: Some("triage".to_string()),
                        permission_policy: Some("auto_wf_read".to_string()),
                        cwd: Some(cwd_raw.to_string()),
                        project_id: ctx.project_id.clone(),
                        inherit_memory: false,
                        warm_pool: Some(true),
                        timeout_sec: 90.0,
                        ..Default::default()
                    })
                    .await;
                let dur_ms = t0.elapsed().as_millis() as u64;
                match review_res {
                    Ok(v) if v.get("ok").and_then(|b| b.as_bool()).unwrap_or(false) => {
                        let reply = v.get("reply_text").and_then(|s| s.as_str()).unwrap_or("");
                        let verdict = parse_review_verdict(reply);
                        let reviewer_pid = v
                            .get("provider_id")
                            .and_then(|s| s.as_str())
                            .unwrap_or(&ctx.provider_id);
                        let summary = format!(
                            "独立只读审阅 [{}]（{} 个变更文件 · {} · {}ms）",
                            verdict,
                            changed_files.len(),
                            reviewer_pid,
                            dur_ms
                        );
                        supervisor
                            .emit_session_event(
                                &ctx.session_id,
                                "auto_review_result",
                                json!({
                                    "verdict": verdict,
                                    "changed_files": changed_files,
                                    "provider_id": reviewer_pid,
                                    "duration_ms": dur_ms,
                                    "diff_hash": diff_hash,
                                    "summary": summary,
                                    "review_text": gate.redact_with_limit(reply, 2400),
                                }),
                            )
                            .await;
                        results.push(HookExecResult {
                            hook_id: "auto_review_on_diff".to_string(),
                            hook_name: "写审分离自动只读审阅".to_string(),
                            event: "post_turn".to_string(),
                            action: "auto_review_diff".to_string(),
                            passed: verdict != "BLOCK",
                            blocking: false,
                            duration_ms: dur_ms,
                            summary,
                            output_preview: reply.chars().take(400).collect(),
                        });
                    }
                    Ok(v) => {
                        let err = v
                            .get("error")
                            .and_then(|s| s.as_str())
                            .unwrap_or("auto review failed");
                        results.push(HookExecResult {
                            hook_id: "auto_review_on_diff".to_string(),
                            hook_name: "写审分离自动只读审阅".to_string(),
                            event: "post_turn".to_string(),
                            action: "auto_review_diff".to_string(),
                            passed: false,
                            blocking: false,
                            duration_ms: dur_ms,
                            summary: format!("自动审阅未完成：{}", err),
                            output_preview: err.to_string(),
                        });
                    }
                    Err(e) => {
                        results.push(HookExecResult {
                            hook_id: "auto_review_on_diff".to_string(),
                            hook_name: "写审分离自动只读审阅".to_string(),
                            event: "post_turn".to_string(),
                            action: "auto_review_diff".to_string(),
                            passed: false,
                            blocking: false,
                            duration_ms: dur_ms,
                            summary: format!("自动审阅触发失败：{}", e.message),
                            output_preview: e.message,
                        });
                    }
                }
            }
        }
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::CreateThreadOpts;
    use tokio::sync::broadcast;

    #[test]
    fn pre_tool_hook_blocks_destructive_and_custom_patterns() {
        let dir = std::env::temp_dir().join(format!("ade_hook_pre_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();

        let blk = evaluate_pre_tool_hooks(
            &dir,
            None,
            "run_command",
            "execute",
            &json!({ "command": "git push --force origin main" }),
        );
        assert!(blk.is_some());
        assert_eq!(blk.unwrap().hook_id, "builtin_block_destructive_git");

        let safe = evaluate_pre_tool_hooks(
            &dir,
            None,
            "run_command",
            "execute",
            &json!({ "command": "git status --short" }),
        );
        assert!(safe.is_none());

        // Windows root/home wipes, disk format, and SQL DROP DATABASE/SCHEMA are blocked
        for dangerous in [
            "Remove-Item -Recurse -Force C:\\",
            "Remove-Item 'C:\\' -Recurse -Force",
            "ri -Force -Recurse $env:USERPROFILE",
            "rd /s /q C:\\",
            "rm -rf /",
            "rm -fr D:/",
            "format D:",
            "diskpart /s wipe.txt",
            "psql -c \"DROP DATABASE prod;\"",
            "DROP SCHEMA public CASCADE",
            "git push origin main --force",
        ] {
            let hit = evaluate_pre_tool_hooks(
                &dir,
                None,
                "run_command",
                "execute",
                &json!({ "command": dangerous }),
            );
            assert!(
                hit.is_some(),
                "expected builtin destructive hook to block: {}",
                dangerous
            );
        }

        // Normal workspace cleanup, safe subdirs, and edit_file docs mentioning keywords stay allowed
        for allowed in [
            "Remove-Item -Recurse -Force .\\dist",
            "Remove-Item -Recurse -Force \"$env:USERPROFILE\\AppData\\Local\\Temp\\orlo_tmp\"",
            "rm -rf ./target/tmp",
            "git push origin main",
            "git push --force-with-lease origin feat",
        ] {
            let hit = evaluate_pre_tool_hooks(
                &dir,
                None,
                "run_command",
                "execute",
                &json!({ "command": allowed }),
            );
            assert!(
                hit.is_none(),
                "expected normal command to stay allowed: {}",
                allowed
            );
        }
        assert!(
            evaluate_pre_tool_hooks(
                &dir,
                None,
                "edit_file",
                "edit",
                &json!({ "replacement": "Document: never run DROP DATABASE or git push -f" }),
            )
            .is_none(),
            "editing docs mentioning destructive keywords must not be blocked"
        );

        upsert_hook(
            &dir,
            HookRule {
                id: "block_drop_table".to_string(),
                name: "禁止 DROP TABLE".to_string(),
                event: "pre_tool_use".to_string(),
                enabled: true,
                project_id: Some("proj_sql".to_string()),
                tool_pattern: None,
                match_pattern: Some(r"(?i)DROP\s+TABLE".to_string()),
                action: "block_if_match".to_string(),
                command: None,
                timeout_sec: 5,
                blocking: true,
                only_when_diff: false,
                reason: "禁止直接执行 DROP TABLE".to_string(),
                extra: BTreeMap::new(),
            },
        )
        .unwrap();
        assert!(evaluate_pre_tool_hooks(
            &dir,
            Some("proj_sql"),
            "exec",
            "execute",
            &json!({ "cmd": "DROP TABLE users;" })
        )
        .is_some());
        assert!(evaluate_pre_tool_hooks(
            &dir,
            Some("other_proj"),
            "exec",
            "execute",
            &json!({ "cmd": "DROP TABLE users;" })
        )
        .is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn post_turn_hooks_and_real_auto_review_on_diff_fire_and_dedup() {
        let dir = std::env::temp_dir().join(format!("ade_hook_post_{}", uuid::Uuid::new_v4()));
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("runs")).unwrap();
        crate::settings::save_app_settings(
            &dir,
            &json!({ "general": { "multi_agent_approval_enabled": false } }),
        );

        let run_g = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .status()
                .unwrap()
        };
        assert!(run_g(&["init"]).success());
        let _ = run_g(&["config", "user.email", "test@local"]);
        let _ = run_g(&["config", "user.name", "Test"]);
        fs::write(repo.join("main.rs"), "fn main() { println!(\"v1\"); }\n").unwrap();
        assert!(run_g(&["add", "."]).success());
        assert!(run_g(&["commit", "-m", "init"]).success());
        fs::write(repo.join("main.rs"), "fn main() { println!(\"v2\"); }\n").unwrap();

        upsert_hook(
            &dir,
            HookRule {
                id: "post_echo_check".to_string(),
                name: "快速自检".to_string(),
                event: "post_turn".to_string(),
                enabled: true,
                project_id: None,
                tool_pattern: None,
                match_pattern: None,
                action: "run_command".to_string(),
                command: Some("echo HOOK_CHECK_OK".to_string()),
                timeout_sec: 15,
                blocking: false,
                only_when_diff: true,
                reason: String::new(),
                extra: BTreeMap::new(),
            },
        )
        .unwrap();

        let (tx, _) = broadcast::channel(64);
        let sup = SupervisorManager::new(dir.clone(), tx);
        let orch = OrchestratorManager::new(dir.clone(), Arc::clone(&sup));

        orch.upsert_profile(
            "test_auto_rev",
            &json!({
                "name": "Test Auto Review",
                "mode": "builder_reviewer",
                "auto_review_on_diff": true,
                "roles": {
                    "reviewer": {
                        "provider_id": "mock-acp",
                        "supervision_mode": "triage"
                    }
                }
            }),
        )
        .unwrap();

        let created = sup
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                cwd: Some(repo.to_string_lossy().to_string()),
                permission_policy: Some("auto_safe_all".to_string()),
                supervision_mode: Some("dev".to_string()),
                scope_kind: Some("thread".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let sid = created["session"]["session_id"].as_str().unwrap().to_string();
        orch.set_session_profile(&sid, "test_auto_rev").unwrap();

        let ctx = PostTurnContext {
            session_id: sid.clone(),
            scope_kind: "thread".to_string(),
            provider_id: "mock-acp".to_string(),
            project_id: None,
            cwd: Some(repo.to_string_lossy().to_string()),
            worktree_path: None,
            supervision_mode: "dev".to_string(),
            permission_policy: "auto_safe_all".to_string(),
            turn_index: 1,
            last_assistant_reply: "updated main.rs".to_string(),
        };
        let res1 = run_post_turn_hooks(&dir, &sup, &orch, ctx.clone()).await;
        assert!(res1.iter().any(|r| r.hook_id == "post_echo_check" && r.passed));
        assert!(res1.iter().any(|r| r.hook_id == "auto_review_on_diff" && r.passed));

        let res2 = run_post_turn_hooks(&dir, &sup, &orch, ctx).await;
        assert!(!res2.iter().any(|r| r.hook_id == "auto_review_on_diff"));

        let det = sup.get_session_detail(&sid).await.unwrap();
        let events = det["events"].as_array().unwrap();
        assert!(events.iter().any(|e| e["kind"] == "hook_verification"));
        assert!(events.iter().any(|e| e["kind"] == "auto_review_result"));

        let _ = sup.close_session(&sid).await;
        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn pre_merge_blocking_hook_halts_on_nonzero_exit() {
        let dir = std::env::temp_dir().join(format!("ade_hook_merge_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        upsert_hook(
            &dir,
            HookRule {
                id: "merge_must_pass".to_string(),
                name: "合入前门禁".to_string(),
                event: "pre_merge".to_string(),
                enabled: true,
                project_id: Some("proj_m".to_string()),
                tool_pattern: None,
                match_pattern: None,
                action: "run_command".to_string(),
                command: Some("exit 1".to_string()),
                timeout_sec: 10,
                blocking: true,
                only_when_diff: false,
                reason: String::new(),
                extra: BTreeMap::new(),
            },
        )
        .unwrap();
        let err = run_pre_merge_hooks(&dir, "proj_m", &dir).await.unwrap_err();
        assert!(err.contains("合入前门禁"));
        let _ = fs::remove_dir_all(&dir);
    }
}
