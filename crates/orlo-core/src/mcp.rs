//! MCP Server registry CRUD, concurrent plugin health probing, and SerialKit hub launcher.
//!
//! Note: `dsh-visio` (`bridge_script`) is an external standalone Python bridge plugin decoupled
//! from the core Rust engine. Core plugin management and HTTP probes require zero Python.

use crate::paths::norm_slash;
use crate::settings::{augmented_search_dirs, find_executable_in_dirs};
use crate::store;
use futures_util::future::join_all;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::Mutex;

#[derive(Debug, Clone)]
pub struct McpError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl McpError {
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

    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            status_code: 500,
            code: "internal_error",
            message: msg.into(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct McpServerUpsertInput {
    pub name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub description: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct McpServerPatchInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
}

fn default_true() -> bool {
    true
}

pub fn load_tools_merged(data_dir: &Path) -> Map<String, Value> {
    let reg_dir = data_dir.join("registry");
    let mut merged: Map<String, Value> = Map::new();
    for filename in ["tools.json", "local.overrides.json"] {
        let p = reg_dir.join(filename);
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(tools) = val.get("tools").and_then(|v| v.as_object()) {
            for (tid, cfg) in tools {
                if let Some(cfg_obj) = cfg.as_object() {
                    if let Some(Value::Object(existing)) = merged.get_mut(tid) {
                        for (k, v) in cfg_obj {
                            existing.insert(k.clone(), v.clone());
                        }
                    } else {
                        merged.insert(tid.clone(), Value::Object(cfg_obj.clone()));
                    }
                }
            }
        }
    }
    merged
}

pub fn resolve_plugin_proxy_base(data_dir: &Path, tool_id: &str) -> Option<String> {
    let tid = tool_id.trim();
    if tid.is_empty() || tid == "orlo-runtime" {
        return None;
    }
    let tools = load_tools_merged(data_dir);
    let cfg = tools.get(tid)?.as_object()?;
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return None;
    }
    if let Some(web) = cfg
        .get("web_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(web.trim_end_matches('/').to_string());
    }
    if let Some(api) = cfg
        .get("api_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let trimmed = api.trim_end_matches('/');
        let base = trimmed.strip_suffix("/api").unwrap_or(trimmed);
        return Some(base.to_string());
    }
    None
}

pub fn resolve_plugin_bridge_script(data_dir: &Path, tool_id: &str) -> Result<PathBuf, McpError> {
    let tid = tool_id.trim();
    if tid.is_empty() || tid == "orlo-runtime" {
        return Err(McpError::not_found("Invalid plugin id"));
    }
    let tools = load_tools_merged(data_dir);
    let cfg = tools
        .get(tid)
        .and_then(|v| v.as_object())
        .ok_or_else(|| McpError::not_found(format!("Plugin '{}' not found", tid)))?;
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err(McpError::bad_request(format!("Plugin '{}' is not enabled", tid)));
    }
    let script = cfg
        .get("bridge_script")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| McpError::bad_request(format!("Plugin '{}' has no bridge_script configured", tid)))?;

    let resolved = {
        let p = PathBuf::from(script);
        if p.is_absolute() {
            p
        } else {
            data_dir.join(p)
        }
    };
    if !resolved.is_file() {
        return Err(McpError::not_found(format!(
            "Bridge script not found: {}",
            resolved.display()
        )));
    }
    Ok(resolved)
}

pub fn resolve_plugin_client_script(data_dir: &Path, tool_id: &str) -> Option<PathBuf> {
    let tid = tool_id.trim();
    if tid.is_empty() || tid == "orlo-runtime" {
        return None;
    }
    let tools = load_tools_merged(data_dir);
    let cfg = tools.get(tid)?.as_object()?;
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return None;
    }
    let explicit = cfg
        .get("client_script")
        .and_then(|v| v.as_str())
        .or_else(|| cfg.get("ui").and_then(|u| u.get("client_script")).and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(raw) = explicit {
        let p = PathBuf::from(raw);
        let abs = if p.is_absolute() { p } else { data_dir.join(p) };
        if abs.is_file() {
            return Some(abs);
        }
    }
    if let Some(bridge_raw) = cfg
        .get("bridge_script")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bp = PathBuf::from(bridge_raw);
        let abs_bridge = if bp.is_absolute() { bp } else { data_dir.join(bp) };
        if let Some(dir) = abs_bridge.parent() {
            let same_dir = dir.join("client.js");
            if same_dir.is_file() {
                return Some(same_dir);
            }
            if let Some(parent) = dir.parent() {
                let parent_client = parent.join("client.js");
                if parent_client.is_file() {
                    return Some(parent_client);
                }
            }
        }
    }
    None
}

