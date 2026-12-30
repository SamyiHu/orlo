//! ACP v1 provider resolution, YAML patch overlay synthesis, bidirectional JSON-RPC client,
//! zero-token handshake probe, and legacy `NativeAcpManager` (Tauri-free).

use crate::cli_bridge;
use crate::mock_acp;
use crate::paths::{norm_slash, user_home_dir};
use crate::settings::{augmented_search_dirs, find_executable_in_dirs, load_env_overrides};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::collections::hash_map::DefaultHasher;
use std::fmt;
use std::fs;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

pub const ACP_PROTOCOL_VERSION: u64 = 1;

pub type AcpEventCallback = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub type NotificationHandler = Arc<
    dyn Fn(String, Value) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync,
>;
pub type RequestHandler = Arc<
    dyn Fn(String, Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>
        + Send
        + Sync,
>;
pub type ExitHandler = Arc<
    dyn Fn(Option<i32>, String) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync,
>;

#[derive(Debug, Clone)]
pub struct AcpError {
    pub code: String,
    pub message: String,
    pub stderr_tail: String,
    pub exit_code: Option<i32>,
}

impl AcpError {
    pub fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        stderr_tail: impl Into<String>,
        exit_code: Option<i32>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            stderr_tail: stderr_tail.into(),
            exit_code,
        }
    }

    pub fn simple(message: impl Into<String>) -> Self {
        Self::new("acp_error", message, "", None)
    }
}

impl fmt::Display for AcpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for AcpError {}

#[derive(Debug, Clone)]
pub struct ResolvedAcpProvider {
    pub provider_id: String,
    pub label: String,
    pub icon: Option<String>,
    pub description: String,
    pub enabled: bool,
    pub transport: String, // "acp" | "cli"
    pub command: String,
    pub fallback_commands: Vec<String>,
    pub args: Vec<String>,
    pub triage_extra_args: Vec<String>,
    pub env: HashMap<String, String>,
    pub resolved_argv: Option<Vec<String>>,
    pub multiplex: bool,
    pub pass_mcp_servers: bool,
    pub patch_overlay_source: Option<String>,
    pub patch_overlay_ids: Vec<String>,
    pub patch_overlay_flag: Option<String>,
    pub patch_overlay_default_target: Option<(String, String)>,
    pub prompt_mode: String,       // "auto" | "arg" | "stdin" (CLI transport)
    pub output_format: String,     // "text" | "stream_json" (CLI transport)
    pub model_flag: Option<String>,
    pub models: Vec<String>,
    pub default_model: Option<String>,
    pub multi_turn_history: bool,
    pub version_args: Vec<String>,
    pub source: String,            // "builtin" | "override" | "custom"
    pub is_builtin_mock: bool,
    pub startup_timeout_sec: u64,
}

#[derive(Debug, Clone)]
pub struct AcpProviderError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl AcpProviderError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status_code: 400,
            code: "bad_request",
            message: msg.into(),
        }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status_code: 404,
            code: "not_found",
            message: msg.into(),
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_transport() -> String {
    "acp".to_string()
}

fn default_prompt_mode() -> String {
    "auto".to_string()
}

fn default_output_format() -> String {
    "text".to_string()
}

fn default_timeout_sec() -> u64 {
    25
}

#[derive(Debug, Clone, Deserialize)]
pub struct AcpProviderUpsertInput {
    pub provider_id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_transport")]
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub fallback_commands: Vec<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub triage_extra_args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub multiplex: bool,
    #[serde(default = "default_true")]
    pub pass_mcp_servers: bool,
    #[serde(default = "default_prompt_mode")]
    pub prompt_mode: String,
    #[serde(default = "default_output_format")]
    pub output_format: String,
    #[serde(default)]
    pub model_flag: Option<String>,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default = "default_true")]
    pub multi_turn_history: bool,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default = "default_timeout_sec")]
    pub startup_timeout_sec: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AcpProviderPatchInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
}

/// Generic, zero-private-data default `registry/harnesses.json` used when bootstrapping
/// standalone clean-machine installs (`%LOCALAPPDATA%\Orlo`).
pub fn default_harnesses_registry_json() -> Value {
    json!({
        "harnesses": {
            "agy": {
                "enabled": true,
                "description": "Antigravity (AGY) global MCP & Skills sync",
                "mcp_config_path": "${USER_HOME}/.gemini/config/mcp_config.json",
                "mcp_root_key": "mcpServers",
                "skills_dir": "${USER_HOME}/.gemini/config/skills"
            }
        },
        "acp_providers": {
            "agy-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "Antigravity (agy acp)",
                "description": "本机 Antigravity CLI 标准 ACP v1 会话（支持模型/思考深度切换与 MCP 挂载）",
                "command": "agy",
                "fallback_commands": [
                    "${USER_HOME}/.gemini/bin/agy.exe",
                    "${USER_HOME}/.gemini/bin/agy"
                ],
                "args": ["acp"],
                "triage_extra_args": ["--sandbox"],
                "env": {},
                "multiplex": true,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 25
            },
            "dsh-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "DeepSeek Harness (dsh acp)",
                "description": "本机 DSH 标准 ACP v1 会话（自动同步 DSH Desktop LLM Provider 与默认模型）",
                "command": "dsh",
                "args": ["--profile", "acp"],
                "patch_overlay_source": "${USER_HOME}/.dsh/profiles/desktop/cordis.patch.yml",
                "patch_overlay_ids": ["llm-*", "agent-default-model"],
                "patch_overlay_flag": "--patch",
                "patch_overlay_default_target": {
                    "from_id": "agent-default-model",
                    "target_id": "acp"
                },
                "env": {},
                "multiplex": true,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 30
            },
            "trae-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "Trae CLI (traecli acp serve)",
                "description": "本机字节 Trae 官方 CLI 标准 ACP v1 会话（需安装 traecli 并完成 traecli login）",
                "command": "traecli",
                "args": ["acp", "serve"],
                "env": {},
                "multiplex": false,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 25
            },
            "codebuddy-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "CodeBuddy / WorkBuddy (codebuddy --acp)",
                "description": "本机腾讯 CodeBuddy / WorkBuddy CLI 标准 ACP v1 会话（@tencent-ai/codebuddy-code）",
                "command": "codebuddy",
                "args": ["--acp"],
                "env": {},
                "multiplex": false,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 25
            },
            "opencode-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "OpenCode (opencode acp)",
                "description": "本机 OpenCode ACP 会话（支持多模型路由与 MCP）",
                "command": "opencode",
                "args": ["acp"],
                "env": {},
                "multiplex": false,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 25
            },
            "claude-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "Claude Code (claude-agent-acp)",
                "description": "本机 Claude Code 标准 ACP 适配器（@zed-industries/claude-code-acp）",
                "command": "claude-agent-acp",
                "fallback_commands": ["claude-code-acp"],
                "args": [],
                "env": {},
                "multiplex": false,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 25
            },
            "codex-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "Codex CLI (codex-acp)",
                "description": "本机 OpenAI Codex 标准 ACP 适配器（codex-acp）",
                "command": "codex-acp",
                "args": [],
                "env": {},
                "multiplex": false,
                "pass_mcp_servers": true,
                "startup_timeout_sec": 25
            },
            "mock-acp": {
                "enabled": true,
                "transport": "acp",
                "label": "本地模拟引擎 (mock-acp)",
                "description": "内置零 LLM 本地 ACP v1 协议桩，开箱免额度体验流式对话、权限审批与工作流编排",
                "command": "orlo",
                "args": ["mock-acp"],
                "env": {},
                "multiplex": true,
                "pass_mcp_servers": false,
                "startup_timeout_sec": 10
            }
        }
    })
}

/// Generic, zero-private-data quickstart workflow seeded on clean standalone desktop installs
/// so trial users can immediately inspect and run a hybrid deterministic + AI + L2 Gate graph.
pub fn default_quickstart_graph_json() -> Value {
    json!({
        "schema_version": "2.0",
        "id": "quickstart_demo",
        "name": "快速入门 · 人机协同示例流水线",
        "version": "1.0.0",
        "description": "零外部依赖的入门工作流示例：表单输入 -> 确定性预处理 -> AI 摘要分析 -> L2 人工确认门 -> 最终交付报告。",
        "tags": ["quickstart", "demo", "human-in-the-loop"],
        "editable": true,
        "source_format": "graph_json",
        "session_strategy": "isolated_per_node",
        "workspace_policy": {
            "mode": "isolated",
            "workspace_dir_expr": "",
            "readonly_paths": [],
            "writable_paths": [],
            "deny_paths": ["runs/", "runtime.db", "local.overrides.json"]
        },
        "nodes": [
            {
                "id": "input_setup",
                "kind": "input",
                "name": "任务参数输入",
                "description": "填写本次演练的主题与目标说明",
                "risk": "L0",
                "inputs": {},
                "input_ports": [],
                "outputs": [
                    { "key": "task_title", "label": "任务名称", "type": "string", "required": true, "default": "周度工程巡检演示" },
                    { "key": "focus_note", "label": "关注重点", "type": "string", "required": false, "default": "检查输入、AI 分析与 L2 人工确认门闭环" }
                ],
                "config": {
                    "fields": [
                        { "key": "task_title", "label": "任务名称", "type": "string", "required": true, "default": "周度工程巡检演示" },
                        { "key": "focus_note", "label": "关注重点", "type": "string", "required": false, "default": "检查输入、AI 分析与 L2 人工确认门闭环" }
                    ]
                }
            },
            {
                "id": "prepare_brief",
                "kind": "script",
                "name": "确定性摘要生成",
                "description": "零 LLM 确定性脚本节点：生成结构化任务输入单",
                "risk": "L0",
                "inputs": {
                    "task_title": "{{input.task_title}}",
                    "focus_note": "{{input.focus_note}}"
                },
                "input_ports": [],
                "outputs": [
                    { "key": "brief_path", "label": "输入摘要文件", "type": "report_ref" }
                ],
                "config": {
                    "builtin_op": "template_file",
                    "output_file": "quickstart_brief.md",
                    "output_key": "brief_path",
                    "cloud_safe": true,
                    "summary": "已生成任务输入单：{{input.task_title}}",
                    "template": "# 任务输入单\n\n- 任务名称：{{input.task_title}}\n- 关注重点：{{input.focus_note}}\n",
                    "timeout_sec": 30
                }
            },
            {
                "id": "ai_review",
                "kind": "agent_skill",
                "name": "AI 引擎分析",
                "description": "调用选定的 ACP 或 CLI 引擎（默认内置 mock-acp，可随时在右侧节点属性切换为本机真实引擎）",
                "risk": "L1",
                "inputs": {
                    "task_title": "{{input.task_title}}",
                    "brief_path": "{{nodes.prepare_brief.outputs.brief_path}}"
                },
                "input_ports": [],
                "outputs": [
                    { "key": "analysis_note", "label": "AI 分析结论", "type": "string" }
                ],
                "config": {
                    "provider_id": "mock-acp",
                    "supervision_mode": "triage",
                    "permission_policy": "ask_all",
                    "exec_mode": "supervised",
                    "skills": [],
                    "prompt_template": "请基于任务「{{input.task_title}}」给出精简执行要点与风险提示。"
                }
            },
            {
                "id": "human_gate",
                "kind": "gate",
                "name": "L2 人工确认门",
                "description": "高风险或最终交付前由人工复核放行，支持附批注打回重做",
                "risk": "L2",
                "inputs": {
                    "task_title": "{{input.task_title}}",
                    "brief_path": "{{nodes.prepare_brief.outputs.brief_path}}"
                },
                "input_ports": [],
                "outputs": [
                    { "key": "task_title", "label": "确认后标题", "type": "string" },
                    { "key": "approved_data", "label": "确认记录", "type": "json" }
                ],
                "config": {
                    "gate_level": "L2_hard",
                    "reason": "请确认输入摘要与 AI 分析无误；点击批准后生成最终交付报告。",
                    "preview_keys": ["task_title", "brief_path"],
                    "editable_fields": ["task_title"],
                    "allow_rework": true,
                    "max_reworks": 3
                }
            },
            {
                "id": "final_report",
                "kind": "script",
                "name": "生成最终交付报告",
                "description": "汇总人工放行后的最终交付文档",
                "risk": "L0",
                "inputs": {
                    "task_title": "{{nodes.human_gate.outputs.task_title}}",
                    "brief_path": "{{nodes.prepare_brief.outputs.brief_path}}"
                },
                "input_ports": [],
                "outputs": [
                    { "key": "report_path", "label": "交付报告", "type": "report_ref" }
                ],
                "config": {
                    "builtin_op": "template_file",
                    "output_file": "quickstart_final_report.md",
                    "output_key": "report_path",
                    "cloud_safe": true,
                    "summary": "已完成交付报告：{{inputs.task_title}}",
                    "template": "# 最终交付报告：{{inputs.task_title}}\n\n- 状态：**已通过 L2 人工确认并完成交付**\n- 输入摘要：`{{inputs.brief_path}}`\n",
                    "timeout_sec": 30
                }
            }
        ],
        "edges": [
            { "id": "e_in_prep", "source": "input_setup", "target": "prepare_brief", "kind": "control" },
            { "id": "e_prep_ai", "source": "prepare_brief", "target": "ai_review", "kind": "control" },
            { "id": "e_ai_gate", "source": "ai_review", "target": "human_gate", "kind": "control" },
            { "id": "e_gate_rework", "source": "human_gate", "target": "ai_review", "kind": "rework", "label": "批注打回" },
            { "id": "e_gate_done", "source": "human_gate", "target": "final_report", "kind": "control" }
        ],
        "ui": {
            "positions": {
                "input_setup": { "x": 40, "y": 140 },
                "prepare_brief": { "x": 340, "y": 140 },
                "ai_review": { "x": 640, "y": 140 },
                "human_gate": { "x": 940, "y": 140 },
                "final_report": { "x": 1240, "y": 140 }
            },
            "viewport": { "x": 20, "y": 20, "zoom": 0.9 }
        }
    })
}

