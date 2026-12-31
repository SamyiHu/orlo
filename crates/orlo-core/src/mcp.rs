//! MCP Server registry CRUD, concurrent plugin health probing, and SerialKit hub launcher.
//!
//! Note: `dsh-visio` (`bridge_script`) is an external standalone Python bridge plugin decoupled
//! from the core Rust engine. Core plugin management and HTTP probes require zero Python.

use crate::paths::norm_slash;
use crate::settings::{augmented_search_dirs, find_executable_in_dirs};
use crate::store;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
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

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct ExternalPluginUpsertInput {
    #[serde(alias = "id")]
    pub tool_id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub web_url: Option<String>,
    #[serde(default)]
    pub api_url: Option<String>,
    #[serde(default)]
    pub bridge_script: Option<String>,
    #[serde(default)]
    pub client_script: Option<String>,
    #[serde(default)]
    pub ui: Option<Value>,
    #[serde(default)]
    pub mcp: Option<Value>,
    #[serde(default)]
    pub native_dock: Option<Value>,
    #[serde(default)]
    pub embedded_webview: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct ExternalPluginPatchInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub web_url: Option<String>,
    #[serde(default)]
    pub api_url: Option<String>,
    #[serde(default)]
    pub bridge_script: Option<String>,
    #[serde(default)]
    pub client_script: Option<String>,
    #[serde(default)]
    pub ui: Option<Value>,
    #[serde(default)]
    pub mcp: Option<Value>,
    #[serde(default)]
    pub native_dock: Option<Value>,
    #[serde(default)]
    pub embedded_webview: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct ExternalPluginImportInput {
    #[serde(default)]
    pub json: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

fn default_true() -> bool {
    true
}

pub fn load_builtin_tool_ids(data_dir: &Path) -> HashSet<String> {
    let p = data_dir.join("registry").join("tools.json");
    let Ok(text) = fs::read_to_string(&p) else {
        return HashSet::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&text) else {
        return HashSet::new();
    };
    val.get("tools")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default()
}

fn validate_plugin_id(raw: &str) -> Result<String, McpError> {
    let tid = raw.trim();
    if tid.is_empty() {
        return Err(McpError::bad_request("插件 ID 不能为空"));
    }
    if tid == "orlo-runtime" {
        return Err(McpError::bad_request("内置核心引擎 orlo-runtime 不可修改或覆盖"));
    }
    if tid.len() > 64 || tid.starts_with('.') || tid.contains("..") {
        return Err(McpError::bad_request("插件 ID 格式不合法（仅允许 1-64 位英文、数字、-、_、.）"));
    }
    if !tid
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(McpError::bad_request("插件 ID 仅允许英文、数字、-、_、."));
    }
    Ok(tid.to_string())
}

fn sanitize_optional_url(raw: Option<&str>) -> Result<Option<String>, McpError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err(McpError::bad_request(format!(
            "服务地址必须以 http:// 或 https:// 开头: {}",
            trimmed
        )));
    }
    Ok(Some(trimmed.to_string()))
}

fn read_local_overrides_doc(data_dir: &Path) -> Result<Map<String, Value>, McpError> {
    let p = data_dir.join("registry").join("local.overrides.json");
    if !p.exists() {
        return Ok(Map::new());
    }
    let text = fs::read_to_string(&p)
        .map_err(|e| McpError::internal(format!("读取 local.overrides.json 失败: {}", e)))?;
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    let val: Value = serde_json::from_str(&text)
        .map_err(|e| McpError::bad_request(format!("local.overrides.json JSON 格式错误: {}", e)))?;
    val.as_object()
        .cloned()
        .ok_or_else(|| McpError::bad_request("local.overrides.json 根节点必须为 JSON 对象"))
}

fn write_local_overrides_doc(data_dir: &Path, doc: &Map<String, Value>) -> Result<(), McpError> {
    let reg_dir = data_dir.join("registry");
    fs::create_dir_all(&reg_dir)
        .map_err(|e| McpError::internal(format!("创建 registry 目录失败: {}", e)))?;
    let p = reg_dir.join("local.overrides.json");
    let text = serde_json::to_string_pretty(&Value::Object(doc.clone()))
        .map_err(|e| McpError::internal(e.to_string()))?;
    fs::write(&p, format!("{}\n", text))
        .map_err(|e| McpError::internal(format!("写入 local.overrides.json 失败: {}", e)))
}

fn resolve_relative_script_field(obj: &mut Map<String, Value>, field: &str, base_dir: &Path) {
    if let Some(raw) = obj
        .get(field)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
    {
        let p = PathBuf::from(&raw);
        if !p.is_absolute() {
            let joined = base_dir.join(&p);
            if joined.exists() {
                obj.insert(field.to_string(), json!(joined.to_string_lossy().to_string()));
            }
        }
    }
}