struct BridgeWorker {
    script_path: PathBuf,
    child: Child,
    stdin: ChildStdin,
    stdout_lines: Lines<BufReader<ChildStdout>>,
}

impl BridgeWorker {
    fn spawn(py_path: &Path, script_path: &Path) -> Result<Self, McpError> {
        let mut cmd = Command::new(py_path);
        cmd.arg(script_path)
            .arg("--serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| McpError::internal(format!("Failed to spawn bridge script: {}", e)))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::internal("Missing bridge stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::internal("Missing bridge stdout"))?;
        let stdout_lines = BufReader::new(stdout).lines();
        Ok(Self {
            script_path: script_path.to_path_buf(),
            child,
            stdin,
            stdout_lines,
        })
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    async fn roundtrip(&mut self, req_line: &str) -> Result<String, std::io::Error> {
        self.stdin.write_all(req_line.as_bytes()).await?;
        self.stdin.flush().await?;
        let line_opt: Option<String> = self.stdout_lines.next_line().await?;
        line_opt.ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "empty bridge response")
        })
    }
}

/// Long-lived serialized `--serve` child pool for external `bridge_script` plugins.
/// Keeps in-memory document cache and undo/redo history alive across editor interactions.
pub struct PluginBridgePool {
    slots: AsyncMutex<HashMap<String, Arc<AsyncMutex<Option<BridgeWorker>>>>>,
    agent_prefs: AsyncMutex<HashMap<String, bool>>,
}

impl Default for PluginBridgePool {
    fn default() -> Self {
        Self::new()
    }
}

impl PluginBridgePool {
    pub fn new() -> Self {
        Self {
            slots: AsyncMutex::new(HashMap::new()),
            agent_prefs: AsyncMutex::new(HashMap::new()),
        }
    }

    async fn slot_for(&self, tool_id: &str) -> Arc<AsyncMutex<Option<BridgeWorker>>> {
        let mut guard = self.slots.lock().await;
        Arc::clone(
            guard
                .entry(tool_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(None))),
        )
    }

    pub async fn reset(&self, tool_id: &str) {
        let slot = self.slot_for(tool_id).await;
        let mut guard = slot.lock().await;
        if let Some(mut worker) = guard.take() {
            let _ = worker.child.kill().await;
        }
    }

    pub async fn get_agent_enabled(&self, tool_id: &str) -> bool {
        let guard = self.agent_prefs.lock().await;
        guard.get(tool_id).copied().unwrap_or(true)
    }

    pub async fn set_agent_enabled(&self, tool_id: &str, enabled: bool) -> bool {
        let mut guard = self.agent_prefs.lock().await;
        guard.insert(tool_id.to_string(), enabled);
        enabled
    }

    pub async fn invoke(
        &self,
        data_dir: &Path,
        tool_id: &str,
        payload: Value,
    ) -> Result<Value, McpError> {
        if !payload.is_object() {
            return Err(McpError::bad_request("Bridge request body must be a JSON object"));
        }
        let script_path = resolve_plugin_bridge_script(data_dir, tool_id)?;
        let (dirs, _) = augmented_search_dirs(data_dir);
        let py_path = find_executable_in_dirs("python", &dirs)
            .or_else(|| find_executable_in_dirs("python3", &dirs))
            .or_else(|| find_executable_in_dirs("py", &dirs))
            .ok_or_else(|| McpError::internal("Python interpreter not found for external bridge plugin"))?;

        let req_line = format!(
            "{}\n",
            serde_json::to_string(&payload).map_err(|e| McpError::bad_request(e.to_string()))?
        );

        let slot = self.slot_for(tool_id).await;
        let mut guard = slot.lock().await;

        // Try warm worker first; if it fails (crashed/closed), respawn once transparently
        for attempt in 0..2 {
            let need_spawn = match guard.as_mut() {
                Some(w) => !(w.script_path == script_path && w.is_alive()),
                None => true,
            };
            if need_spawn {
                if let Some(mut old) = guard.take() {
                    let _ = old.child.kill().await;
                }
                *guard = Some(BridgeWorker::spawn(&py_path, &script_path)?);
            }
            let worker = guard.as_mut().expect("worker spawned");
            let res = tokio::time::timeout(Duration::from_secs(25), worker.roundtrip(&req_line)).await;
            match res {
                Ok(Ok(line)) => {
                    return serde_json::from_str::<Value>(&line).map_err(|e| {
                        McpError::internal(format!("Invalid JSON from bridge script: {}", e))
                    });
                }
                Ok(Err(e)) => {
                    if let Some(mut dead) = guard.take() {
                        let _ = dead.child.kill().await;
                    }
                    if attempt == 0 {
                        continue;
                    }
                    return Err(McpError::internal(format!("Bridge execution failed: {}", e)));
                }
                Err(_) => {
                    if let Some(mut hung) = guard.take() {
                        let _ = hung.child.kill().await;
                    }
                    return Err(McpError::internal("Bridge script timed out (>25s)"));
                }
            }
        }
        Err(McpError::internal("Bridge execution failed after retry"))
    }
}