fn python_bin_for_root(data_dir: &Path) -> String {
    let venv = data_dir.join(".venv").join("Scripts").join("python.exe");
    if venv.is_file() {
        return venv.to_string_lossy().to_string();
    }
    "python".to_string()
}

pub fn expand_vars(raw: &str, data_dir: &Path) -> String {
    let root_str = data_dir.to_string_lossy();
    raw.replace("${USER_HOME}", &user_home_dir())
        .replace("${ORLO_ROOT}", &root_str)
        .replace("${WORKFLOW_ROOT}", &root_str)
        .replace("${PYTHON_BIN}", &python_bin_for_root(data_dir))
}

fn which_command(cmd: &str) -> Option<PathBuf> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|pv| std::env::split_paths(&pv).collect())
        .unwrap_or_default();
    find_executable_in_dirs(trimmed, &path_dirs)
}

pub fn unwrap_windows_cmd_shim(cmd_path: &Path) -> Option<Vec<String>> {
    unwrap_windows_cmd_shim_with_dirs(cmd_path, &[])
}

fn unwrap_windows_cmd_shim_with_dirs(cmd_path: &Path, extra_dirs: &[PathBuf]) -> Option<Vec<String>> {
    let text = fs::read_to_string(cmd_path).ok()?;
    let parent = cmd_path.parent()?;

    if let Ok(re_node) = Regex::new(r#"(?i)"%_prog%"\s+"%dp0%\\([^"]+\.(?:js|mjs|cjs))""#) {
        if let Some(caps) = re_node.captures(&text) {
            if let Some(rel) = caps.get(1) {
                let script = parent.join(rel.as_str());
                if script.is_file() {
                    let local_node = parent.join("node.exe");
                    let node_bin = if local_node.is_file() {
                        local_node.to_string_lossy().to_string()
                    } else {
                        which_command("node")
                            .or_else(|| find_executable_in_dirs("node", extra_dirs))
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_else(|| "node".to_string())
                    };
                    return Some(vec![node_bin, script.to_string_lossy().to_string()]);
                }
            }
        }
    }

    if let Ok(re_exe) = Regex::new(r#"(?i)"%dp0%\\([^"]+\.exe)""#) {
        if let Some(caps) = re_exe.captures(&text) {
            if let Some(rel) = caps.get(1) {
                let exe = parent.join(rel.as_str());
                if exe.is_file() {
                    return Some(vec![exe.to_string_lossy().to_string()]);
                }
            }
        }
    }
    None
}

fn resolve_argv_with_env(
    provider_id: &str,
    command: &str,
    fallbacks: &[String],
    args: &[String],
    data_dir: &Path,
    env_ov: &Value,
    search_dirs: &[PathBuf],
) -> Option<Vec<String>> {
    let mut candidates = Vec::with_capacity(3 + fallbacks.len());
    if let Some(tp_map) = env_ov.get("tool_paths").and_then(|v| v.as_object()) {
        for key in [provider_id, command] {
            if let Some(custom_path) = tp_map
                .get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                candidates.push(expand_vars(custom_path, data_dir));
            }
        }
    }
    candidates.push(expand_vars(command, data_dir));
    for fb in fallbacks {
        candidates.push(expand_vars(fb, data_dir));
    }

    let mut found: Option<PathBuf> = None;
    for cand in candidates {
        if let Some(p) = which_command(&cand)
            .or_else(|| find_executable_in_dirs(&cand, search_dirs))
        {
            found = Some(p);
            break;
        }
    }
    let resolved_path = found?;
    let expanded_args: Vec<String> = args.iter().map(|a| expand_vars(a, data_dir)).collect();

    if cfg!(target_os = "windows") {
        let ext = resolved_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();
        if ext == "cmd" || ext == "bat" {
            if let Some(mut unwrapped) = unwrap_windows_cmd_shim_with_dirs(&resolved_path, search_dirs) {
                unwrapped.extend(expanded_args);
                return Some(unwrapped);
            }
            let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
            let mut argv = vec![
                comspec,
                "/c".to_string(),
                resolved_path.to_string_lossy().to_string(),
            ];
            argv.extend(expanded_args);
            return Some(argv);
        }
    }

    let mut argv = vec![resolved_path.to_string_lossy().to_string()];
    argv.extend(expanded_args);
    Some(argv)
}

#[allow(dead_code)]
fn resolve_argv(
    provider_id: &str,
    command: &str,
    fallbacks: &[String],
    args: &[String],
    data_dir: &Path,
) -> Option<Vec<String>> {
    let env_ov = load_env_overrides(data_dir);
    let (search_dirs, _) = augmented_search_dirs(data_dir);
    resolve_argv_with_env(
        provider_id,
        command,
        fallbacks,
        args,
        data_dir,
        &env_ov,
        &search_dirs,
    )
}

fn glob_match_case_sensitive(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut match_ti = 0usize;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            pi += 1;
            match_ti = ti;
        } else if let Some(sp) = star {
            pi = sp + 1;
            match_ti += 1;
            ti = match_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Extracts matching top-level YAML sequence blocks (`- id: ...`) into a headless patch overlay.
/// Mirrors `runtime/supervisor.py::build_yaml_patch_overlay` with exact `# overlay-fp:` caching.
pub fn build_yaml_patch_overlay(
    source_path: &Path,
    include_id_patterns: &[String],
    out_path: &Path,
    default_target: Option<(&str, &str)>,
) -> Option<PathBuf> {
    if !source_path.is_file() || include_id_patterns.is_empty() {
        return None;
    }
    let meta = fs::metadata(source_path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let size = meta.len();

    let from_id = default_target.map(|(f, _)| f.trim()).unwrap_or("");
    let target_id = default_target.map(|(_, t)| t.trim()).unwrap_or("");
    let fingerprint = format!(
        "# overlay-fp: mtime={} size={} ids={} map={}->{}",
        mtime_ns,
        size,
        include_id_patterns.join(","),
        from_id,
        target_id
    );

    if out_path.is_file() {
        if let Ok(existing) = fs::read_to_string(out_path) {
            if let Some(first) = existing.lines().next() {
                if first.trim_end_matches('\r') == fingerprint {
                    return Some(out_path.to_path_buf());
                }
            }
        }
    }

    let raw = fs::read_to_string(source_path).ok()?;
    let re_id = Regex::new(r##"^-\s+id:\s*['"]?([^'"#\r\n]+?)['"]?\s*(?:#.*)?$"##).ok()?;
    let re_kv = Regex::new(r##"^\s+([A-Za-z0-9_-]+):\s*['"]?([^'"#\r\n]+?)['"]?\s*(?:#.*)?$"##).ok()?;

    let mut blocks: Vec<(Option<String>, Vec<String>)> = Vec::new();
    let mut cur_id: Option<String> = None;
    let mut cur_lines: Vec<String> = Vec::new();

    let flush = |blocks: &mut Vec<(Option<String>, Vec<String>)>,
                 cur_id: &mut Option<String>,
                 cur_lines: &mut Vec<String>| {
        if !cur_lines.is_empty() {
            while let Some(last) = cur_lines.last() {
                if last.trim().is_empty() || last.starts_with('#') {
                    cur_lines.pop();
                } else {
                    break;
                }
            }
            if !cur_lines.is_empty() {
                blocks.push((cur_id.take(), std::mem::take(cur_lines)));
            }
        }
        *cur_id = None;
        cur_lines.clear();
    };

    for line in raw.lines() {
        if line.starts_with("- ") {
            flush(&mut blocks, &mut cur_id, &mut cur_lines);
            cur_id = re_id
                .captures(line)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().trim().to_string());
            cur_lines.push(line.to_string());
        } else if !cur_lines.is_empty() {
            cur_lines.push(line.to_string());
        }
    }
    flush(&mut blocks, &mut cur_id, &mut cur_lines);

    let selected: Vec<(String, Vec<String>)> = blocks
        .into_iter()
        .filter_map(|(bid_opt, blines)| {
            let bid = bid_opt?;
            if include_id_patterns
                .iter()
                .any(|pat| glob_match_case_sensitive(pat, &bid))
            {
                Some((bid, blines))
            } else {
                None
            }
        })
        .collect();

    if selected.is_empty() {
        return None;
    }

    let mut out_lines = vec![
        fingerprint,
        "# Auto-generated headless LLM patch overlay synced from profile config.".to_string(),
    ];
    let mut default_provider = String::new();
    let mut default_model = String::new();
    for (bid, blines) in &selected {
        out_lines.extend(blines.iter().cloned());
        if !from_id.is_empty() && bid == from_id {
            for bl in blines.iter().skip(1) {
                if let Some(caps) = re_kv.captures(bl) {
                    let key = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    let val = caps.get(2).map(|m| m.as_str().trim()).unwrap_or("");
                    if key == "provider" && default_provider.is_empty() {
                        default_provider = val.to_string();
                    } else if key == "model" && default_model.is_empty() {
                        default_model = val.to_string();
                    }
                }
            }
        }
    }

    if !target_id.is_empty() && (!default_provider.is_empty() || !default_model.is_empty()) {
        out_lines.push(format!("- id: {}", target_id));
        out_lines.push("  config:".to_string());
        if !default_provider.is_empty() {
            out_lines.push(format!(
                "    provider: {}",
                serde_json::to_string(&default_provider).unwrap_or_else(|_| format!("\"{}\"", default_provider))
            ));
        }
        if !default_model.is_empty() {
            out_lines.push(format!(
                "    model: {}",
                serde_json::to_string(&default_model).unwrap_or_else(|_| format!("\"{}\"", default_model))
            ));
        }
    }

    if let Some(parent) = out_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut content = out_lines.join("\n");
    content.push('\n');
    fs::write(out_path, content).ok()?;
    Some(out_path.to_path_buf())
}

fn custom_providers_file(data_dir: &Path) -> PathBuf {
    data_dir.join("registry").join("custom_providers.json")
}

fn load_custom_providers_doc(data_dir: &Path) -> (Map<String, Value>, HashSet<String>) {
    let path = custom_providers_file(data_dir);
    let Ok(text) = fs::read_to_string(&path) else {
        return (Map::new(), HashSet::new());
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return (Map::new(), HashSet::new());
    };
    let map = parsed
        .get("providers")
        .or_else(|| parsed.get("acp_providers"))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let deleted: HashSet<String> = parsed
        .get("deleted_builtins")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    (map, deleted)
}

fn save_custom_providers_doc(
    data_dir: &Path,
    providers: &Map<String, Value>,
    deleted_builtins: &HashSet<String>,
) -> Result<(), AcpProviderError> {
    let path = custom_providers_file(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            AcpProviderError::bad_request(format!("创建 registry 目录失败: {}", e))
        })?;
    }
    let mut del_sorted: Vec<String> = deleted_builtins.iter().cloned().collect();
    del_sorted.sort();
    let payload = json!({
        "providers": Value::Object(providers.clone()),
        "deleted_builtins": del_sorted,
    });
    let pretty = serde_json::to_string_pretty(&payload).map_err(|e| {
        AcpProviderError::bad_request(format!("序列化自定义引擎配置失败: {}", e))
    })?;
    fs::write(&path, pretty).map_err(|e| {
        AcpProviderError::bad_request(format!("写入 custom_providers.json 失败: {}", e))
    })?;
    invalidate_providers_cache(Some(data_dir));
    Ok(())
}

fn read_builtin_provider_ids(data_dir: &Path) -> HashSet<String> {
    let reg_dir = data_dir.join("registry");
    let mut ids = HashSet::new();
    let mut saw_any_file = false;
    for filename in ["harnesses.json", "local.overrides.json"] {
        let path = reg_dir.join(filename);
        if path.is_file() {
            saw_any_file = true;
        }
        if let Ok(text) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                if let Some(obj) = parsed.get("acp_providers").and_then(|v| v.as_object()) {
                    for k in obj.keys() {
                        ids.insert(k.clone());
                    }
                }
            }
        }
    }
    if !saw_any_file {
        if let Some(obj) = default_harnesses_registry_json()
            .get("acp_providers")
            .and_then(|v| v.as_object())
        {
            for k in obj.keys() {
                ids.insert(k.clone());
            }
        }
    }
    ids
}