fn normalize_imported_tool_entry(
    raw_id: &str,
    raw_obj: &Map<String, Value>,
    base_dir: Option<&Path>,
) -> Result<(String, Map<String, Value>), McpError> {
    let tid = validate_plugin_id(raw_id)?;
    let mut cleaned = raw_obj.clone();
    cleaned.remove("tool_id");
    cleaned.remove("id");

    if let Some(u) = cleaned.get("web_url").and_then(|v| v.as_str()) {
        if let Some(ok_url) = sanitize_optional_url(Some(u))? {
            cleaned.insert("web_url".to_string(), json!(ok_url));
        } else {
            cleaned.insert("web_url".to_string(), Value::Null);
        }
    }
    if let Some(u) = cleaned.get("api_url").and_then(|v| v.as_str()) {
        if let Some(ok_url) = sanitize_optional_url(Some(u))? {
            cleaned.insert("api_url".to_string(), json!(ok_url));
        } else {
            cleaned.insert("api_url".to_string(), Value::Null);
        }
    }
    if let Some(dir) = base_dir {
        resolve_relative_script_field(&mut cleaned, "bridge_script", dir);
        resolve_relative_script_field(&mut cleaned, "client_script", dir);
        if let Some(Value::Object(ui_obj)) = cleaned.get_mut("ui") {
            resolve_relative_script_field(ui_obj, "client_script", dir);
        }
    }
    if !cleaned.contains_key("enabled") {
        cleaned.insert("enabled".to_string(), json!(true));
    }
    if cleaned
        .get("label")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        let fallback = cleaned
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&tid)
            .to_string();
        cleaned.insert("label".to_string(), json!(fallback));
    }
    Ok((tid, cleaned))
}