fn mcp_servers_file(data_dir: &Path) -> PathBuf {
    data_dir.join("registry").join("mcp_servers.json")
}

pub fn load_mcp_servers(data_dir: &Path) -> Vec<Value> {
    let root_str = norm_slash(&fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf()));
    let mut servers: Vec<Value> = vec![json!({
        "name": "orlo-runtime",
        "label": "Workflow 核心引擎",
        "description": "内置工作流运行、状态检视、知识库检索与进化提案 MCP（所有对话自动挂载）",
        "command": "orlo",
        "args": ["mcp"],
        "env": { "ORLO_ROOT": root_str },
        "enabled": true,
        "builtin": true,
        "source": "builtin",
    })];
    let mut seen: HashSet<String> = HashSet::new();
    seen.insert("orlo-runtime".to_string());

    let custom_path = mcp_servers_file(data_dir);
    if let Ok(text) = fs::read_to_string(&custom_path) {
        if let Ok(raw) = serde_json::from_str::<Value>(&text) {
            let items = if let Some(arr) = raw.get("servers").and_then(|v| v.as_array()) {
                arr.clone()
            } else if let Some(arr) = raw.as_array() {
                arr.clone()
            } else {
                Vec::new()
            };
            for item in items {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let name = obj
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                let cmd = obj
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if name.is_empty() || cmd.is_empty() || !seen.insert(name.to_string()) {
                    continue;
                }
                let args: Vec<Value> = obj
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| json!(s)))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut env_map = Map::new();
                if let Some(em) = obj.get("env").and_then(|v| v.as_object()) {
                    for (k, v) in em {
                        if let Some(vs) = v.as_str() {
                            env_map.insert(k.clone(), json!(vs));
                        } else {
                            env_map.insert(k.clone(), json!(v.to_string()));
                        }
                    }
                }
                servers.push(json!({
                    "name": name,
                    "label": obj.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(name),
                    "description": obj.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                    "command": cmd,
                    "args": args,
                    "env": env_map,
                    "enabled": obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
                    "builtin": false,
                    "source": "custom",
                }));
            }
        }
    }

    for (tid, cfg) in load_tools_merged(data_dir) {
        if seen.contains(&tid) {
            continue;
        }
        let Some(cfg_obj) = cfg.as_object() else {
            continue;
        };
        let Some(mcp_obj) = cfg_obj.get("mcp").and_then(|v| v.as_object()) else {
            continue;
        };
        let Some(cmd) = mcp_obj
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        seen.insert(tid.clone());
        let args: Vec<Value> = mcp_obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().map(|x| json!(x.as_str().unwrap_or(""))).collect())
            .unwrap_or_default();
        let env_map = mcp_obj
            .get("env")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        servers.push(json!({
            "name": tid,
            "label": cfg_obj.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&tid),
            "description": cfg_obj.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "command": cmd,
            "args": args,
            "env": env_map,
            "enabled": cfg_obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false),
            "builtin": false,
            "source": "tools.json",
        }));
    }

    servers
}