fn validate_provider_id(raw: &str) -> Result<String, AcpProviderError> {
    let pid = raw.trim();
    if pid.is_empty() || pid.len() > 64 {
        return Err(AcpProviderError::bad_request(
            "引擎 ID 不能为空且长度不能超过 64 个字符",
        ));
    }
    if !pid
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(AcpProviderError::bad_request(
            "引擎 ID 仅允许英文字母、数字、连字符(-)、下划线(_)或点(.)",
        ));
    }
    Ok(pid.to_string())
}

fn sanitize_provider_icon(raw: Option<&str>) -> Result<Option<String>, AcpProviderError> {
    let Some(val) = raw else {
        return Ok(None);
    };
    let clean = val.trim();
    if clean.is_empty() {
        return Ok(None);
    }
    if clean.len() > 24_576 {
        return Err(AcpProviderError::bad_request("自定义引擎图标体积不能超过 24KB"));
    }
    let lower = clean.to_ascii_lowercase();
    if lower.starts_with("data:") {
        let allowed_raster = lower.starts_with("data:image/png;base64,")
            || lower.starts_with("data:image/webp;base64,")
            || lower.starts_with("data:image/jpeg;base64,")
            || lower.starts_with("data:image/gif;base64,")
            || lower.starts_with("data:image/x-icon;base64,");
        if !allowed_raster {
            return Err(AcpProviderError::bad_request(
                "自定义图片图标仅支持本地 PNG / WebP / JPEG / GIF / ICO 光栅格式（禁止 SVG 与外部 URL）",
            ));
        }
        return Ok(Some(clean.to_string()));
    }
    if lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("javascript:")
        || lower.contains('<')
        || lower.contains('>')
    {
        return Err(AcpProviderError::bad_request("引擎图标不支持外部 URL 或内联 HTML/SVG"));
    }
    Ok(Some(clean.to_string()))
}

fn input_to_provider_value(input: &AcpProviderUpsertInput) -> Result<Value, AcpProviderError> {
    let pid = validate_provider_id(&input.provider_id)?;
    let transport = match input.transport.trim().to_lowercase().as_str() {
        "" | "acp" => "acp".to_string(),
        "cli" => "cli".to_string(),
        other => {
            return Err(AcpProviderError::bad_request(format!(
                "不支持的连接模式 '{}', 仅支持 'acp' 或 'cli'",
                other
            )));
        }
    };
    let command = input.command.trim().to_string();
    if command.is_empty() && pid != "mock-acp" {
        return Err(AcpProviderError::bad_request("启动命令（command）不能为空"));
    }
    let prompt_mode = match input.prompt_mode.trim().to_lowercase().as_str() {
        "" | "auto" => "auto".to_string(),
        "arg" => "arg".to_string(),
        "stdin" => "stdin".to_string(),
        other => {
            return Err(AcpProviderError::bad_request(format!(
                "不支持的提示词传递模式 '{}', 仅支持 auto / arg / stdin",
                other
            )));
        }
    };
    let output_format = match input.output_format.trim().to_lowercase().as_str() {
        "" | "text" => "text".to_string(),
        "stream_json" | "stream-json" => "stream_json".to_string(),
        other => {
            return Err(AcpProviderError::bad_request(format!(
                "不支持的输出格式 '{}', 仅支持 text / stream_json",
                other
            )));
        }
    };
    let label = if input.label.trim().is_empty() {
        pid.clone()
    } else {
        input.label.trim().to_string()
    };
    let models: Vec<String> = input
        .models
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let default_model = input
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| models.first().cloned());
    let model_flag = input
        .model_flag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let icon = sanitize_provider_icon(input.icon.as_deref())?;

    let mut obj = Map::new();
    obj.insert("enabled".to_string(), json!(input.enabled));
    obj.insert("transport".to_string(), json!(transport));
    obj.insert("label".to_string(), json!(label));
    obj.insert(
        "icon".to_string(),
        icon.map(Value::String).unwrap_or(Value::Null),
    );
    obj.insert("description".to_string(), json!(input.description.trim()));
    obj.insert("command".to_string(), json!(command));
    if !input.fallback_commands.is_empty() {
        obj.insert("fallback_commands".to_string(), json!(input.fallback_commands));
    }
    obj.insert("args".to_string(), json!(input.args));
    if !input.triage_extra_args.is_empty() {
        obj.insert("triage_extra_args".to_string(), json!(input.triage_extra_args));
    }
    obj.insert("env".to_string(), json!(input.env));
    obj.insert(
        "multiplex".to_string(),
        json!(if transport == "cli" { false } else { input.multiplex }),
    );
    obj.insert(
        "pass_mcp_servers".to_string(),
        json!(if transport == "cli" { false } else { input.pass_mcp_servers }),
    );
    obj.insert("prompt_mode".to_string(), json!(prompt_mode));
    obj.insert("output_format".to_string(), json!(output_format));
    if let Some(mf) = model_flag {
        obj.insert("model_flag".to_string(), json!(mf));
    }
    if !models.is_empty() {
        obj.insert("models".to_string(), json!(models));
    }
    if let Some(dm) = default_model {
        obj.insert("default_model".to_string(), json!(dm));
    }
    obj.insert("multi_turn_history".to_string(), json!(input.multi_turn_history));
    if !input.version_args.is_empty() {
        obj.insert("version_args".to_string(), json!(input.version_args));
    }
    obj.insert(
        "startup_timeout_sec".to_string(),
        json!(input.startup_timeout_sec.clamp(5, 120)),
    );
    Ok(Value::Object(obj))
}

/// Creates or updates an ACP or Direct CLI provider binding inside `registry/custom_providers.json`.
pub fn upsert_provider(data_dir: &Path, input: AcpProviderUpsertInput) -> Result<Value, AcpProviderError> {
    let pid = validate_provider_id(&input.provider_id)?;
    let entry = input_to_provider_value(&input)?;
    let (mut custom_map, mut deleted) = load_custom_providers_doc(data_dir);
    deleted.remove(&pid);
    custom_map.insert(pid.clone(), entry);
    save_custom_providers_doc(data_dir, &custom_map, &deleted)?;
    Ok(list_providers_json(data_dir))
}

/// Partially updates an existing ACP or Direct CLI provider (e.g., quick enable/disable toggle).
pub fn patch_provider(
    data_dir: &Path,
    provider_id: &str,
    patch: AcpProviderPatchInput,
) -> Result<Value, AcpProviderError> {
    let pid = validate_provider_id(provider_id)?;
    let existing = load_providers(data_dir)
        .into_iter()
        .find(|p| p.provider_id == pid)
        .ok_or_else(|| AcpProviderError::not_found(format!("未找到引擎: {}", pid)))?;

    let (mut custom_map, mut deleted) = load_custom_providers_doc(data_dir);
    deleted.remove(&pid);

    let mut obj = custom_map
        .get(&pid)
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_else(|| {
            let mut m = Map::new();
            m.insert("enabled".to_string(), json!(existing.enabled));
            m.insert("transport".to_string(), json!(existing.transport));
            m.insert("label".to_string(), json!(existing.label));
            if let Some(ic) = &existing.icon {
                m.insert("icon".to_string(), json!(ic));
            }
            m.insert("description".to_string(), json!(existing.description));
            m.insert("command".to_string(), json!(existing.command));
            if !existing.fallback_commands.is_empty() {
                m.insert("fallback_commands".to_string(), json!(existing.fallback_commands));
            }
            m.insert("args".to_string(), json!(existing.args));
            if !existing.triage_extra_args.is_empty() {
                m.insert("triage_extra_args".to_string(), json!(existing.triage_extra_args));
            }
            m.insert("env".to_string(), json!(existing.env));
            m.insert("multiplex".to_string(), json!(existing.multiplex));
            m.insert("pass_mcp_servers".to_string(), json!(existing.pass_mcp_servers));
            m.insert("prompt_mode".to_string(), json!(existing.prompt_mode));
            m.insert("output_format".to_string(), json!(existing.output_format));
            if let Some(mf) = &existing.model_flag {
                m.insert("model_flag".to_string(), json!(mf));
            }
            if !existing.models.is_empty() {
                m.insert("models".to_string(), json!(existing.models));
            }
            if let Some(dm) = &existing.default_model {
                m.insert("default_model".to_string(), json!(dm));
            }
            m.insert("multi_turn_history".to_string(), json!(existing.multi_turn_history));
            if !existing.version_args.is_empty() {
                m.insert("version_args".to_string(), json!(existing.version_args));
            }
            m.insert("startup_timeout_sec".to_string(), json!(existing.startup_timeout_sec));
            m
        });

    if let Some(en) = patch.enabled {
        obj.insert("enabled".to_string(), json!(en));
    }
    if let Some(lb) = patch.label {
        obj.insert("label".to_string(), json!(lb.trim()));
    }
    if let Some(raw_ic) = patch.icon {
        let ic = sanitize_provider_icon(Some(&raw_ic))?;
        obj.insert("icon".to_string(), ic.map(Value::String).unwrap_or(Value::Null));
    }
    if let Some(desc) = patch.description {
        obj.insert("description".to_string(), json!(desc.trim()));
    }
    if let Some(cmd) = patch.command {
        if cmd.trim().is_empty() && pid != "mock-acp" {
            return Err(AcpProviderError::bad_request("启动命令（command）不能为空"));
        }
        obj.insert("command".to_string(), json!(cmd.trim()));
    }
    if let Some(args) = patch.args {
        obj.insert("args".to_string(), json!(args));
    }
    if let Some(env) = patch.env {
        obj.insert("env".to_string(), json!(env));
    }

    custom_map.insert(pid, Value::Object(obj));
    save_custom_providers_doc(data_dir, &custom_map, &deleted)?;
    Ok(list_providers_json(data_dir))
}