fn parse_plugins_json_entries(
    raw_json: &str,
    base_dir: Option<&Path>,
) -> Result<Vec<(String, Map<String, Value>)>, McpError> {
    let val: Value = serde_json::from_str(raw_json.trim())
        .map_err(|e| McpError::bad_request(format!("插件 JSON 解析失败: {}", e)))?;

    let mut entries: Vec<(String, Map<String, Value>)> = Vec::new();
    if let Some(tools_obj) = val.get("tools").and_then(|v| v.as_object()) {
        for (tid, cfg) in tools_obj {
            if tid == "orlo-runtime" {
                continue;
            }
            if let Some(obj) = cfg.as_object() {
                entries.push(normalize_imported_tool_entry(tid, obj, base_dir)?);
            }
        }
    } else if let Some(arr) = val.as_array() {
        for item in arr {
            let obj = item
                .as_object()
                .ok_or_else(|| McpError::bad_request("插件数组元素必须为 JSON 对象"))?;
            let raw_id = obj
                .get("tool_id")
                .or_else(|| obj.get("id"))
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if raw_id == "orlo-runtime" {
                continue;
            }
            entries.push(normalize_imported_tool_entry(raw_id, obj, base_dir)?);
        }
    } else if let Some(obj) = val.as_object() {
        let raw_id = obj
            .get("tool_id")
            .or_else(|| obj.get("id"))
            .or_else(|| obj.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !raw_id.is_empty() {
            entries.push(normalize_imported_tool_entry(raw_id, obj, base_dir)?);
        } else {
            // Map of { "<plugin_id>": { "label": ..., "web_url": ... } }
            for (k, v) in obj {
                if k == "orlo-runtime" {
                    continue;
                }
                if let Some(child) = v.as_object() {
                    entries.push(normalize_imported_tool_entry(k, child, base_dir)?);
                }
            }
        }
    }

    if entries.is_empty() {
        return Err(McpError::bad_request(
            "未识别到有效插件条目（支持 { \"tools\": { ... } }、单插件 JSON 对象或插件数组）",
        ));
    }
    Ok(entries)
}

pub fn upsert_external_plugin(
    data_dir: &Path,
    input: ExternalPluginUpsertInput,
) -> Result<String, McpError> {
    let tid = validate_plugin_id(&input.tool_id)?;
    let web_url = sanitize_optional_url(input.web_url.as_deref())?;
    let api_url = sanitize_optional_url(input.api_url.as_deref())?;

    let mut doc = read_local_overrides_doc(data_dir)?;
    let tools_val = doc
        .entry("tools".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !tools_val.is_object() {
        *tools_val = Value::Object(Map::new());
    }
    let Some(tools_map) = tools_val.as_object_mut() else {
        return Err(McpError::internal("tools section is not a JSON object"));
    };
    let entry_val = tools_map
        .entry(tid.clone())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry_val.is_object() {
        *entry_val = Value::Object(Map::new());
    }
    let Some(obj) = entry_val.as_object_mut() else {
        return Err(McpError::internal("tool entry is not a JSON object"));
    };

    if let Some(enabled) = input.enabled {
        obj.insert("enabled".to_string(), json!(enabled));
    } else if !obj.contains_key("enabled") {
        obj.insert("enabled".to_string(), json!(true));
    }
    if let Some(label) = input.label {
        let lt = label.trim();
        if !lt.is_empty() {
            obj.insert("label".to_string(), json!(lt));
        }
    }
    if let Some(desc) = input.description {
        obj.insert("description".to_string(), json!(desc.trim()));
    }
    if input.web_url.is_some() {
        obj.insert(
            "web_url".to_string(),
            web_url.map(|u| json!(u)).unwrap_or(Value::Null),
        );
    }
    if input.api_url.is_some() {
        obj.insert(
            "api_url".to_string(),
            api_url.map(|u| json!(u)).unwrap_or(Value::Null),
        );
    }
    if let Some(bs) = input.bridge_script {
        let trimmed = bs.trim();
        obj.insert(
            "bridge_script".to_string(),
            if trimmed.is_empty() {
                Value::Null
            } else {
                json!(trimmed)
            },
        );
    }
    if let Some(cs) = input.client_script {
        let trimmed = cs.trim();
        obj.insert(
            "client_script".to_string(),
            if trimmed.is_empty() {
                Value::Null
            } else {
                json!(trimmed)
            },
        );
    }
    if let Some(ui_val) = input.ui {
        obj.insert("ui".to_string(), ui_val);
    }
    if let Some(mcp_val) = input.mcp {
        obj.insert("mcp".to_string(), mcp_val);
    }
    if let Some(nd_val) = input.native_dock {
        obj.insert("native_dock".to_string(), nd_val);
    }
    if let Some(ew_val) = input.embedded_webview {
        obj.insert("embedded_webview".to_string(), ew_val);
    }

    write_local_overrides_doc(data_dir, &doc)?;
    crate::skills::invalidate_skills_cache();
    Ok(tid)
}

pub fn patch_external_plugin(
    data_dir: &Path,
    tool_id: &str,
    patch: ExternalPluginPatchInput,
) -> Result<String, McpError> {
    let tid = validate_plugin_id(tool_id)?;
    let merged = load_tools_merged(data_dir);
    if !merged.contains_key(&tid) {
        return Err(McpError::not_found(format!("未找到插件: {}", tid)));
    }
    upsert_external_plugin(
        data_dir,
        ExternalPluginUpsertInput {
            tool_id: tid,
            label: patch.label,
            description: patch.description,
            enabled: patch.enabled,
            web_url: patch.web_url,
            api_url: patch.api_url,
            bridge_script: patch.bridge_script,
            client_script: patch.client_script,
            ui: patch.ui,
            mcp: patch.mcp,
            native_dock: patch.native_dock,
            embedded_webview: patch.embedded_webview,
        },
    )
}

pub fn delete_external_plugin(data_dir: &Path, tool_id: &str) -> Result<(), McpError> {
    crate::plugin_hub::uninstall_plugin(data_dir, tool_id).map(|_| ())
}

pub fn import_external_plugins(
    data_dir: &Path,
    input: ExternalPluginImportInput,
) -> Result<Vec<String>, McpError> {
    let mut entries: Vec<(String, Map<String, Value>)> = Vec::new();

    if let Some(raw_path) = input
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(raw_path);
        if !p.exists() {
            return Err(McpError::not_found(format!("路径不存在: {}", raw_path)));
        }
        if p.is_file() {
            let fname_lower = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if fname_lower.ends_with(".zip")
                || fname_lower.ends_with(".tgz")
                || fname_lower.ends_with(".tar.gz")
            {
                let bytes = fs::read(&p)
                    .map_err(|e| McpError::bad_request(format!("读取插件压缩包失败: {}", e)))?;
                let managed_root = crate::plugin_hub::managed_plugins_root(data_dir);
                fs::create_dir_all(&managed_root)
                    .map_err(|e| McpError::internal(format!("创建托管插件目录失败: {}", e)))?;
                let staging_dir =
                    managed_root.join(format!(".staging-import-{}", uuid::Uuid::new_v4().simple()));
                crate::plugin_hub::extract_archive_bytes(&fname_lower, &bytes, &staging_dir)
                    .map_err(McpError::bad_request)?;
                let pre = match crate::plugin_hub::inspect_plugin_directory(&staging_dir, None) {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = fs::remove_dir_all(&staging_dir);
                        return Err(e);
                    }
                };
                let primary_id = pre[0].0.clone();
                let final_dir = managed_root.join(&primary_id);
                if final_dir.exists() {
                    let _ = fs::remove_dir_all(&final_dir);
                }
                fs::rename(&staging_dir, &final_dir)
                    .map_err(|e| McpError::internal(format!("移动解压目录失败: {}", e)))?;
                entries = crate::plugin_hub::inspect_plugin_directory(&final_dir, None)?;
                let dir_slash = crate::paths::norm_slash(
                    &fs::canonicalize(&final_dir).unwrap_or(final_dir),
                );
                for (_tid, obj) in entries.iter_mut() {
                    let ver = obj
                        .get("version")
                        .and_then(|v| v.as_str())
                        .unwrap_or("0.1.0")
                        .to_string();
                    obj.insert(
                        "_install".to_string(),
                        json!({
                            "managed": true,
                            "install_dir": dir_slash,
                            "version": ver,
                            "source_kind": "archive",
                            "asset_name": p.file_name().and_then(|n| n.to_str()).unwrap_or("plugin.zip"),
                        }),
                    );
                }
            } else {
                let text = fs::read_to_string(&p)
                    .map_err(|e| McpError::bad_request(format!("读取配置文件失败: {}", e)))?;
                entries = parse_plugins_json_entries(&text, p.parent())?;
            }
        } else if p.is_dir() {
            let canon_dir = fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
            entries = crate::plugin_hub::inspect_plugin_directory(&canon_dir, None)?;
            let dir_slash = crate::paths::norm_slash(&canon_dir);
            for (_tid, obj) in entries.iter_mut() {
                let ver = obj
                    .get("version")
                    .and_then(|v| v.as_str())
                    .unwrap_or("0.1.0")
                    .to_string();
                obj.insert(
                    "_install".to_string(),
                    json!({
                        "managed": false,
                        "install_dir": dir_slash,
                        "version": ver,
                        "source_kind": "local_dir",
                    }),
                );
            }
        }
    } else if let Some(raw_json) = input
        .json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entries = parse_plugins_json_entries(raw_json, None)?;
    } else {
        return Err(McpError::bad_request("请提供插件 JSON 配置或本地文件/目录路径"));
    }

    let mut doc = read_local_overrides_doc(data_dir)?;
    let tools_val = doc
        .entry("tools".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !tools_val.is_object() {
        *tools_val = Value::Object(Map::new());
    }
    let Some(tools_map) = tools_val.as_object_mut() else {
        return Err(McpError::internal("tools section is not a JSON object"));
    };

    let mut imported_ids = Vec::with_capacity(entries.len());
    for (tid, cfg_obj) in entries {
        if let Some(Value::Object(existing)) = tools_map.get_mut(&tid) {
            for (k, v) in cfg_obj {
                existing.insert(k, v);
            }
        } else {
            tools_map.insert(tid.clone(), Value::Object(cfg_obj));
        }
        imported_ids.push(tid);
    }

    write_local_overrides_doc(data_dir, &doc)?;
    crate::skills::invalidate_skills_cache();
    Ok(imported_ids)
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
    env_sig: String,
    child: Child,
    stdin: ChildStdin,
    stdout_lines: Lines<BufReader<ChildStdout>>,
    last_used: Instant,
}