fn save_custom_mcp_servers(data_dir: &Path, custom: &[Value]) -> Result<(), McpError> {
    let path = mcp_servers_file(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| McpError::bad_request(format!("Cannot create registry dir: {}", e)))?;
    }
    let mut cleaned: Vec<Value> = Vec::new();
    for s in custom {
        let Some(obj) = s.as_object() else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let cmd = obj
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() || cmd.is_empty() || name == "orlo-runtime" {
            continue;
        }
        let args: Vec<Value> = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().filter(|s| !s.is_empty()).map(|s| json!(s)))
                    .collect()
            })
            .unwrap_or_default();
        let mut env_map = Map::new();
        if let Some(em) = obj.get("env").and_then(|v| v.as_object()) {
            for (k, v) in em {
                let kt = k.trim();
                if !kt.is_empty() {
                    env_map.insert(kt.to_string(), json!(v.as_str().unwrap_or("")));
                }
            }
        }
        cleaned.push(json!({
            "name": name,
            "label": obj.get("label").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(name),
            "description": obj.get("description").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "command": cmd,
            "args": args,
            "env": env_map,
            "enabled": obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        }));
    }
    let body = json!({ "servers": cleaned });
    let text =
        serde_json::to_string_pretty(&body).map_err(|e| McpError::bad_request(e.to_string()))?;
    fs::write(&path, format!("{}\n", text))
        .map_err(|e| McpError::bad_request(format!("Failed to write mcp_servers.json: {}", e)))?;
    Ok(())
}

pub fn upsert_mcp_server(
    data_dir: &Path,
    input: McpServerUpsertInput,
) -> Result<Vec<Value>, McpError> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(McpError::bad_request("MCP 服务名称不能为空"));
    }
    if name == "orlo-runtime" {
        return Err(McpError::bad_request("内置 orlo-runtime 不可覆盖"));
    }
    let command = input.command.trim();
    if command.is_empty() {
        return Err(McpError::bad_request("启动命令（command）不能为空"));
    }
    let mut existing: Vec<Value> = load_mcp_servers(data_dir)
        .into_iter()
        .filter(|s| {
            s.get("source").and_then(|v| v.as_str()) == Some("custom")
                && s.get("name").and_then(|v| v.as_str()) != Some(name)
        })
        .collect();
    let label = if input.label.trim().is_empty() {
        name.to_string()
    } else {
        input.label.trim().to_string()
    };
    let args: Vec<String> = input.args.into_iter().filter(|a| !a.is_empty()).collect();
    let mut env_map = Map::new();
    for (k, v) in input.env {
        let kt = k.trim();
        if !kt.is_empty() {
            env_map.insert(kt.to_string(), json!(v));
        }
    }
    existing.push(json!({
        "name": name,
        "label": label,
        "description": input.description.trim(),
        "command": command,
        "args": args,
        "env": env_map,
        "enabled": input.enabled,
    }));
    save_custom_mcp_servers(data_dir, &existing)?;
    Ok(load_mcp_servers(data_dir))
}

pub fn patch_mcp_server(
    data_dir: &Path,
    name: &str,
    patch: McpServerPatchInput,
) -> Result<Vec<Value>, McpError> {
    if name == "orlo-runtime" {
        return Err(McpError::bad_request("内置 orlo-runtime 始终启用"));
    }
    let mut existing: Vec<Value> = load_mcp_servers(data_dir)
        .into_iter()
        .filter(|s| s.get("source").and_then(|v| v.as_str()) == Some("custom"))
        .collect();
    let target = existing
        .iter_mut()
        .find(|s| s.get("name").and_then(|v| v.as_str()) == Some(name))
        .ok_or_else(|| McpError::not_found(format!("未找到自定义 MCP 服务: {}", name)))?;
    let obj = target.as_object_mut().expect("mcp object");
    if let Some(en) = patch.enabled {
        obj.insert("enabled".to_string(), json!(en));
    }
    if let Some(lbl) = patch.label {
        let v = if lbl.trim().is_empty() { name } else { lbl.trim() };
        obj.insert("label".to_string(), json!(v));
    }
    if let Some(desc) = patch.description {
        obj.insert("description".to_string(), json!(desc.trim()));
    }
    if let Some(cmd) = patch.command {
        let ct = cmd.trim();
        if !ct.is_empty() {
            obj.insert("command".to_string(), json!(ct));
        }
    }
    if let Some(args) = patch.args {
        let cleaned: Vec<String> = args.into_iter().filter(|a| !a.is_empty()).collect();
        obj.insert("args".to_string(), json!(cleaned));
    }
    if let Some(env) = patch.env {
        let mut env_map = Map::new();
        for (k, v) in env {
            let kt = k.trim();
            if !kt.is_empty() {
                env_map.insert(kt.to_string(), json!(v));
            }
        }
        obj.insert("env".to_string(), Value::Object(env_map));
    }
    save_custom_mcp_servers(data_dir, &existing)?;
    Ok(load_mcp_servers(data_dir))
}