/// Deletes a custom provider, or resets an overridden builtin provider back to its default.
pub fn delete_provider(data_dir: &Path, provider_id: &str) -> Result<Value, AcpProviderError> {
    let pid = validate_provider_id(provider_id)?;
    let builtin_ids = read_builtin_provider_ids(data_dir);
    let (mut custom_map, mut deleted) = load_custom_providers_doc(data_dir);

    let was_in_custom = custom_map.remove(&pid).is_some();
    if builtin_ids.contains(&pid) {
        if !was_in_custom {
            return Err(AcpProviderError::bad_request(format!(
                "内置引擎 '{}' 不能直接删除，可使用启用开关停用或覆盖其配置",
                pid
            )));
        }
        // Removed custom override -> cleanly reverts builtin back to defaults
        deleted.remove(&pid);
    } else if !was_in_custom {
        return Err(AcpProviderError::not_found(format!(
            "未找到自定义引擎: {}",
            pid
        )));
    }

    save_custom_providers_doc(data_dir, &custom_map, &deleted)?;
    Ok(list_providers_json(data_dir))
}

const PROVIDERS_CACHE_TTL: Duration = Duration::from_secs(300);
const PROVIDERS_CACHE_MAX_ENTRIES: usize = 32;

struct ProvidersCacheEntry {
    fingerprint: u64,
    cached_at: Instant,
    providers: Vec<ResolvedAcpProvider>,
}

fn providers_cache() -> &'static StdMutex<HashMap<PathBuf, ProvidersCacheEntry>> {
    static CACHE: OnceLock<StdMutex<HashMap<PathBuf, ProvidersCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn model_options_cache() -> &'static StdMutex<HashMap<String, Value>> {
    static CACHE: OnceLock<StdMutex<HashMap<String, Value>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn effort_options_cache() -> &'static StdMutex<HashMap<String, Value>> {
    static CACHE: OnceLock<StdMutex<HashMap<String, Value>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

pub fn record_provider_model_option(provider_id: &str, opt: Value) {
    let pid = provider_id.trim();
    if pid.is_empty() {
        return;
    }
    let has_choices = opt
        .get("options")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if !has_choices {
        return;
    }
    if let Ok(mut guard) = model_options_cache().lock() {
        if guard.len() >= 64 && !guard.contains_key(pid) {
            guard.clear();
        }
        guard.insert(pid.to_string(), opt);
    }
}

pub fn get_cached_provider_model_option(provider_id: &str) -> Option<Value> {
    let pid = provider_id.trim();
    model_options_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(pid).cloned())
}

pub fn record_provider_effort_option(provider_id: &str, opt: Value) {
    let pid = provider_id.trim();
    if pid.is_empty() {
        return;
    }
    let has_choices = opt
        .get("options")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if !has_choices {
        return;
    }
    if let Ok(mut guard) = effort_options_cache().lock() {
        if guard.len() >= 64 && !guard.contains_key(pid) {
            guard.clear();
        }
        guard.insert(pid.to_string(), opt);
    }
}

pub fn get_cached_provider_effort_option(provider_id: &str) -> Option<Value> {
    let pid = provider_id.trim();
    effort_options_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(pid).cloned())
}

fn compute_providers_fingerprint(data_dir: &Path) -> u64 {
    let mut hasher = DefaultHasher::new();
    let reg_dir = data_dir.join("registry");
    let tracked = [
        reg_dir.join("harnesses.json"),
        reg_dir.join("local.overrides.json"),
        custom_providers_file(data_dir),
        data_dir.join("env_overrides.json"),
    ];
    for path in &tracked {
        match fs::read(path) {
            Ok(bytes) => {
                1u8.hash(&mut hasher);
                bytes.hash(&mut hasher);
            }
            Err(_) => {
                0u8.hash(&mut hasher);
            }
        }
    }
    std::env::var("PATH").unwrap_or_default().hash(&mut hasher);
    hasher.finish()
}

pub fn invalidate_providers_cache(data_dir: Option<&Path>) {
    if let Ok(mut guard) = providers_cache().lock() {
        if let Some(dir) = data_dir {
            guard.remove(dir);
        } else {
            guard.clear();
        }
    }
    crate::auth::invalidate_auth_cache(data_dir);
}

pub fn load_providers(data_dir: &Path) -> Vec<ResolvedAcpProvider> {
    let fp = compute_providers_fingerprint(data_dir);
    if let Ok(guard) = providers_cache().lock() {
        if let Some(entry) = guard.get(data_dir) {
            if entry.fingerprint == fp && entry.cached_at.elapsed() < PROVIDERS_CACHE_TTL {
                return entry.providers.clone();
            }
        }
    }

    let reg_dir = data_dir.join("registry");
    let mut merged: HashMap<String, Map<String, Value>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut builtin_ids: HashSet<String> = HashSet::new();
    let mut custom_ids: HashSet<String> = HashSet::new();

    let harnesses_exists = reg_dir.join("harnesses.json").is_file();
    let overrides_exists = reg_dir.join("local.overrides.json").is_file();
    let custom_exists = custom_providers_file(data_dir).is_file();

    fn merge_provider_map(
        obj: &Map<String, Value>,
        mark_builtin: bool,
        mark_custom: bool,
        merged: &mut HashMap<String, Map<String, Value>>,
        order: &mut Vec<String>,
        builtin_ids: &mut HashSet<String>,
        custom_ids: &mut HashSet<String>,
    ) {
        for (pid, val) in obj {
            let Some(pobj) = val.as_object() else {
                continue;
            };
            if mark_builtin {
                builtin_ids.insert(pid.clone());
            }
            if mark_custom {
                custom_ids.insert(pid.clone());
            }
            if let Some(existing) = merged.get_mut(pid) {
                for (k, v) in pobj {
                    existing.insert(k.clone(), v.clone());
                }
            } else {
                order.push(pid.clone());
                merged.insert(pid.clone(), pobj.clone());
            }
        }
    }

    if !harnesses_exists && !overrides_exists && !custom_exists {
        if let Some(obj) = default_harnesses_registry_json()
            .get("acp_providers")
            .and_then(|v| v.as_object())
        {
            merge_provider_map(
                obj,
                true,
                false,
                &mut merged,
                &mut order,
                &mut builtin_ids,
                &mut custom_ids,
            );
        }
    } else {
        for filename in ["harnesses.json", "local.overrides.json"] {
            let path = reg_dir.join(filename);
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if let Some(obj) = parsed.get("acp_providers").and_then(|v| v.as_object()) {
                merge_provider_map(
                    obj,
                    true,
                    false,
                    &mut merged,
                    &mut order,
                    &mut builtin_ids,
                    &mut custom_ids,
                );
            }
        }
        let (custom_map, deleted_builtins) = load_custom_providers_doc(data_dir);
        for del in &deleted_builtins {
            merged.remove(del);
            order.retain(|x| x != del);
        }
        merge_provider_map(
            &custom_map,
            false,
            true,
            &mut merged,
            &mut order,
            &mut builtin_ids,
            &mut custom_ids,
        );
    }

    let env_ov = load_env_overrides(data_dir);
    let (search_dirs, _) = augmented_search_dirs(data_dir);

    let mut out = Vec::with_capacity(order.len());
    for pid in order {
        let Some(cfg) = merged.get(&pid) else {
            continue;
        };
        let enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let transport = cfg
            .get("transport")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .filter(|s| s == "acp" || s == "cli")
            .unwrap_or_else(|| "acp".to_string());
        let label = cfg
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or(&pid)
            .to_string();
        let icon = cfg
            .get("icon")
            .and_then(|v| v.as_str())
            .and_then(|s| sanitize_provider_icon(Some(s)).ok().flatten());
        let description = cfg
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let command = cfg
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let fallbacks: Vec<String> = cfg
            .get("fallback_commands")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let args: Vec<String> = cfg
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let triage_extra_args: Vec<String> = cfg
            .get("triage_extra_args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let mut env = HashMap::new();
        if let Some(eobj) = cfg.get("env").and_then(|v| v.as_object()) {
            for (k, v) in eobj {
                if let Some(s) = v.as_str() {
                    env.insert(k.clone(), expand_vars(s, data_dir));
                }
            }
        }
        let is_builtin_mock = pid == "mock-acp" && transport == "acp";
        let multiplex = if transport == "cli" {
            false
        } else {
            cfg.get("multiplex")
                .and_then(|v| v.as_bool())
                .unwrap_or(is_builtin_mock)
        };
        let pass_mcp_servers = if transport == "cli" {
            false
        } else {
            cfg.get("pass_mcp_servers")
                .and_then(|v| v.as_bool())
                .unwrap_or(!is_builtin_mock)
        };
        let prompt_mode = cfg
            .get("prompt_mode")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .filter(|s| matches!(s.as_str(), "auto" | "arg" | "stdin"))
            .unwrap_or_else(|| "auto".to_string());
        let output_format = cfg
            .get("output_format")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_lowercase())
            .map(|s| if s == "stream-json" { "stream_json".to_string() } else { s })
            .filter(|s| matches!(s.as_str(), "text" | "stream_json"))
            .unwrap_or_else(|| "text".to_string());
        let model_flag = cfg
            .get("model_flag")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let models: Vec<String> = cfg
            .get("models")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let default_model = cfg
            .get("default_model")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| models.first().cloned());
        let multi_turn_history = cfg
            .get("multi_turn_history")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let version_args: Vec<String> = cfg
            .get("version_args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let source = if custom_ids.contains(&pid) {
            if builtin_ids.contains(&pid) {
                "override".to_string()
            } else {
                "custom".to_string()
            }
        } else {
            "builtin".to_string()
        };
        let patch_overlay_source = cfg
            .get("patch_overlay_source")
            .and_then(|v| v.as_str())
            .map(|s| expand_vars(s, data_dir))
            .filter(|s| !s.trim().is_empty());
        let patch_overlay_ids: Vec<String> = cfg
            .get("patch_overlay_ids")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let patch_overlay_flag = cfg
            .get("patch_overlay_flag")
            .and_then(|v| v.as_str())
            .map(String::from)
            .filter(|s| !s.trim().is_empty());
        let patch_overlay_default_target = cfg
            .get("patch_overlay_default_target")
            .and_then(|v| v.as_object())
            .and_then(|obj| {
                let from_id = obj.get("from_id").and_then(|v| v.as_str())?;
                let target_id = obj.get("target_id").and_then(|v| v.as_str())?;
                Some((from_id.to_string(), target_id.to_string()))
            });
        let startup_timeout_sec = cfg
            .get("startup_timeout_sec")
            .and_then(|v| v.as_u64())
            .unwrap_or(20);
        let resolved_argv = if enabled {
            if is_builtin_mock {
                resolve_argv_with_env(&pid, &command, &fallbacks, &args, data_dir, &env_ov, &search_dirs)
                    .or_else(|| Some(vec!["builtin:mock-acp".to_string()]))
            } else {
                resolve_argv_with_env(&pid, &command, &fallbacks, &args, data_dir, &env_ov, &search_dirs)
            }
        } else {
            None
        };

        out.push(ResolvedAcpProvider {
            provider_id: pid,
            label,
            icon,
            description,
            enabled,
            transport,
            command,
            fallback_commands: fallbacks,
            args,
            triage_extra_args,
            env,
            resolved_argv,
            multiplex,
            pass_mcp_servers,
            patch_overlay_source,
            patch_overlay_ids,
            patch_overlay_flag,
            patch_overlay_default_target,
            prompt_mode,
            output_format,
            model_flag,
            models,
            default_model,
            multi_turn_history,
            version_args,
            source,
            is_builtin_mock,
            startup_timeout_sec,
        });
    }

    if let Ok(mut guard) = providers_cache().lock() {
        if guard.len() >= PROVIDERS_CACHE_MAX_ENTRIES && !guard.contains_key(data_dir) {
            guard.clear();
        }
        guard.insert(
            data_dir.to_path_buf(),
            ProvidersCacheEntry {
                fingerprint: fp,
                cached_at: Instant::now(),
                providers: out.clone(),
            },
        );
    }
    out
}