impl BridgeWorker {
    fn spawn(
        py_path: &Path,
        script_path: &Path,
        extra_env: &[(String, String)],
        env_sig: String,
    ) -> Result<Self, McpError> {
        let mut cmd = Command::new(py_path);
        cmd.arg(script_path)
            .arg("--serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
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
            env_sig,
            child,
            stdin,
            stdout_lines,
            last_used: Instant::now(),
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

    pub fn active_worker_count(&self) -> usize {
        let Ok(slots) = self.slots.try_lock() else {
            return 0;
        };
        slots
            .values()
            .filter(|slot| slot.try_lock().map(|g| g.is_some()).unwrap_or(false))
            .count()
    }

    /// Terminates external `--serve` bridge child processes idle longer than `ttl` (or exited).
    pub async fn reap_idle_workers(&self, ttl: Duration) -> usize {
        let slot_list: Vec<Arc<AsyncMutex<Option<BridgeWorker>>>> = {
            self.slots.lock().await.values().cloned().collect()
        };
        let mut reaped = 0usize;
        for slot in slot_list {
            let Ok(mut guard) = slot.try_lock() else {
                continue;
            };
            let should_reap = match guard.as_mut() {
                Some(w) => !w.is_alive() || w.last_used.elapsed() >= ttl,
                None => false,
            };
            if should_reap {
                if let Some(mut old) = guard.take() {
                    let _ = old.child.kill().await;
                    reaped += 1;
                }
            }
        }
        reaped
    }

    pub async fn shutdown_all(&self) {
        let slot_list: Vec<Arc<AsyncMutex<Option<BridgeWorker>>>> = {
            self.slots.lock().await.values().cloned().collect()
        };
        for slot in slot_list {
            let mut guard = slot.lock().await;
            if let Some(mut worker) = guard.take() {
                let _ = worker.child.kill().await;
            }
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
        self.invoke_with_env(data_dir, tool_id, payload, &[]).await
    }

    pub async fn invoke_with_env(
        &self,
        data_dir: &Path,
        tool_id: &str,
        payload: Value,
        extra_env: &[(String, String)],
    ) -> Result<Value, McpError> {
        if !payload.is_object() {
            return Err(McpError::bad_request("Bridge request body must be a JSON object"));
        }
        let timeout_secs = payload
            .get("timeout_sec")
            .and_then(|v| v.as_u64())
            .map(|s| s.clamp(5, 300))
            .unwrap_or(25);
        let script_path = resolve_plugin_bridge_script(data_dir, tool_id)?;
        let (dirs, _) = augmented_search_dirs(data_dir);
        let py_path = find_executable_in_dirs("python", &dirs)
            .or_else(|| find_executable_in_dirs("python3", &dirs))
            .or_else(|| find_executable_in_dirs("py", &dirs))
            .ok_or_else(|| McpError::internal("Python interpreter not found for external bridge plugin"))?;

        let mut env_pairs: Vec<(String, String)> = vec![
            ("ORLO_ROOT".to_string(), norm_slash(&fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf()))),
            ("ORLO_PLUGIN_ID".to_string(), tool_id.trim().to_string()),
        ];
        for (k, v) in extra_env {
            if !k.trim().is_empty() {
                env_pairs.push((k.clone(), v.clone()));
            }
        }
        env_pairs.sort_by(|a, b| a.0.cmp(&b.0));
        let env_sig = env_pairs
            .iter()
            .map(|(k, v)| format!("{}={}", k, v))
            .collect::<Vec<_>>()
            .join("\n");

        let req_line = format!(
            "{}\n",
            serde_json::to_string(&payload).map_err(|e| McpError::bad_request(e.to_string()))?
        );

        let slot = self.slot_for(tool_id).await;
        let mut guard = slot.lock().await;

        // Try warm worker first; if it fails (crashed/closed/env changed), respawn once transparently
        for attempt in 0..2 {
            let need_spawn = match guard.as_mut() {
                Some(w) => !(w.script_path == script_path && w.env_sig == env_sig && w.is_alive()),
                None => true,
            };
            if need_spawn {
                if let Some(mut old) = guard.take() {
                    let _ = old.child.kill().await;
                }
                *guard = Some(BridgeWorker::spawn(&py_path, &script_path, &env_pairs, env_sig.clone())?);
            }
            let worker = guard.as_mut().expect("worker spawned");
            worker.last_used = Instant::now();
            let res = tokio::time::timeout(Duration::from_secs(timeout_secs), worker.roundtrip(&req_line)).await;
            match res {
                Ok(Ok(line)) => {
                    worker.last_used = Instant::now();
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
                    return Err(McpError::internal(format!("Bridge script timed out (>{}s)", timeout_secs)));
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
        "label": "Orlo 核心引擎",
        "description": "内置工作流运行、状态检视、知识库检索与进化提案 MCP（所有对话自动挂载）",
        "command": "wf",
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
        let mcp_enabled = cfg_obj
            .get("mcp_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| cfg_obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false));
        servers.push(json!({
            "name": tid,
            "label": cfg_obj.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(&tid),
            "description": cfg_obj.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "command": cmd,
            "args": args,
            "env": env_map,
            "enabled": mcp_enabled,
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
    if let Some(target) = existing
        .iter_mut()
        .find(|s| s.get("name").and_then(|v| v.as_str()) == Some(name))
    {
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
        return Ok(load_mcp_servers(data_dir));
    }

    // Support toggling/patching MCP entries originating from tools.json via local.overrides.json
    let merged_tools = load_tools_merged(data_dir);
    let has_tool_mcp = merged_tools
        .get(name)
        .and_then(|v| v.get("mcp"))
        .map(|m| m.is_object())
        .unwrap_or(false);
    if !has_tool_mcp {
        return Err(McpError::not_found(format!("未找到 MCP 服务: {}", name)));
    }
    let mut doc = read_local_overrides_doc(data_dir)?;
    let tools_val = doc
        .entry("tools".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !tools_val.is_object() {
        *tools_val = Value::Object(Map::new());
    }
    let Some(tools_map) = tools_val.as_object_mut() else {
        return Err(McpError::internal("tools section is not a JSON object"));
    };
    let entry = tools_map
        .entry(name.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    let Some(obj) = entry.as_object_mut() else {
        return Err(McpError::internal("tool entry is not a JSON object"));
    };
    if let Some(en) = patch.enabled {
        obj.insert("mcp_enabled".to_string(), json!(en));
    }
    if let Some(lbl) = patch.label {
        if !lbl.trim().is_empty() {
            obj.insert("label".to_string(), json!(lbl.trim()));
        }
    }
    if let Some(desc) = patch.description {
        obj.insert("description".to_string(), json!(desc.trim()));
    }
    write_local_overrides_doc(data_dir, &doc)?;
    Ok(load_mcp_servers(data_dir))
}

pub fn import_mcp_servers(
    data_dir: &Path,
    raw_json: &str,
) -> Result<(Vec<String>, Vec<Value>), McpError> {
    let val: Value = serde_json::from_str(raw_json.trim())
        .map_err(|e| McpError::bad_request(format!("MCP JSON 解析失败: {}", e)))?;

    let mut parsed_items: Vec<McpServerUpsertInput> = Vec::new();
    let parse_obj = |name_hint: &str, obj: &Map<String, Value>| -> Option<McpServerUpsertInput> {
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(name_hint)
            .trim();
        let command = obj
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if name.is_empty() || name == "orlo-runtime" || command.is_empty() {
            return None;
        }
        let args: Vec<String> = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let mut env = HashMap::new();
        if let Some(em) = obj.get("env").and_then(|v| v.as_object()) {
            for (k, v) in em {
                if !k.trim().is_empty() {
                    env.insert(
                        k.trim().to_string(),
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string()),
                    );
                }
            }
        }
        Some(McpServerUpsertInput {
            name: name.to_string(),
            label: obj
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or(name)
                .to_string(),
            description: obj
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            command: command.to_string(),
            args,
            env,
            enabled: obj
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
        })
    };

    if let Some(map) = val
        .get("mcpServers")
        .or_else(|| val.get("mcp_servers"))
        .and_then(|v| v.as_object())
    {
        for (k, v) in map {
            if let Some(obj) = v.as_object() {
                if let Some(item) = parse_obj(k, obj) {
                    parsed_items.push(item);
                }
            }
        }
    } else if let Some(arr) = val
        .get("servers")
        .and_then(|v| v.as_array())
        .or_else(|| val.as_array())
    {
        for v in arr {
            if let Some(obj) = v.as_object() {
                if let Some(item) = parse_obj("", obj) {
                    parsed_items.push(item);
                }
            }
        }
    } else if let Some(obj) = val.as_object() {
        if let Some(item) = parse_obj("", obj) {
            parsed_items.push(item);
        } else {
            for (k, v) in obj {
                if let Some(child) = v.as_object() {
                    if let Some(item) = parse_obj(k, child) {
                        parsed_items.push(item);
                    }
                }
            }
        }
    }

    if parsed_items.is_empty() {
        return Err(McpError::bad_request(
            "未识别到有效 MCP 服务配置（支持 mcpServers / servers / 单对象 JSON）",
        ));
    }

    let mut imported_names = Vec::with_capacity(parsed_items.len());
    let mut latest = Vec::new();
    for item in parsed_items {
        imported_names.push(item.name.clone());
        latest = upsert_mcp_server(data_dir, item)?;
    }
    Ok((imported_names, latest))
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
                detail: "已停用".to_string(),
            };
        }
        if let Some(script) = cfg
            .get("bridge_script")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            let outcome = Self::probe_visio_bridge(data_dir, script, do_live).await;
            if outcome.status == "OFFLINE" && resolve_plugin_client_script(data_dir, tid).is_some() {
                return ProbeOutcome {
                    status: "ONLINE".to_string(),
                    latency_ms: Some(0),
                    detail: format!("原生模块就绪（{}）", outcome.detail),
                };
            }
            return outcome;
        }
        if resolve_plugin_client_script(data_dir, tid).is_some()
            && cfg.get("web_url").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").is_empty()
            && cfg.get("api_url").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").is_empty()
        {
            return ProbeOutcome {
                status: "ONLINE".to_string(),
                latency_ms: Some(0),
                detail: "原生模块就绪".to_string(),
            };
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

        let builtin_ids = load_builtin_tool_ids(data_dir);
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
            let bundled_skills: Vec<String> =
                crate::plugin_hub::resolve_plugin_root_dir(data_dir, cfg)
                    .map(|pdir| {
                        crate::plugin_hub::discover_bundled_skill_files(&pdir)
                            .into_iter()
                            .map(|(name, _)| name)
                            .collect::<Vec<_>>()
                    })
                    .filter(|v| !v.is_empty())
                    .or_else(|| {
                        cfg.get("bundled_skills")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.as_str().map(String::from))
                                    .collect()
                            })
                    })
                    .unwrap_or_default();
            results.push(json!({
                "tool_id": tid,
                "id": tid,
                "label": cfg.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(tid),
                "description": cfg.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "enabled": enabled,
                "builtin": tid == "orlo-runtime",
                "is_custom": !builtin_ids.contains(tid),
                "has_mcp": cfg.get("mcp").map(|m| !m.is_null()).unwrap_or(false),
                "web_url": cfg.get("web_url").cloned().unwrap_or(Value::Null),
                "api_url": cfg.get("api_url").cloned().unwrap_or(Value::Null),
                "bridge_script": cfg.get("bridge_script").cloned().unwrap_or(Value::Null),
                "client_script": cfg.get("client_script").cloned().unwrap_or(Value::Null),
                "has_bridge": cfg.get("bridge_script").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false),
                "has_client_bundle": resolve_plugin_client_script(data_dir, tid).is_some(),
                "has_native_dock": cfg.get("native_dock").is_some_and(|v| v.is_object()),
                "has_embedded_webview": cfg
                    .get("embedded_webview")
                    .and_then(|v| v.as_object())
                    .map(|o| o.get("enabled").and_then(|b| b.as_bool()).unwrap_or(true))
                    .unwrap_or(false),
                "ui": cfg.get("ui").cloned().unwrap_or(Value::Null),
                "version": cfg
                    .get("_install")
                    .and_then(|m| m.get("version"))
                    .or_else(|| cfg.get("version"))
                    .cloned()
                    .unwrap_or(Value::Null),
                "author": cfg.get("author").cloned().unwrap_or(Value::Null),
                "homepage": cfg.get("homepage").cloned().unwrap_or(Value::Null),
                "tags": cfg.get("tags").cloned().unwrap_or_else(|| json!([])),
                "bundled_skills": bundled_skills,
                "install_meta": cfg.get("_install").cloned().unwrap_or(Value::Null),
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

    #[test]
    fn external_plugin_crud_toggle_and_import_works() {
        let dir = std::env::temp_dir().join(format!("ade_ext_plugin_test_{}", uuid::Uuid::new_v4()));
        let reg = dir.join("registry");
        fs::create_dir_all(&reg).unwrap();
        fs::write(
            reg.join("tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "orlo-runtime": { "enabled": true, "label": "Core" },
                    "sample-builtin": { "enabled": false, "label": "Sample Builtin", "web_url": "http://127.0.0.1:9001" }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        // Pre-populate unrelated key in local.overrides.json to confirm preservation
        fs::write(
            reg.join("local.overrides.json"),
            serde_json::to_string_pretty(&json!({ "acp_providers": { "custom": {} } })).unwrap(),
        )
        .unwrap();

        // Protect orlo-runtime
        assert_eq!(
            patch_external_plugin(
                &dir,
                "orlo-runtime",
                ExternalPluginPatchInput { enabled: Some(false), ..Default::default() }
            )
            .unwrap_err()
            .status_code,
            400
        );
        // Protect built-in template from deletion
        assert_eq!(
            delete_external_plugin(&dir, "sample-builtin")
                .unwrap_err()
                .status_code,
            400
        );

        // Toggle built-in plugin ON via local.overrides.json
        patch_external_plugin(
            &dir,
            "sample-builtin",
            ExternalPluginPatchInput { enabled: Some(true), ..Default::default() },
        )
        .unwrap();
        let merged = load_tools_merged(&dir);
        assert_eq!(merged["sample-builtin"]["enabled"], true);

        // Import via JSON snippet
        let ids = import_external_plugins(
            &dir,
            ExternalPluginImportInput {
                json: Some(
                    r#"{"tools":{"demo-web":{"label":"Demo Web","web_url":"http://127.0.0.1:9123","enabled":true}}}"#
                        .to_string(),
                ),
                path: None,
            },
        )
        .unwrap();
        assert_eq!(ids, vec!["demo-web".to_string()]);

        // Import via local plugin directory auto-discovery (client.js + bridge)
        let ext_dir = dir.join("my-dsh-tool");
        fs::create_dir_all(&ext_dir).unwrap();
        fs::write(ext_dir.join("client.js"), "// module").unwrap();
        fs::write(ext_dir.join("my_bridge.py"), "# bridge").unwrap();
        let dir_ids = import_external_plugins(
            &dir,
            ExternalPluginImportInput {
                json: None,
                path: Some(ext_dir.to_string_lossy().to_string()),
            },
        )
        .unwrap();
        assert_eq!(dir_ids, vec!["my-dsh-tool".to_string()]);
        let merged2 = load_tools_merged(&dir);
        assert!(merged2["my-dsh-tool"]["client_script"].as_str().unwrap().ends_with("client.js"));
        assert!(merged2["my-dsh-tool"]["bridge_script"].as_str().unwrap().ends_with("my_bridge.py"));

        // Verify sibling acp_providers key was preserved in local.overrides.json
        let raw_ov: Value =
            serde_json::from_str(&fs::read_to_string(reg.join("local.overrides.json")).unwrap())
                .unwrap();
        assert!(raw_ov.get("acp_providers").is_some());

        // Delete custom plugin cleanly
        delete_external_plugin(&dir, "demo-web").unwrap();
        assert!(!load_tools_merged(&dir).contains_key("demo-web"));

        // native_dock + header/split_pane UI fields round-trip across upsert, partial patch, and import
        let nd_cfg = json!({
            "exe_names": ["sample-app.exe"],
            "window_classes": ["SampleWindowClass"],
            "search_subpaths": ["Vendor/Sample/sample-app.exe"]
        });
        let ui_cfg = json!({
            "surface": ["header", "split_pane", "dock", "floating"],
            "renderer": "client_js",
            "dock_enabled": true,
            "dock_label": "示例",
            "dock_action": "split_pane",
            "header_enabled": true,
            "header_icon": "globe",
            "header_label": "示例工具",
            "header_order": 15,
            "header_action": "split_pane",
            "split_pane_enabled": true,
            "split_pane_title": "示例分栏",
            "split_pane_default_width": 520
        });
        upsert_external_plugin(
            &dir,
            ExternalPluginUpsertInput {
                tool_id: "sample-dock-plugin".to_string(),
                label: Some("Sample Dock Plugin".to_string()),
                enabled: Some(true),
                ui: Some(ui_cfg.clone()),
                native_dock: Some(nd_cfg.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        // Partial patch (toggle enabled only) MUST preserve native_dock and ui
        patch_external_plugin(
            &dir,
            "sample-dock-plugin",
            ExternalPluginPatchInput {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let after_nd_patch = load_tools_merged(&dir);
        assert_eq!(after_nd_patch["sample-dock-plugin"]["enabled"], false);
        assert_eq!(after_nd_patch["sample-dock-plugin"]["native_dock"], nd_cfg);
        assert_eq!(after_nd_patch["sample-dock-plugin"]["ui"], ui_cfg);

        // Import JSON preserving native_dock & embedded_webview
        let imp_nd = import_external_plugins(
            &dir,
            ExternalPluginImportInput {
                json: Some(
                    json!({
                        "tool_id": "imported-dock",
                        "label": "Imported Dock",
                        "enabled": true,
                        "ui": ui_cfg,
                        "native_dock": nd_cfg,
                        "embedded_webview": { "enabled": true }
                    })
                    .to_string(),
                ),
                path: None,
            },
        )
        .unwrap();
        assert_eq!(imp_nd, vec!["imported-dock".to_string()]);
        let merged_imp = load_tools_merged(&dir);
        assert_eq!(merged_imp["imported-dock"]["native_dock"], nd_cfg);
        assert_eq!(merged_imp["imported-dock"]["embedded_webview"], json!({ "enabled": true }));
        assert_eq!(merged_imp["imported-dock"]["ui"]["header_action"], "split_pane");

        // probe_plugins exposes boolean has_native_dock & has_embedded_webview without leaking raw native_dock paths
        let rt = tokio::runtime::Runtime::new().unwrap();
        let probed = rt.block_on(async {
            let mgr = PluginProbeManager::new();
            mgr.probe_plugins(&dir, false, false).await
        });
        let imp_entry = probed
            .iter()
            .find(|p| p["tool_id"] == "imported-dock")
            .expect("imported-dock in probe_plugins");
        assert_eq!(imp_entry["has_native_dock"], true);
        assert_eq!(imp_entry["has_embedded_webview"], true);
        assert!(imp_entry.get("native_dock").is_none());
        let no_nd_entry = probed
            .iter()
            .find(|p| p["tool_id"] == "sample-builtin")
            .expect("sample-builtin in probe_plugins");
        assert_eq!(no_nd_entry["has_native_dock"], false);
        assert_eq!(no_nd_entry["has_embedded_webview"], false);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_tools_json_toggle_and_import_works() {
        let dir = std::env::temp_dir().join(format!("ade_mcp_toggle_test_{}", uuid::Uuid::new_v4()));
        let reg = dir.join("registry");
        fs::create_dir_all(&reg).unwrap();
        fs::write(
            reg.join("tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": {
                    "tool-mcp": {
                        "enabled": false,
                        "label": "Tool MCP",
                        "mcp": { "command": "node", "args": ["tool.js"] }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let patched = patch_mcp_server(
            &dir,
            "tool-mcp",
            McpServerPatchInput { enabled: Some(true), ..Default::default() },
        )
        .unwrap();
        let entry = patched.iter().find(|s| s["name"] == "tool-mcp").unwrap();
        assert_eq!(entry["enabled"], true);

        let (names, all) = import_mcp_servers(
            &dir,
            r#"{"mcpServers":{"fs":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}}}"#,
        )
        .unwrap();
        assert_eq!(names, vec!["fs".to_string()]);
        assert!(all.iter().any(|s| s["name"] == "fs" && s["enabled"] == true));

        let _ = fs::remove_dir_all(&dir);
    }
}