pub fn delete_mcp_server(data_dir: &Path, name: &str) -> Result<Vec<Value>, McpError> {
    if name == "orlo-runtime" {
        return Err(McpError::bad_request("内置 orlo-runtime 不可删除"));
    }
    let existing: Vec<Value> = load_mcp_servers(data_dir)
        .into_iter()
        .filter(|s| s.get("source").and_then(|v| v.as_str()) == Some("custom"))
        .collect();
    let before = existing.len();
    let remaining: Vec<Value> = existing
        .into_iter()
        .filter(|s| s.get("name").and_then(|v| v.as_str()) != Some(name))
        .collect();
    if remaining.len() == before {
        return Err(McpError::not_found(format!(
            "未找到自定义 MCP 服务: {}",
            name
        )));
    }
    save_custom_mcp_servers(data_dir, &remaining)?;
    Ok(load_mcp_servers(data_dir))
}

#[derive(Clone)]
struct ProbeOutcome {
    status: String,
    latency_ms: Option<u64>,
    detail: String,
}

pub struct PluginProbeManager {
    http_client: reqwest::Client,
    cache: Mutex<Option<(Instant, HashMap<String, ProbeOutcome>)>>,
}

impl Default for PluginProbeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PluginProbeManager {
    pub fn new() -> Self {
        let http_client = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_millis(800))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http_client,
            cache: Mutex::new(None),
        }
    }

    pub async fn invalidate_cache(&self) {
        let mut c = self.cache.lock().await;
        *c = None;
    }

    async fn probe_visio_bridge(data_dir: &Path, script: &str, do_live: bool) -> ProbeOutcome {
        let p = PathBuf::from(script);
        let resolved = if p.is_absolute() {
            p
        } else {
            data_dir.join(p)
        };
        if !resolved.is_file() {
            return ProbeOutcome {
                status: "OFFLINE".to_string(),
                latency_ms: None,
                detail: format!("脚本缺失：{}", script),
            };
        }
        if !do_live {
            return ProbeOutcome {
                status: "ONLINE".to_string(),
                latency_ms: None,
                detail: "脚本就绪".to_string(),
            };
        }
        let (dirs, _) = augmented_search_dirs(data_dir);
        let py_bin = find_executable_in_dirs("python", &dirs)
            .or_else(|| find_executable_in_dirs("python3", &dirs))
            .or_else(|| find_executable_in_dirs("py", &dirs));
        let Some(py_path) = py_bin else {
            return ProbeOutcome {
                status: "OFFLINE".to_string(),
                latency_ms: None,
                detail: "需独立 Python 环境运行外部桥接脚本".to_string(),
            };
        };
        let t0 = Instant::now();
        let mut cmd = Command::new(py_path);
        cmd.arg(&resolved)
            .arg("--serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                return ProbeOutcome {
                    status: "OFFLINE".to_string(),
                    latency_ms: Some(t0.elapsed().as_millis() as u64),
                    detail: format!("探活失败：{}", e),
                };
            }
        };
        let ping_res = tokio::time::timeout(Duration::from_secs(3), async {
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(b"{\"action\":\"ping\"}\n").await?;
                stdin.flush().await?;
                drop(stdin);
            }
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "no stdout"))?;
            let mut reader = BufReader::new(stdout).lines();
            let line = reader
                .next_line()
                .await?
                .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "empty"))?;
            let _ = child.wait().await;
            Ok::<String, std::io::Error>(line)
        })
        .await;
        let lat = t0.elapsed().as_millis() as u64;
        match ping_res {
            Ok(Ok(line)) => {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    if val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                        let eng = val
                            .get("engine")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown");
                        return ProbeOutcome {
                            status: "ONLINE".to_string(),
                            latency_ms: Some(lat),
                            detail: format!("v{} · {}ms", eng, lat),
                        };
                    }
                }
                ProbeOutcome {
                    status: "OFFLINE".to_string(),
                    latency_ms: Some(lat),
                    detail: "探活返回异常".to_string(),
                }
            }
            Ok(Err(e)) => ProbeOutcome {
                status: "OFFLINE".to_string(),
                latency_ms: Some(lat),
                detail: format!("探活失败：{}", e),
            },
            Err(_) => {
                let _ = child.kill().await;
                ProbeOutcome {
                    status: "OFFLINE".to_string(),
                    latency_ms: Some(lat),
                    detail: "探活超时（>3s）".to_string(),
                }
            }
        }
    }

    async fn probe_one(
        &self,
        data_dir: &Path,
        tid: &str,
        cfg: &Value,
        do_live: bool,
    ) -> ProbeOutcome {
        let enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        if tid == "orlo-runtime" {
            return ProbeOutcome {
                status: "ONLINE".to_string(),
                latency_ms: Some(0),
                detail: "核心引擎在线".to_string(),
            };
        }
        if !enabled {
            return ProbeOutcome {
                status: "STANDBY_MOCK".to_string(),
                latency_ms: None,
                detail: "未启用实时端口，走本地模拟".to_string(),
            };
        }
        if let Some(script) = cfg
            .get("bridge_script")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Self::probe_visio_bridge(data_dir, script, do_live).await;
        }
        let api_url = cfg
            .get("api_url")
            .and_then(|v| v.as_str())
            .map(|s| s.trim_end_matches('/'));
        let web_url = cfg.get("web_url").and_then(|v| v.as_str());
        let probe_target = api_url
            .map(|a| format!("{}/health", a))
            .or_else(|| web_url.map(String::from));

        if do_live {
            if let Some(target) = probe_target {
                let t0 = Instant::now();
                match self
                    .http_client
                    .get(&target)
                    .timeout(Duration::from_millis(900))
                    .send()
                    .await
                {
                    Ok(resp) => {
                        let lat = t0.elapsed().as_millis() as u64;
                        let code = resp.status().as_u16();
                        if code < 500 {
                            let mut extra = String::new();
                            if tid == "serialkit" {
                                if let Ok(hd) = resp.json::<Value>().await {
                                    let pid_str = hd
                                        .get("pid")
                                        .map(|v| v.to_string())
                                        .unwrap_or_else(|| "?".to_string());
                                    let mut ports_cnt = 0usize;
                                    if let Some(api) = api_url {
                                        if let Ok(pr) = self
                                            .http_client
                                            .get(format!("{}/ports", api))
                                            .timeout(Duration::from_millis(700))
                                            .send()
                                            .await
                                        {
                                            if pr.status().as_u16() == 200 {
                                                if let Ok(pv) = pr.json::<Value>().await {
                                                    ports_cnt = pv
                                                        .get("ports")
                                                        .and_then(|v| v.as_array())
                                                        .map(|a| a.len())
                                                        .unwrap_or(0);
                                                }
                                            }
                                        }
                                    }
                                    extra = format!(" · PID {} · {} 串口", pid_str, ports_cnt);
                                }
                            }
                            return ProbeOutcome {
                                status: "ONLINE".to_string(),
                                latency_ms: Some(lat),
                                detail: format!("HTTP {}{} · {}ms", code, extra, lat),
                            };
                        }
                        return ProbeOutcome {
                            status: "DEGRADED".to_string(),
                            latency_ms: Some(lat),
                            detail: format!("HTTP {}", code),
                        };
                    }
                    Err(e) => {
                        let lat = t0.elapsed().as_millis() as u64;
                        let can_start = cfg
                            .get("uartd_bin")
                            .and_then(|v| v.as_str())
                            .map(|b| Path::new(b).is_file())
                            .unwrap_or(false);
                        let hint = if can_start { "（可一键拉起）" } else { "" };
                        let kind = if e.is_timeout() {
                            "Timeout"
                        } else if e.is_connect() {
                            "ConnectError"
                        } else {
                            "HttpError"
                        };
                        return ProbeOutcome {
                            status: "OFFLINE".to_string(),
                            latency_ms: Some(lat),
                            detail: format!("未响应（{}）{}", kind, hint),
                        };
                    }
                }
            }
        }
        ProbeOutcome {
            status: "CONFIGURED".to_string(),
            latency_ms: None,
            detail: "已配置，待探活".to_string(),
        }
    }

    pub async fn probe_plugins(
        &self,
        data_dir: &Path,
        live_http_probe: bool,
        use_cache: bool,
    ) -> Vec<Value> {
        let tools = load_tools_merged(data_dir);
        let dir_owned = data_dir.to_path_buf();
        let recent_calls = tokio::task::spawn_blocking(move || {
            store::list_recent_tool_calls(&dir_owned, 100)
        })
        .await
        .unwrap_or_default();

        let mut stats_by_tool: HashMap<String, (u64, Option<Value>)> = HashMap::new();
        for tc in recent_calls {
            let tid = tc
                .get("tool_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let entry = stats_by_tool.entry(tid).or_insert((0, None));
            entry.0 += 1;
            if entry.1.is_none() {
                entry.1 = Some(tc);
            }
        }

        let tool_keys: HashSet<String> = tools.keys().cloned().collect();
        let mut cached_map: Option<HashMap<String, ProbeOutcome>> = None;
        if use_cache {
            let guard = self.cache.lock().await;
            if let Some((ts, ref cmap)) = *guard {
                if ts.elapsed() < Duration::from_secs(20)
                    && cmap.keys().cloned().collect::<HashSet<_>>() == tool_keys
                {
                    cached_map = Some(cmap.clone());
                }
            }
        }

        let probe_map = if let Some(cmap) = cached_map {
            cmap
        } else {
            let futs = tools.iter().map(|(tid, cfg)| async move {
                let outcome = match tokio::time::timeout(
                    Duration::from_secs(4),
                    self.probe_one(data_dir, tid, cfg, live_http_probe),
                )
                .await
                {
                    Ok(o) => o,
                    Err(_) => ProbeOutcome {
                        status: "OFFLINE".to_string(),
                        latency_ms: None,
                        detail: "探活超时（>4s）".to_string(),
                    },
                };
                (tid.clone(), outcome)
            });
            let map: HashMap<String, ProbeOutcome> = join_all(futs).await.into_iter().collect();
            if live_http_probe {
                let mut guard = self.cache.lock().await;
                *guard = Some((Instant::now(), map.clone()));
            }
            map
        };

        let mut results = Vec::with_capacity(tools.len());
        for (tid, cfg) in &tools {
            let enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let outcome = probe_map.get(tid).cloned().unwrap_or(ProbeOutcome {
                status: "CONFIGURED".to_string(),
                latency_ms: None,
                detail: String::new(),
            });
            let (total_calls, last_call) = stats_by_tool
                .get(tid)
                .cloned()
                .unwrap_or((0, None));
            results.push(json!({
                "tool_id": tid,
                "id": tid,
                "label": cfg.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(tid),
                "description": cfg.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "enabled": enabled,
                "has_mcp": cfg.get("mcp").map(|m| !m.is_null()).unwrap_or(false),
                "web_url": cfg.get("web_url").cloned().unwrap_or(Value::Null),
                "api_url": cfg.get("api_url").cloned().unwrap_or(Value::Null),
                "has_bridge": cfg.get("bridge_script").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false),
                "has_client_bundle": resolve_plugin_client_script(data_dir, tid).is_some(),
                "ui": cfg.get("ui").cloned().unwrap_or(Value::Null),
                "status": outcome.status,
                "latency_ms": outcome.latency_ms,
                "probe_detail": outcome.detail,
                "detail": outcome.detail,
                "total_calls": total_calls,
                "last_call": last_call.unwrap_or(Value::Null),
            }));
        }
        results
    }

    pub async fn start_serialkit_hub(&self, data_dir: &Path) -> Result<Value, McpError> {
        let tools = load_tools_merged(data_dir);
        let cfg = tools
            .get("serialkit")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let api_url = cfg
            .get("api_url")
            .and_then(|v| v.as_str())
            .unwrap_or("http://127.0.0.1:8787/api")
            .trim_end_matches('/')
            .to_string();
        let base_url = api_url
            .strip_suffix("/api")
            .unwrap_or(&api_url)
            .to_string();
        let health_url = format!("{}/health", api_url);

        if self
            .http_client
            .get(&health_url)
            .timeout(Duration::from_millis(800))
            .send()
            .await
            .map(|r| r.status().as_u16() < 500)
            .unwrap_or(false)
        {
            self.invalidate_cache().await;
            return Ok(json!({ "ok": true, "web_url": base_url, "api_url": api_url }));
        }

        let uartd_bin = cfg
            .get("uartd_bin")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .ok_or_else(|| {
                McpError::bad_request(
                    "未能启动 SerialKit Hub，请确认 registry/local.overrides.json 中 uartd_bin 路径有效。",
                )
            })?;

        let stripped = base_url
            .strip_prefix("http://")
            .or_else(|| base_url.strip_prefix("https://"))
            .unwrap_or(&base_url);
        let (host, port) = match stripped.split_once(':') {
            Some((h, p)) => (h, p),
            None => ("127.0.0.1", "8787"),
        };

        let mut cmd = std::process::Command::new(&uartd_bin);
        cmd.args(["hub", "--host", host, "--port", port, "--port-span", "0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let profiles_dir = data_dir.join("knowledge").join("serialkit_profiles");
        if profiles_dir.is_dir() {
            cmd.env("UART_ORCHESTRATOR_PROFILES", profiles_dir);
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
            cmd.creation_flags(0x00000008 | 0x00000200 | 0x08000000);
        }
        cmd.spawn().map_err(|e| {
            McpError::bad_request(format!("未能拉起 SerialKit Hub: {}", e))
        })?;

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if self
                .http_client
                .get(&health_url)
                .timeout(Duration::from_millis(500))
                .send()
                .await
                .map(|r| r.status().as_u16() < 500)
                .unwrap_or(false)
            {
                self.invalidate_cache().await;
                return Ok(json!({ "ok": true, "web_url": base_url, "api_url": api_url }));
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        Err(McpError::bad_request(
            "未能启动 SerialKit Hub，请确认 registry/local.overrides.json 中 uartd_bin 路径有效。",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_crud_protects_builtin_workflow_runtime() {
        let dir = std::env::temp_dir().join(format!("ade_mcp_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();

        let base = load_mcp_servers(&dir);
        assert_eq!(base.len(), 1);
        assert_eq!(base[0]["name"], "orlo-runtime");
        assert_eq!(base[0]["builtin"], true);

        assert_eq!(
            upsert_mcp_server(
                &dir,
                McpServerUpsertInput {
                    name: "orlo-runtime".to_string(),
                    label: String::new(),
                    description: String::new(),
                    command: "evil".to_string(),
                    args: vec![],
                    env: HashMap::new(),
                    enabled: true,
                }
            )
            .unwrap_err()
            .status_code,
            400
        );
        assert_eq!(
            patch_mcp_server(&dir, "orlo-runtime", McpServerPatchInput::default())
                .unwrap_err()
                .status_code,
            400
        );
        assert_eq!(
            delete_mcp_server(&dir, "orlo-runtime")
                .unwrap_err()
                .status_code,
            400
        );

        let after_add = upsert_mcp_server(
            &dir,
            McpServerUpsertInput {
                name: "demo-mcp".to_string(),
                label: "Demo".to_string(),
                description: "desc".to_string(),
                command: "node".to_string(),
                args: vec!["server.js".to_string()],
                env: HashMap::from([("FOO".to_string(), "bar".to_string())]),
                enabled: true,
            },
        )
        .unwrap();
        assert!(after_add.iter().any(|s| s["name"] == "demo-mcp"));

        let after_patch = patch_mcp_server(
            &dir,
            "demo-mcp",
            McpServerPatchInput {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let demo = after_patch
            .iter()
            .find(|s| s["name"] == "demo-mcp")
            .unwrap();
        assert_eq!(demo["enabled"], false);

        let after_del = delete_mcp_server(&dir, "demo-mcp").unwrap();
        assert!(!after_del.iter().any(|s| s["name"] == "demo-mcp"));
        assert_eq!(
            delete_mcp_server(&dir, "demo-mcp")
                .unwrap_err()
                .status_code,
            404
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