pub fn list_providers_json(data_dir: &Path) -> Value {
    let items: Vec<Value> = load_providers(data_dir)
        .into_iter()
        .map(|p| {
            let available = p.enabled && (p.is_builtin_mock || p.resolved_argv.is_some());
            json!({
                "id": p.provider_id,
                "provider_id": p.provider_id,
                "label": p.label,
                "icon": p.icon,
                "description": p.description,
                "enabled": p.enabled,
                "available": available,
                "transport": p.transport,
                "multiplex": p.multiplex,
                "pass_mcp_servers": p.pass_mcp_servers,
                "command": p.command,
                "fallback_commands": p.fallback_commands,
                "args": p.args,
                "triage_extra_args": p.triage_extra_args,
                "env": p.env,
                "prompt_mode": p.prompt_mode,
                "output_format": p.output_format,
                "model_flag": p.model_flag,
                "models": p.models,
                "default_model": p.default_model,
                "multi_turn_history": p.multi_turn_history,
                "version_args": p.version_args,
                "startup_timeout_sec": p.startup_timeout_sec,
                "source": p.source,
                "resolved_argv": p.resolved_argv.unwrap_or_default(),
                "builtin_mock": p.is_builtin_mock,
                "engine": "rust-native",
            })
        })
        .collect();
    json!({ "providers": items, "_engine": "rust-native" })
}

fn spawn_acp_command(
    argv: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
) -> Result<Child, String> {
    if argv.is_empty() {
        return Err("empty argv".to_string());
    }
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let explicit_keys: std::collections::HashSet<String> = env.keys().cloned().collect();
    if env.get("ORLO_SANDBOX_SCRUB_ENV").map(|s| s.as_str()) == Some("1") {
        let _ = crate::process_guard::apply_sandbox_env(&mut cmd, &explicit_keys);
    }
    cmd.envs(env);

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().map_err(|e| format!("spawn failed: {}", e))
}

/// Full bidirectional ACP v1 NDJSON JSON-RPC 2.0 client (subprocess stdio OR in-process duplex).
pub struct AcpClient {
    writer: Arc<Mutex<Option<Box<dyn AsyncWrite + Unpin + Send>>>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, AcpError>>>>>,
    next_id: AtomicU64,
    is_running_flag: Arc<AtomicBool>,
    closed_flag: Arc<AtomicBool>,
    exit_code: Arc<Mutex<Option<i32>>>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    agent_info: Arc<Mutex<Value>>,
    agent_caps: Arc<Mutex<Value>>,
    child: Arc<Mutex<Option<Child>>>,
    reader_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    stderr_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    mock_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl AcpClient {
    fn from_streams<R, W>(
        reader: R,
        writer: W,
        child: Option<Child>,
        stderr_opt: Option<tokio::process::ChildStderr>,
        mock_task: Option<tokio::task::JoinHandle<()>>,
        on_notification: Option<NotificationHandler>,
        on_request: Option<RequestHandler>,
        on_exit: Option<ExitHandler>,
    ) -> Arc<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let writer_arc: Arc<Mutex<Option<Box<dyn AsyncWrite + Unpin + Send>>>> =
            Arc::new(Mutex::new(Some(Box::new(writer))));
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, AcpError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let is_running_flag = Arc::new(AtomicBool::new(true));
        let closed_flag = Arc::new(AtomicBool::new(false));
        let exit_code: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));
        let stderr_tail: Arc<Mutex<VecDeque<String>>> =
            Arc::new(Mutex::new(VecDeque::with_capacity(40)));
        let child_arc = Arc::new(Mutex::new(child));

        let stderr_task = stderr_opt.map(|err_pipe| {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut err_lines = BufReader::new(err_pipe).lines();
                while let Ok(Some(line)) = err_lines.next_line().await {
                    let trimmed = line.trim_end();
                    if !trimmed.is_empty() {
                        let mut g = tail.lock().await;
                        if g.len() >= 40 {
                            g.pop_front();
                        }
                        g.push_back(trimmed.to_string());
                    }
                }
            })
        });

        let r_writer = Arc::clone(&writer_arc);
        let r_pending = Arc::clone(&pending);
        let r_running = Arc::clone(&is_running_flag);
        let r_closed = Arc::clone(&closed_flag);
        let r_exit_code = Arc::clone(&exit_code);
        let r_stderr = Arc::clone(&stderr_tail);
        let r_child = Arc::clone(&child_arc);

        let reader_task = tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(raw)) = lines.next_line().await {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    let mut g = r_stderr.lock().await;
                    if g.len() >= 40 {
                        g.pop_front();
                    }
                    g.push_back(format!(
                        "[non-json stdout] {}",
                        trimmed.chars().take(200).collect::<String>()
                    ));
                    continue;
                };
                if !msg.is_object() {
                    continue;
                }

                let has_id = msg.get("id").map(|v| !v.is_null()).unwrap_or(false);
                let method = msg.get("method").and_then(|v| v.as_str()).map(String::from);

                // 1. Response to client->agent request
                if has_id && method.is_none() {
                    if let Some(req_id) = msg.get("id").and_then(|v| v.as_u64()) {
                        let tx = {
                            let mut g = r_pending.lock().await;
                            g.remove(&req_id)
                        };
                        if let Some(tx) = tx {
                            if let Some(err) = msg.get("error").filter(|e| !e.is_null()) {
                                let code = err
                                    .get("code")
                                    .and_then(|c| c.as_i64())
                                    .unwrap_or(-32000);
                                let message = err
                                    .get("message")
                                    .and_then(|m| m.as_str())
                                    .unwrap_or("Unknown ACP error");
                                let _ = tx.send(Err(AcpError::new(
                                    format!("acp_rpc_{}", code),
                                    format!("ACP RPC error ({}): {}", code, message),
                                    "",
                                    None,
                                )));
                            } else {
                                let res = msg.get("result").cloned().unwrap_or(Value::Null);
                                let _ = tx.send(Ok(res));
                            }
                        }
                    }
                    continue;
                }

                match (has_id, method) {
                    // 2. Inbound agent->client request (spawned so waiting for human approval never blocks stdout)
                    (true, Some(m)) => {
                        let req_id_val = msg.get("id").cloned().unwrap_or(Value::Null);
                        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                        let wr = Arc::clone(&r_writer);
                        let handler_opt = on_request.clone();
                        tokio::spawn(async move {
                            let reply = match handler_opt {
                                Some(h) => match h(m, params).await {
                                    Ok(res) => json!({
                                        "jsonrpc": "2.0",
                                        "id": req_id_val,
                                        "result": res
                                    }),
                                    Err(err_msg) => json!({
                                        "jsonrpc": "2.0",
                                        "id": req_id_val,
                                        "error": { "code": -32000, "message": err_msg }
                                    }),
                                },
                                None => json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id_val,
                                    "error": { "code": -32601, "message": format!("Client does not implement {}", m) }
                                }),
                            };
                            let mut g = wr.lock().await;
                            if let Some(w) = g.as_mut() {
                                let line = format!("{}\n", reply);
                                let _ = w.write_all(line.as_bytes()).await;
                                let _ = w.flush().await;
                            }
                        });
                    }
                    // 3. Notification (session/update)
                    (false, Some(m)) => {
                        if let Some(ref nh) = on_notification {
                            let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                            nh(m, params).await;
                        }
                    }
                    _ => {}
                }
            }

            // Stream ended: mark exited, wait briefly for rc, fail all pending RPCs
            r_running.store(false, Ordering::SeqCst);
            let mut rc: Option<i32> = None;
            {
                let mut cg = r_child.lock().await;
                if let Some(ch) = cg.as_mut() {
                    if let Ok(Some(status)) = ch.try_wait() {
                        rc = status.code();
                    } else if let Ok(Ok(status)) =
                        tokio::time::timeout(Duration::from_secs(1), ch.wait()).await
                    {
                        rc = status.code();
                    }
                }
            }
            *r_exit_code.lock().await = rc;
            let tail_text = {
                let g = r_stderr.lock().await;
                g.iter().cloned().collect::<Vec<_>>().join("\n")
            };
            let err_msg = if tail_text.is_empty() {
                format!("ACP subprocess exited (rc={:?})", rc)
            } else {
                let suffix: String = tail_text
                    .chars()
                    .rev()
                    .take(400)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                format!("ACP subprocess exited (rc={:?}): {}", rc, suffix)
            };
            {
                let mut pg = r_pending.lock().await;
                for (_, tx) in pg.drain() {
                    let _ = tx.send(Err(AcpError::new(
                        "acp_process_exited",
                        err_msg.clone(),
                        tail_text.clone(),
                        rc,
                    )));
                }
            }
            if !r_closed.load(Ordering::SeqCst) {
                if let Some(eh) = on_exit {
                    eh(rc, tail_text).await;
                }
            }
        });

        Arc::new(Self {
            writer: writer_arc,
            pending,
            next_id: AtomicU64::new(1),
            is_running_flag,
            closed_flag,
            exit_code,
            stderr_tail,
            agent_info: Arc::new(Mutex::new(json!({}))),
            agent_caps: Arc::new(Mutex::new(json!({}))),
            child: child_arc,
            reader_task: Mutex::new(Some(reader_task)),
            stderr_task: Mutex::new(stderr_task),
            mock_task: Mutex::new(mock_task),
        })
    }

    pub fn start_subprocess(
        argv: &[String],
        cwd: &Path,
        env: &HashMap<String, String>,
        on_notification: Option<NotificationHandler>,
        on_request: Option<RequestHandler>,
        on_exit: Option<ExitHandler>,
    ) -> Result<Arc<Self>, AcpError> {
        let mut child = spawn_acp_command(argv, cwd, env)
            .map_err(|e| AcpError::new("acp_spawn_failed", e, "", None))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AcpError::simple("无法打开 ACP stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AcpError::simple("无法打开 ACP stdout"))?;
        let stderr = child.stderr.take();
        Ok(Self::from_streams(
            stdout,
            stdin,
            Some(child),
            stderr,
            None,
            on_notification,
            on_request,
            on_exit,
        ))
    }

    /// Launches the built-in Rust Mock ACP v1 server over in-process duplex pipes (zero Python).
    pub fn start_in_process_mock(
        on_notification: Option<NotificationHandler>,
        on_request: Option<RequestHandler>,
        on_exit: Option<ExitHandler>,
    ) -> Arc<Self> {
        let (client_io, server_io) = tokio::io::duplex(65536);
        let (client_read, client_write) = tokio::io::split(client_io);
        let (server_read, server_write) = tokio::io::split(server_io);
        let mock_task = tokio::spawn(async move {
            mock_acp::serve_io(server_read, server_write).await;
        });
        Self::from_streams(
            client_read,
            client_write,
            None,
            None,
            Some(mock_task),
            on_notification,
            on_request,
            on_exit,
        )
    }

    /// Launches an in-process ACP v1 bridge wrapping a Direct CLI (`transport = "cli"`) tool.
    pub fn start_cli_bridge(
        spec: ResolvedAcpProvider,
        data_dir: PathBuf,
        default_cwd: PathBuf,
        on_notification: Option<NotificationHandler>,
        on_request: Option<RequestHandler>,
        on_exit: Option<ExitHandler>,
    ) -> Arc<Self> {
        let (client_io, server_io) = tokio::io::duplex(65536);
        let (client_read, client_write) = tokio::io::split(client_io);
        let (server_read, server_write) = tokio::io::split(server_io);
        let bridge_task = tokio::spawn(async move {
            cli_bridge::serve_io(server_read, server_write, spec, data_dir, default_cwd).await;
        });
        Self::from_streams(
            client_read,
            client_write,
            None,
            None,
            Some(bridge_task),
            on_notification,
            on_request,
            on_exit,
        )
    }

    /// Unified factory starting either builtin mock, Direct CLI bridge, or standard ACP subprocess.
    pub fn start_for_provider(
        spec: &ResolvedAcpProvider,
        data_dir: &Path,
        cwd: &Path,
        supervision_mode: &str,
        on_notification: Option<NotificationHandler>,
        on_request: Option<RequestHandler>,
        on_exit: Option<ExitHandler>,
    ) -> Result<Arc<Self>, AcpError> {
        Self::start_for_provider_with_env(
            spec,
            data_dir,
            cwd,
            supervision_mode,
            None,
            on_notification,
            on_request,
            on_exit,
        )
    }

    /// Starts an ACP/CLI provider while merging optional per-host runtime environment variables
    /// (e.g. `ORLO_API_URL`, `ORLO_API_TOKEN`, `ORLO_ROOT`, and `WF_EXTRA_PATH_DIR`
    /// prepended to `PATH` so agents can invoke `wf browser ...` directly from shell tools).
    #[allow(clippy::too_many_arguments)]
    pub fn start_for_provider_with_env(
        spec: &ResolvedAcpProvider,
        data_dir: &Path,
        cwd: &Path,
        supervision_mode: &str,
        extra_env: Option<&HashMap<String, String>>,
        on_notification: Option<NotificationHandler>,
        on_request: Option<RequestHandler>,
        on_exit: Option<ExitHandler>,
    ) -> Result<Arc<Self>, AcpError> {
        if spec.is_builtin_mock {
            return Ok(Self::start_in_process_mock(on_notification, on_request, on_exit));
        }
        if spec.transport == "cli" {
            if spec.resolved_argv.is_none() {
                return Err(AcpError::new(
                    "cli_command_missing",
                    format!(
                        "CLI 引擎 '{}' 命令不可用: {}",
                        spec.provider_id, spec.command
                    ),
                    "",
                    None,
                ));
            }
            let mut merged_spec = spec.clone();
            if let Some(extras) = extra_env {
                for (k, v) in extras {
                    if k != "WF_EXTRA_PATH_DIR" && !k.trim().is_empty() {
                        merged_spec.env.insert(k.clone(), v.clone());
                    }
                }
            }
            return Ok(Self::start_cli_bridge(
                merged_spec,
                data_dir.to_path_buf(),
                cwd.to_path_buf(),
                on_notification,
                on_request,
                on_exit,
            ));
        }

        let Some(mut argv) = spec.resolved_argv.clone() else {
            return Err(AcpError::new(
                "acp_command_missing",
                format!(
                    "ACP provider '{}' command not available: {}",
                    spec.provider_id, spec.command
                ),
                "",
                None,
            ));
        };
        if supervision_mode == "triage" {
            for flag in &spec.triage_extra_args {
                if !argv.contains(flag) {
                    argv.push(flag.clone());
                }
            }
        }
        if let (Some(src), Some(flag)) = (
            spec.patch_overlay_source.as_deref(),
            spec.patch_overlay_flag.as_deref(),
        ) {
            let out = data_dir
                .join("runs")
                .join(format!("_{}_patch_overlay.yml", spec.provider_id));
            let dt = spec
                .patch_overlay_default_target
                .as_ref()
                .map(|(a, b)| (a.as_str(), b.as_str()));
            if let Some(ov_path) =
                build_yaml_patch_overlay(Path::new(src), &spec.patch_overlay_ids, &out, dt)
            {
                argv.push(flag.to_string());
                argv.push(norm_slash(&ov_path));
            }
        }
        let mut eff_env = spec.env.clone();
        let (search_dirs, _) = augmented_search_dirs(data_dir);
        if !search_dirs.is_empty() && !eff_env.contains_key("PATH") && !eff_env.contains_key("Path") {
            if let Ok(joined) = std::env::join_paths(&search_dirs) {
                eff_env.insert("PATH".to_string(), joined.to_string_lossy().to_string());
            }
        }
        if let Some(extras) = extra_env {
            let mut extra_path_dir: Option<PathBuf> = None;
            for (k, v) in extras {
                if k == "WF_EXTRA_PATH_DIR" {
                    let p = PathBuf::from(v);
                    if p.is_dir() {
                        extra_path_dir = Some(p);
                    }
                } else if !k.trim().is_empty() {
                    eff_env.insert(k.clone(), v.clone());
                }
            }
            if let Some(dir) = extra_path_dir {
                let mut parts: Vec<PathBuf> = vec![dir];
                if let Some(cur) = eff_env.get("PATH").or_else(|| eff_env.get("Path")) {
                    parts.extend(std::env::split_paths(cur));
                } else if let Some(cur) = std::env::var_os("PATH") {
                    parts.extend(std::env::split_paths(&cur));
                }
                if let Ok(joined) = std::env::join_paths(&parts) {
                    eff_env.insert("PATH".to_string(), joined.to_string_lossy().to_string());
                }
            }
        }
        Self::start_subprocess(&argv, cwd, &eff_env, on_notification, on_request, on_exit)
    }

    pub fn is_running(&self) -> bool {
        self.is_running_flag.load(Ordering::SeqCst) && !self.closed_flag.load(Ordering::SeqCst)
    }

    pub async fn exit_code(&self) -> Option<i32> {
        *self.exit_code.lock().await
    }

    pub async fn stderr_summary(&self) -> String {
        self.stderr_tail
            .lock()
            .await
            .iter()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub async fn agent_info(&self) -> Value {
        self.agent_info.lock().await.clone()
    }

    pub async fn supports_resume(&self) -> bool {
        self.agent_caps
            .lock()
            .await
            .get("sessionCapabilities")
            .and_then(|s| s.get("resume"))
            .is_some()
    }

    pub async fn supports_load(&self) -> bool {
        let caps = self.agent_caps.lock().await;
        caps.get("loadSession")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || caps
                .get("sessionCapabilities")
                .and_then(|s| s.get("load"))
                .is_some()
    }

    pub async fn supports_close(&self) -> bool {
        self.agent_caps
            .lock()
            .await
            .get("sessionCapabilities")
            .and_then(|s| s.get("close"))
            .is_some()
    }

    pub async fn supports_image(&self) -> bool {
        self.agent_caps
            .lock()
            .await
            .get("promptCapabilities")
            .and_then(|p| p.get("image"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    }

    async fn send_json(&self, payload: &Value) -> Result<(), AcpError> {
        if self.closed_flag.load(Ordering::SeqCst) {
            return Err(AcpError::simple("ACP transport is closed"));
        }
        let line = format!("{}\n", payload);
        let mut guard = self.writer.lock().await;
        let Some(w) = guard.as_mut() else {
            return Err(AcpError::simple("ACP transport is closed"));
        };
        w.write_all(line.as_bytes())
            .await
            .map_err(|e| AcpError::new("acp_write_failed", e.to_string(), "", None))?;
        w.flush()
            .await
            .map_err(|e| AcpError::new("acp_write_failed", e.to_string(), "", None))?;
        Ok(())
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), AcpError> {
        self.send_json(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        }))
        .await
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, AcpError> {
        if !self.is_running() {
            let tail = self.stderr_summary().await;
            let rc = self.exit_code().await;
            return Err(AcpError::new(
                "acp_not_running",
                format!("ACP process is not running (rc={:?})", rc),
                tail,
                rc,
            ));
        }

        let req_id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            self.pending.lock().await.insert(req_id, tx);
        }

        if let Err(e) = self
            .send_json(&json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": method,
                "params": params
            }))
            .await
        {
            self.pending.lock().await.remove(&req_id);
            return Err(e);
        }

        let waited = match timeout {
            Some(dur) => match tokio::time::timeout(dur, rx).await {
                Ok(r) => r,
                Err(_) => {
                    self.pending.lock().await.remove(&req_id);
                    let tail = self.stderr_summary().await;
                    let rc = self.exit_code().await;
                    return Err(AcpError::new(
                        "acp_timeout",
                        format!("ACP request '{}' timed out after {}s", method, dur.as_secs()),
                        tail,
                        rc,
                    ));
                }
            },
            None => rx.await,
        };

        match waited {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(mut err)) => {
                if err.stderr_tail.is_empty() {
                    err.stderr_tail = self.stderr_summary().await;
                }
                if err.exit_code.is_none() {
                    err.exit_code = self.exit_code().await;
                }
                Err(err)
            }
            Err(_) => Err(AcpError::new(
                "acp_channel_closed",
                format!("ACP request '{}' cancelled before response", method),
                self.stderr_summary().await,
                self.exit_code().await,
            )),
        }
    }

    pub async fn initialize(&self, timeout: Duration) -> Result<Value, AcpError> {
        let res = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": ACP_PROTOCOL_VERSION,
                    "clientCapabilities": {
                        "fs": { "readTextFile": true, "writeTextFile": true },
                        "terminal": false,
                        "session": {
                            "notices": {},
                            "compaction": {}
                        }
                    },
                    "clientInfo": { "name": "orlo-rust", "version": env!("CARGO_PKG_VERSION") }
                }),
                Some(timeout),
            )
            .await?;
        if let Some(info) = res.get("agentInfo") {
            *self.agent_info.lock().await = info.clone();
        }
        if let Some(caps) = res.get("agentCapabilities") {
            *self.agent_caps.lock().await = caps.clone();
        }
        Ok(res)
    }

    pub async fn new_session(
        &self,
        cwd: &Path,
        mcp_servers: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        let abs = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        let cwd_str = crate::paths::norm_slash(&abs);
        self.request(
            "session/new",
            json!({
                "cwd": cwd_str,
                "mcpServers": mcp_servers
            }),
            Some(timeout),
        )
        .await
    }

    pub async fn resume_session(
        &self,
        session_id: &str,
        cwd: &Path,
        mcp_servers: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        let abs = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        let cwd_str = crate::paths::norm_slash(&abs);
        self.request(
            "session/resume",
            json!({
                "sessionId": session_id,
                "cwd": cwd_str,
                "mcpServers": mcp_servers
            }),
            Some(timeout),
        )
        .await
    }

    pub async fn load_session(
        &self,
        session_id: &str,
        cwd: &Path,
        mcp_servers: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        let abs = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
        let cwd_str = crate::paths::norm_slash(&abs);
        self.request(
            "session/load",
            json!({
                "sessionId": session_id,
                "cwd": cwd_str,
                "mcpServers": mcp_servers
            }),
            Some(timeout),
        )
        .await
    }

    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: &str,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        self.request(
            "session/set_config_option",
            json!({
                "sessionId": session_id,
                "configId": config_id,
                "value": value
            }),
            Some(timeout),
        )
        .await
    }

    pub async fn prompt_blocks(
        &self,
        session_id: &str,
        blocks: Vec<Value>,
        timeout: Option<Duration>,
    ) -> Result<Value, AcpError> {
        self.request(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": blocks
            }),
            timeout,
        )
        .await
    }

    pub async fn prompt(
        &self,
        session_id: &str,
        text: &str,
        timeout: Option<Duration>,
    ) -> Result<Value, AcpError> {
        self.prompt_blocks(
            session_id,
            vec![json!({ "type": "text", "text": text })],
            timeout,
        )
        .await
    }

    pub async fn cancel(&self, session_id: &str) -> Result<(), AcpError> {
        self.notify("session/cancel", json!({ "sessionId": session_id }))
            .await
    }

    pub async fn close_session(&self, session_id: &str) {
        if !self.supports_close().await || !self.is_running() {
            return;
        }
        let _ = self
            .request(
                "session/close",
                json!({ "sessionId": session_id }),
                Some(Duration::from_secs(5)),
            )
            .await;
    }

    pub async fn close(&self) {
        if self.closed_flag.swap(true, Ordering::SeqCst) {
            return;
        }
        self.is_running_flag.store(false, Ordering::SeqCst);
        {
            let mut pg = self.pending.lock().await;
            for (_, tx) in pg.drain() {
                let _ = tx.send(Err(AcpError::simple("ACP client closed")));
            }
        }
        {
            // Drop writer to signal EOF to subprocess / mock server
            let _ = self.writer.lock().await.take();
        }
        if let Some(mut child) = self.child.lock().await.take() {
            if tokio::time::timeout(Duration::from_secs(2), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
        }
        if let Some(t) = self.reader_task.lock().await.take() {
            t.abort();
        }
        if let Some(t) = self.stderr_task.lock().await.take() {
            t.abort();
        }
        if let Some(t) = self.mock_task.lock().await.take() {
            t.abort();
        }
    }

    pub fn force_kill_blocking(&self) {
        self.closed_flag.store(true, Ordering::SeqCst);
        self.is_running_flag.store(false, Ordering::SeqCst);
        if let Ok(mut cg) = self.child.try_lock() {
            if let Some(mut child) = cg.take() {
                let _ = child.start_kill();
            }
        }
    }
}

/// Zero-dependency RFC 4648 standard Base64 encoder for ACP image content blocks.
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Zero-token ACP v1 JSON-RPC `initialize` + `session/new` probe executed directly in Rust.
/// Uses built-in Rust `mock-acp` duplex server when probing `mock-acp` (zero Python).
pub async fn test_provider(data_dir: &Path, provider_id: &str) -> Value {
    let t0 = Instant::now();
    let providers = load_providers(data_dir);
    let Some(prov) = providers.into_iter().find(|p| p.provider_id == provider_id) else {
        return json!({
            "ok": false,
            "provider_id": provider_id,
            "error": format!("未找到 ACP 引擎: {}", provider_id),
            "latency_ms": t0.elapsed().as_millis() as u64,
            "engine": "rust-native",
        });
    };

    if prov.transport == "cli" {
        return cli_bridge::probe_cli_provider(&prov, data_dir).await;
    }

    let client = match AcpClient::start_for_provider(&prov, data_dir, data_dir, "dev", None, None, None) {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "ok": false,
                "provider_id": provider_id,
                "transport": prov.transport,
                "error": e.message,
                "latency_ms": t0.elapsed().as_millis() as u64,
                "engine": "rust-native",
            });
        }
    };

    let timeout = Duration::from_secs(prov.startup_timeout_sec.clamp(5, 60));
    let init_res = client.initialize(timeout).await;
    if let Err(e) = init_res {
        client.close().await;
        return json!({
            "ok": false,
            "provider_id": provider_id,
            "error": e.message,
            "latency_ms": t0.elapsed().as_millis() as u64,
            "engine": "rust-native",
        });
    }

    let sess_res = client.new_session(data_dir, json!([]), timeout).await;
    let agent_info = client.agent_info().await;
    let supports_resume = client.supports_resume().await;

    let out = match sess_res {
        Ok(res) => {
            if let Some(sid) = res.get("sessionId").and_then(|v| v.as_str()) {
                client.close_session(sid).await;
            }
            let opts: Vec<Value> = res
                .get("configOptions")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| {
                            let id = o.get("id")?.as_str()?;
                            let cat = o.get("category").and_then(|v| v.as_str());
                            if id == "model" || cat == Some("model") {
                                record_provider_model_option(provider_id, o.clone());
                            } else if crate::supervisor::extract_effort_option_from_config(
                                &json!([o]),
                            )
                            .is_some()
                            {
                                record_provider_effort_option(provider_id, o.clone());
                            }
                            Some(json!({
                                "id": id,
                                "name": o.get("name"),
                                "category": o.get("category"),
                                "type": o.get("type"),
                                "currentValue": o.get("currentValue"),
                                "options": o.get("options"),
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "ok": true,
                "provider_id": provider_id,
                "latency_ms": t0.elapsed().as_millis() as u64,
                "agent_info": agent_info,
                "config_options": opts,
                "supports_resume": supports_resume,
                "pooled": prov.multiplex,
                "engine": "rust-native",
            })
        }
        Err(e) => json!({
            "ok": false,
            "provider_id": provider_id,
            "error": e.message,
            "latency_ms": t0.elapsed().as_millis() as u64,
            "engine": "rust-native",
        }),
    };
    client.close().await;
    out
}

// ---- Legacy NativeAcpManager kept for Tauri IPC compatibility ----

struct LiveAcpSession {
    child: Child,
    stdin: ChildStdin,
    acp_session_id: String,
    next_rpc_id: u64,
}

/// Legacy single-direction ACP process manager for `native_acp_*` Tauri IPC commands.
pub struct NativeAcpManager {
    sessions: Arc<Mutex<HashMap<String, LiveAcpSession>>>,
}

impl Default for NativeAcpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeAcpManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn active_count(&self) -> usize {
        self.sessions.try_lock().map(|g| g.len()).unwrap_or(0)
    }

    pub async fn start_session(
        &self,
        on_event: Option<AcpEventCallback>,
        data_dir: &Path,
        session_id: String,
        provider_id: &str,
        cwd: Option<String>,
    ) -> Result<Value, String> {
        let providers = load_providers(data_dir);
        let prov = providers
            .into_iter()
            .find(|p| p.provider_id == provider_id)
            .ok_or_else(|| format!("未找到 ACP 引擎: {}", provider_id))?;
        let argv = prov
            .resolved_argv
            .ok_or_else(|| format!("ACP 引擎命令不可用: {}", prov.command))?;
        let work_dir = cwd
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.to_path_buf());

        let mut child = spawn_acp_command(&argv, &work_dir, &prov.env)?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取 ACP stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 ACP stdout".to_string())?;

        let init_msg = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "orlo-rust", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        stdin
            .write_all(format!("{}\n", init_msg).as_bytes())
            .await
            .map_err(|e| format!("init write failed: {}", e))?;
        let _ = stdin.flush().await;

        let mut lines = BufReader::new(stdout).lines();
        let init_resp = tokio::time::timeout(Duration::from_secs(15), async {
            while let Ok(Some(l)) = lines.next_line().await {
                let t = l.trim();
                if t.starts_with('{') {
                    if let Ok(v) = serde_json::from_str::<Value>(t) {
                        if v.get("id") == Some(&json!(1)) {
                            return Ok(v);
                        }
                    }
                }
            }
            Err("ACP initialize EOF".to_string())
        })
        .await
        .map_err(|_| "ACP initialize 超时".to_string())??;

        let new_sess_msg = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": {
                "cwd": work_dir.to_string_lossy().to_string(),
                "mcpServers": []
            }
        });
        stdin
            .write_all(format!("{}\n", new_sess_msg).as_bytes())
            .await
            .map_err(|e| format!("session/new write failed: {}", e))?;
        let _ = stdin.flush().await;

        let sess_resp = tokio::time::timeout(Duration::from_secs(15), async {
            while let Ok(Some(l)) = lines.next_line().await {
                let t = l.trim();
                if t.starts_with('{') {
                    if let Ok(v) = serde_json::from_str::<Value>(t) {
                        if v.get("id") == Some(&json!(2)) {
                            return Ok(v);
                        }
                    }
                }
            }
            Err("ACP session/new EOF".to_string())
        })
        .await
        .map_err(|_| "ACP session/new 超时".to_string())??;

        let acp_session_id = sess_resp
            .get("result")
            .and_then(|r| r.get("sessionId"))
            .and_then(|s| s.as_str())
            .unwrap_or("default")
            .to_string();

        let emit_sid = session_id.clone();
        tokio::spawn(async move {
            while let Ok(Some(raw)) = lines.next_line().await {
                let trimmed = raw.trim();
                if !trimmed.starts_with('{') {
                    continue;
                }
                if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                    if let Some(ref cb) = on_event {
                        cb(
                            "acp://event",
                            json!({
                                "session_id": emit_sid,
                                "payload": val,
                            }),
                        );
                    }
                }
            }
            if let Some(ref cb) = on_event {
                cb("acp://closed", json!({ "session_id": emit_sid }));
            }
        });

        let mut guard = self.sessions.lock().await;
        guard.insert(
            session_id.clone(),
            LiveAcpSession {
                child,
                stdin,
                acp_session_id: acp_session_id.clone(),
                next_rpc_id: 3,
            },
        );

        Ok(json!({
            "ok": true,
            "session_id": session_id,
            "acp_session_id": acp_session_id,
            "agent_info": init_resp.get("result").and_then(|r| r.get("agentInfo")).cloned().unwrap_or_else(|| json!({})),
            "engine": "rust-native",
        }))
    }

    pub async fn send_prompt(&self, session_id: &str, text: &str) -> Result<Value, String> {
        let mut guard = self.sessions.lock().await;
        let sess = guard
            .get_mut(session_id)
            .ok_or_else(|| format!("未找到活跃 Rust ACP 会话: {}", session_id))?;
        let rpc_id = sess.next_rpc_id;
        sess.next_rpc_id += 1;
        let req = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "session/prompt",
            "params": {
                "sessionId": sess.acp_session_id,
                "prompt": [{ "type": "text", "text": text }]
            }
        });
        sess.stdin
            .write_all(format!("{}\n", req).as_bytes())
            .await
            .map_err(|e| format!("send prompt failed: {}", e))?;
        let _ = sess.stdin.flush().await;
        Ok(json!({ "ok": true, "rpc_id": rpc_id, "engine": "rust-native" }))
    }

    pub async fn close_session(&self, session_id: &str) -> bool {
        let mut guard = self.sessions.lock().await;
        if let Some(mut sess) = guard.remove(session_id) {
            let _ = sess.child.kill().await;
            return true;
        }
        false
    }

    pub fn shutdown_all_blocking(&self) {
        if let Ok(mut guard) = self.sessions.try_lock() {
            for (_id, mut sess) in guard.drain() {
                let _ = sess.child.start_kill();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::resolve_initial_data_dir;

    #[test]
    fn load_providers_merges_local_overrides() {
        let dir = std::env::temp_dir().join(format!("ade_acp_{}", uuid::Uuid::new_v4()));
        let reg = dir.join("registry");
        fs::create_dir_all(&reg).unwrap();
        fs::write(
            reg.join("harnesses.json"),
            json!({
                "acp_providers": {
                    "custom-acp": {
                        "enabled": true,
                        "label": "Base",
                        "command": "missing_bin_xyz_123",
                        "args": []
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            reg.join("local.overrides.json"),
            json!({
                "acp_providers": {
                    "custom-acp": {
                        "label": "Overridden",
                        "enabled": false
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let provs = load_providers(&dir);
        assert_eq!(provs.len(), 1);
        assert_eq!(provs[0].label, "Overridden");
        assert!(!provs[0].enabled);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unwrap_windows_cmd_shim_handles_node_and_exe() {
        let dir = std::env::temp_dir().join(format!("ade_shim_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("bin")).unwrap();
        let js_file = dir.join("bin").join("cli.mjs");
        fs::write(&js_file, "// stub").unwrap();
        let node_cmd = dir.join("tool.cmd");
        fs::write(&node_cmd, "\"%_prog%\"  \"%dp0%\\bin\\cli.mjs\" %*\r\n").unwrap();
        let unwrapped_node = unwrap_windows_cmd_shim(&node_cmd).unwrap();
        assert_eq!(unwrapped_node.len(), 2);
        assert!(unwrapped_node[1].ends_with("cli.mjs"));

        let exe_file = dir.join("bin").join("tool.exe");
        fs::write(&exe_file, "stub").unwrap();
        let exe_cmd = dir.join("tool-exe.cmd");
        fs::write(&exe_cmd, "\"%dp0%\\bin\\tool.exe\" %*\r\n").unwrap();
        let unwrapped_exe = unwrap_windows_cmd_shim(&exe_cmd).unwrap();
        assert_eq!(unwrapped_exe.len(), 1);
        assert!(unwrapped_exe[0].ends_with("tool.exe"));

        // On Windows, extensionless npm POSIX shims (e.g. `dsh` with `#!/bin/sh`) sitting next to
        // `dsh.cmd` must NEVER win over `.cmd`/`.exe` (which would cause Win32 os error 193).
        #[cfg(target_os = "windows")]
        {
            fs::write(dir.join("dsh"), "#!/bin/sh\necho posix\n").unwrap();
            fs::write(
                dir.join("dsh.cmd"),
                "\"%_prog%\"  \"%dp0%\\bin\\cli.mjs\" %*\r\n",
            )
            .unwrap();
            let picked = find_executable_in_dirs("dsh", &[dir.clone()]).unwrap();
            assert!(
                picked
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.eq_ignore_ascii_case("dsh.cmd"))
                    .unwrap_or(false),
                "expected dsh.cmd instead of extensionless shim, got {:?}",
                picked
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn yaml_patch_overlay_filters_caches_and_remaps_default_model() {
        let dir = std::env::temp_dir().join(format!("ade_ov_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("cordis.patch.yml");
        let out = dir.join("out.yml");
        fs::write(
            &src,
            "- id: ui-sidebar\n  config:\n    theme: dark\n\n- id: llm-deepseek\n  config:\n    apiKey: demo\n\n- id: agent-default-model\n  config:\n    provider: deepseek\n    model: deepseek-reasoner\n",
        )
        .unwrap();

        let pats = vec!["llm-*".to_string(), "agent-default-model".to_string()];
        let generated = build_yaml_patch_overlay(
            &src,
            &pats,
            &out,
            Some(("agent-default-model", "acp")),
        )
        .unwrap();
        let text = fs::read_to_string(&generated).unwrap();
        assert!(text.starts_with("# overlay-fp: mtime="));
        assert!(text.contains("- id: llm-deepseek"));
        assert!(text.contains("- id: agent-default-model"));
        assert!(text.contains("- id: acp"));
        assert!(text.contains("provider: \"deepseek\""));
        assert!(text.contains("model: \"deepseek-reasoner\""));
        assert!(!text.contains("ui-sidebar"));

        // Fingerprint cache hit preserves existing file without error
        let cached = build_yaml_patch_overlay(
            &src,
            &pats,
            &out,
            Some(("agent-default-model", "acp")),
        )
        .unwrap();
        assert_eq!(cached, out);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_provider_handles_unknown_and_builtin_mock_acp() {
        let root = resolve_initial_data_dir();
        let missing = test_provider(&root, "nonexistent-provider-xyz").await;
        assert_eq!(missing["ok"], false);
        assert!(missing["error"].as_str().unwrap().contains("未找到"));

        // Pure Rust built-in mock-acp probe (zero Python subprocess)
        let res = test_provider(&root, "mock-acp").await;
        assert_eq!(res["ok"], true, "mock-acp probe failed: {}", res);
        assert_eq!(res["agent_info"]["name"], "workflow-mock-acp-rust");
        assert_eq!(res["supports_resume"], true);
        assert!(res["latency_ms"].as_u64().is_some());
    }

    #[test]
    fn base64_encode_matches_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn clean_machine_seeding_provides_trae_codebuddy_mock_and_valid_quickstart_graph() {
        let dir = std::env::temp_dir().join(format!("ade_seed_{}", uuid::Uuid::new_v4()));
        crate::paths::seed_clean_user_data_dir(&dir);

        let provs = load_providers(&dir);
        let ids: Vec<&str> = provs.iter().map(|p| p.provider_id.as_str()).collect();
        assert!(ids.contains(&"trae-acp"), "missing trae-acp: {:?}", ids);
        assert!(ids.contains(&"codebuddy-acp"), "missing codebuddy-acp: {:?}", ids);
        assert!(ids.contains(&"agy-acp"));
        assert!(ids.contains(&"dsh-acp"));
        assert!(ids.contains(&"mock-acp"));

        let mock = provs.iter().find(|p| p.provider_id == "mock-acp").unwrap();
        assert!(mock.enabled && mock.is_builtin_mock);

        // Quickstart workflow seeded and statically valid (0 errors)
        let demo_path = dir.join("workflows").join("quickstart_demo.graph.json");
        assert!(demo_path.is_file());
        let raw_graph: Value =
            serde_json::from_str(&fs::read_to_string(&demo_path).unwrap()).unwrap();
        let graph: crate::ir::GraphIR = serde_json::from_value(raw_graph).unwrap();
        let val = crate::ir::validate_graph_for_dir(&dir, &graph);
        assert!(val.valid, "quickstart graph invalid: {:?}", val);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn provider_crud_create_patch_override_and_delete() {
        let dir = std::env::temp_dir().join(format!("ade_crud_{}", uuid::Uuid::new_v4()));
        crate::paths::seed_clean_user_data_dir(&dir);

        // 1. Create custom Direct CLI binding
        let created = upsert_provider(
            &dir,
            AcpProviderUpsertInput {
                provider_id: "my-cli-tool".to_string(),
                label: "My CLI".to_string(),
                icon: Some("preset:terminal".to_string()),
                description: "Custom CLI".to_string(),
                enabled: true,
                transport: "cli".to_string(),
                command: "node".to_string(),
                fallback_commands: vec![],
                args: vec!["-e".to_string(), "console.log(process.argv[1])".to_string(), "{{prompt}}".to_string()],
                triage_extra_args: vec![],
                env: HashMap::new(),
                multiplex: false,
                pass_mcp_servers: false,
                prompt_mode: "arg".to_string(),
                output_format: "text".to_string(),
                model_flag: Some("--model".to_string()),
                models: vec!["fast".to_string(), "pro".to_string()],
                default_model: Some("fast".to_string()),
                multi_turn_history: true,
                version_args: vec!["--version".to_string()],
                startup_timeout_sec: 15,
            },
        )
        .unwrap();
        let items = created["providers"].as_array().unwrap();
        let found = items.iter().find(|p| p["provider_id"] == "my-cli-tool").unwrap();
        assert_eq!(found["transport"], "cli");
        assert_eq!(found["source"], "custom");
        assert_eq!(found["icon"], "preset:terminal");
        assert_eq!(found["models"][0], "fast");

        // 2. Patch toggle disabled
        let patched = patch_provider(
            &dir,
            "my-cli-tool",
            AcpProviderPatchInput {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let p_after = patched["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["provider_id"] == "my-cli-tool")
            .unwrap();
        assert_eq!(p_after["enabled"], false);
        assert_eq!(p_after["available"], false);

        // 3. Override builtin and reset via delete_provider
        let _ = patch_provider(
            &dir,
            "trae-acp",
            AcpProviderPatchInput {
                label: Some("Custom Trae Label".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        let overridden = load_providers(&dir)
            .into_iter()
            .find(|p| p.provider_id == "trae-acp")
            .unwrap();
        assert_eq!(overridden.label, "Custom Trae Label");
        assert_eq!(overridden.source, "override");

        let _ = delete_provider(&dir, "trae-acp").unwrap();
        let restored = load_providers(&dir)
            .into_iter()
            .find(|p| p.provider_id == "trae-acp")
            .unwrap();
        assert_eq!(restored.source, "builtin");
        assert!(restored.label.contains("Trae"));

        // 4. Delete custom provider completely
        let after_del = delete_provider(&dir, "my-cli-tool").unwrap();
        assert!(after_del["providers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["provider_id"] != "my-cli-tool"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cli_bridge_executes_direct_cli_with_model_switch_and_history() {
        let Some(node_path) = which_command("node") else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("ade_clibridge_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();

        let script = dir.join("echo_cli.mjs");
        fs::write(
            &script,
            r#"const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('echo-cli 1.2.3'); process.exit(0); }
const mIdx = args.indexOf('--model');
const model = mIdx >= 0 ? args[mIdx + 1] : 'none';
const prompt = args[0] || '';
console.log(JSON.stringify({ type: 'text', text: `MODEL=${model}|ECHO=${prompt}` }));
"#,
        )
        .unwrap();

        let _ = upsert_provider(
            &dir,
            AcpProviderUpsertInput {
                provider_id: "node-cli-echo".to_string(),
                label: "Node Echo CLI".to_string(),
                icon: None,
                description: "Test direct CLI bridge".to_string(),
                enabled: true,
                transport: "cli".to_string(),
                command: node_path.to_string_lossy().to_string(),
                fallback_commands: vec![],
                args: vec![script.to_string_lossy().to_string(), "{{prompt}}".to_string()],
                triage_extra_args: vec![],
                env: HashMap::new(),
                multiplex: false,
                pass_mcp_servers: false,
                prompt_mode: "arg".to_string(),
                output_format: "stream_json".to_string(),
                model_flag: Some("--model".to_string()),
                models: vec!["alpha".to_string(), "beta".to_string()],
                default_model: Some("alpha".to_string()),
                multi_turn_history: true,
                version_args: vec![script.to_string_lossy().to_string(), "--version".to_string()],
                startup_timeout_sec: 30,
            },
        )
        .unwrap();

        // 1. Zero-token CLI health probe
        let probe = test_provider(&dir, "node-cli-echo").await;
        assert_eq!(probe["ok"], true, "probe failed: {}", probe);
        assert_eq!(probe["transport"], "cli");
        assert!(
            probe["agent_info"]["version"]
                .as_str()
                .unwrap_or("")
                .contains("echo-cli 1.2.3"),
            "unexpected probe version: {}",
            probe
        );

        // 2. Live ACP session bridged to Direct CLI
        let spec = load_providers(&dir)
            .into_iter()
            .find(|p| p.provider_id == "node-cli-echo")
            .unwrap();
        let chunks: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let chunks_c = Arc::clone(&chunks);
        let on_notif: NotificationHandler = Arc::new(move |method, params| {
            let cc = Arc::clone(&chunks_c);
            Box::pin(async move {
                if method == "session/update" {
                    if let Some(txt) = params["update"]["content"]["text"].as_str() {
                        cc.lock().await.push(txt.to_string());
                    }
                }
            })
        });

        let client =
            AcpClient::start_for_provider(&spec, &dir, &dir, "dev", Some(on_notif), None, None)
                .unwrap();
        let _ = client.initialize(Duration::from_secs(15)).await.unwrap();
        let sess = client.new_session(&dir, json!([]), Duration::from_secs(15)).await.unwrap();
        let sid = sess["sessionId"].as_str().unwrap().to_string();
        assert_eq!(sess["configOptions"][0]["currentValue"], "alpha");

        // Switch model via standard ACP set_config_option
        let cfg_res = client
            .set_config_option(&sid, "model", "beta", Duration::from_secs(15))
            .await
            .unwrap();
        assert_eq!(cfg_res["configOptions"][0]["currentValue"], "beta");

        // Turn 1
        let turn1 = client
            .prompt(&sid, "hello direct cli", Some(Duration::from_secs(30)))
            .await
            .unwrap();
        assert_eq!(turn1["stopReason"], "end_turn");
        let joined1 = chunks.lock().await.join("");
        assert!(joined1.contains("MODEL=beta"), "got: {}", joined1);
        assert!(joined1.contains("ECHO=hello direct cli"), "got: {}", joined1);

        // Turn 2 should fold Turn 1 history
        chunks.lock().await.clear();
        let turn2 = client
            .prompt(&sid, "follow up", Some(Duration::from_secs(30)))
            .await
            .unwrap();
        assert_eq!(turn2["stopReason"], "end_turn");
        let joined2 = chunks.lock().await.join("");
        assert!(joined2.contains("hello direct cli"), "missing history: {}", joined2);
        assert!(joined2.contains("follow up"), "missing turn2: {}", joined2);

        client.close().await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_providers_caches_and_invalidates_on_override_changes() {
        let dir = std::env::temp_dir().join(format!(
            "ade_acp_cache_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let reg = dir.join("registry");
        fs::create_dir_all(&reg).unwrap();
        fs::write(
            reg.join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": { "label": "Mock V1", "enabled": true, "command": "mock-acp" }
                }
            })
            .to_string(),
        )
        .unwrap();

        let p1 = load_providers(&dir);
        assert_eq!(p1.len(), 1);
        assert_eq!(p1[0].label, "Mock V1");

        // Second call hits cache and returns identical result
        let p2 = load_providers(&dir);
        assert_eq!(p2[0].label, "Mock V1");

        // Overwriting local.overrides.json with same-length or new text immediately busts cache
        fs::write(
            reg.join("local.overrides.json"),
            json!({
                "acp_providers": {
                    "mock-acp": { "label": "Mock V2" }
                }
            })
            .to_string(),
        )
        .unwrap();
        let p3 = load_providers(&dir);
        assert_eq!(p3[0].label, "Mock V2");

        invalidate_providers_cache(Some(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}
