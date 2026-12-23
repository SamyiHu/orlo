//! Workflows, bots, orchestrator catalog, locks, logs, overview parity, and prototype DAG runner (Tauri-free).

use crate::{acp, store};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

pub type DagEventCallback = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub fn list_graphs(data_dir: &Path) -> Value {
    Value::Array(crate::ir::list_graphs_json(data_dir))
}

pub fn list_bots(data_dir: &Path) -> Value {
    let wf_dir = data_dir.join("workflows");
    let mut state_map: HashMap<String, (Option<i64>, Option<String>)> = HashMap::new();
    if let Ok(conn) = store::open_readonly_db(&data_dir.join("runs").join("runtime.db")) {
        if let Ok(mut stmt) =
            conn.prepare("SELECT bot_id, enabled_override, last_triggered_at FROM bot_state")
        {
            if let Ok(iter) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            }) {
                for (bid, en, last) in iter.flatten() {
                    state_map.insert(bid, (en, last));
                }
            }
        }
    }

    let mut bots: Vec<Value> = Vec::new();
    if let Ok(entries) = fs::read_dir(&wf_dir) {
        let mut paths: Vec<_> = entries.flatten().map(|e| e.path()).collect();
        paths.sort();
        for p in paths {
            let name = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if !name.ends_with(".bot.json") || !p.is_file() {
                continue;
            }
            if let Ok(text) = fs::read_to_string(&p) {
                if let Ok(mut val) = serde_json::from_str::<Value>(&text) {
                    if let Some(obj) = val.as_object_mut() {
                        let bid = obj
                            .get("id")
                            .or_else(|| obj.get("bot_id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let base_enabled = obj
                            .get("enabled")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let mut eff_enabled = base_enabled;
                        if let Some((en_ov, last_trig)) = state_map.get(&bid) {
                            if let Some(en) = en_ov {
                                eff_enabled = *en != 0;
                                obj.insert("enabled".to_string(), json!(eff_enabled));
                            }
                            if let Some(lt) = last_trig {
                                obj.insert("last_triggered_at".to_string(), json!(lt));
                            }
                        }
                        obj.insert("effective_enabled".to_string(), json!(eff_enabled));
                        obj.entry("recent_runs".to_string())
                            .or_insert_with(|| json!([]));
                    }
                    bots.push(val);
                }
            }
        }
    }
    json!({ "bots": bots, "_engine": "rust-native" })
}

pub fn count_bots(data_dir: &Path) -> usize {
    let wf_dir = data_dir.join("workflows");
    let Ok(entries) = fs::read_dir(&wf_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            let p = e.path();
            p.is_file()
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .map(|n| n.ends_with(".bot.json"))
                    .unwrap_or(false)
        })
        .count()
}

pub fn get_orchestrator_catalog(data_dir: &Path) -> Value {
    let reg_path = data_dir.join("registry").join("orchestrator_profiles.json");
    let mut parsed = fs::read_to_string(&reg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({ "default_profile": "single", "profiles": [] }));

    let settings_path = data_dir.join("runs").join("settings.json");
    if let Ok(st_text) = fs::read_to_string(&settings_path) {
        if let Ok(st) = serde_json::from_str::<Value>(&st_text) {
            if let Some(dp) = st
                .get("general")
                .and_then(|g| g.get("default_orchestrator_profile"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                if let Some(obj) = parsed.as_object_mut() {
                    obj.insert("default_profile".to_string(), json!(dp));
                }
            }
        }
    }

    let raw_providers = crate::acp::list_providers_json(data_dir)
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let providers_out: Vec<Value> = raw_providers
        .into_iter()
        .map(|p| {
            let pid = p
                .get("provider_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            json!({
                "provider_id": pid,
                "label": p.get("label").and_then(|v| v.as_str()).unwrap_or(pid),
                "available": p.get("available").and_then(|v| v.as_bool()).unwrap_or(true),
                "is_default": p.get("is_default").and_then(|v| v.as_bool()).unwrap_or(false),
                "modes": ["triage", "dev"],
            })
        })
        .collect();

    let default_profile = parsed
        .get("default_profile")
        .and_then(|v| v.as_str())
        .unwrap_or("single")
        .to_string();
    let active_roles = parsed
        .get("profiles")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(default_profile.as_str()))
        })
        .and_then(|p| p.get("roles"))
        .cloned()
        .unwrap_or_else(|| json!({}));

    if let Some(obj) = parsed.as_object_mut() {
        obj.insert("providers".to_string(), Value::Array(providers_out));
        obj.insert("active_profile".to_string(), json!(default_profile));
        obj.insert("roles".to_string(), active_roles);
        obj.insert("_engine".to_string(), json!("rust-native"));
    }
    parsed
}

pub fn list_locks(data_dir: &Path) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Value::Array(Vec::new()));
    }
    let conn = store::open_readonly_db(&db_path)?;
    let mut stmt = conn
        .prepare("SELECT resource, owner_run_id, step_id, acquired_at, expires_at FROM resource_locks")
        .map_err(|e| format!("prepare locks failed: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(json!({
                "resource": row.get::<_, String>(0)?,
                "owner_run_id": row.get::<_, String>(1)?,
                "run_id": row.get::<_, String>(1)?,
                "step_id": row.get::<_, String>(2)?,
                "acquired_at": row.get::<_, String>(3)?,
                "expires_at": row.get::<_, String>(4)?,
            }))
        })
        .map_err(|e| format!("query locks failed: {}", e))?;
    let mut out = Vec::new();
    for r in rows.flatten() {
        out.push(r);
    }
    Ok(Value::Array(out))
}

pub fn read_recent_logs(data_dir: &Path, limit: usize) -> Value {
    read_recent_logs_filtered(data_dir, None, None, None, limit)
}

pub fn read_recent_logs_filtered(
    data_dir: &Path,
    level: Option<&str>,
    source: Option<&str>,
    search: Option<&str>,
    limit: usize,
) -> Value {
    crate::settings::read_recent_logs(data_dir, level, source, search, limit)
}

pub fn clear_logs(data_dir: &Path) -> Value {
    crate::settings::clear_logs(data_dir)
}

fn load_tools_merged(data_dir: &Path) -> Map<String, Value> {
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

/// Exact FastAPI `/api/overview` schema parity (fast static plugin status; live HTTP probe optional in `orlo-server`).
pub fn get_native_overview(data_dir: &Path) -> Value {
    let acp_val = acp::list_providers_json(data_dir);
    let acp_providers = acp_val
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let priority = [
        "agy-acp",
        "dsh-acp",
        "trae-acp",
        "codebuddy-acp",
        "claude-acp",
        "codex-acp",
        "opencode-acp",
    ];
    let default_provider_id = priority
        .iter()
        .find(|cand| {
            acp_providers.iter().any(|p| {
                p.get("provider_id").and_then(|v| v.as_str()) == Some(**cand)
                    && p.get("available").and_then(|v| v.as_bool()).unwrap_or(false)
            })
        })
        .map(|s| s.to_string())
        .or_else(|| {
            acp_providers
                .iter()
                .find(|p| {
                    p.get("available").and_then(|v| v.as_bool()).unwrap_or(false)
                        && !p.get("builtin_mock").and_then(|v| v.as_bool()).unwrap_or(false)
                })
                .and_then(|p| p.get("provider_id").and_then(|v| v.as_str()))
                .map(|s| s.to_string())
        })
        .or_else(|| {
            acp_providers
                .iter()
                .find(|p| p.get("available").and_then(|v| v.as_bool()).unwrap_or(false))
                .and_then(|p| p.get("provider_id").and_then(|v| v.as_str()))
                .map(|s| s.to_string())
        })
        .or_else(|| {
            acp_providers
                .first()
                .and_then(|p| p.get("provider_id").and_then(|v| v.as_str()))
                .map(|s| s.to_string())
        });

    let workflows = crate::ir::list_workflows_metadata(data_dir);
    let tools_map = load_tools_merged(data_dir);
    let builtin_tool_ids = crate::mcp::load_builtin_tool_ids(data_dir);
    let mut plugins: Vec<Value> = Vec::with_capacity(tools_map.len());
    for (tid, cfg) in &tools_map {
        let enabled = cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        let has_client_bundle = crate::mcp::resolve_plugin_client_script(data_dir, tid).is_some();
        let has_web_url = cfg
            .get("web_url")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_api_url = cfg
            .get("api_url")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_bridge = cfg
            .get("bridge_script")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let is_native_client_only = tid != "orlo-runtime"
            && enabled
            && has_client_bundle
            && !has_web_url
            && !has_api_url
            && !has_bridge;
        let status = if tid == "orlo-runtime" || is_native_client_only {
            "ONLINE"
        } else if enabled {
            "CONFIGURED"
        } else {
            "STANDBY_MOCK"
        };
        let detail = if tid == "orlo-runtime" {
            "核心引擎在线"
        } else if is_native_client_only {
            "原生模块就绪"
        } else if enabled {
            "已配置，待探活"
        } else {
            "已停用"
        };
        let latency_ms = if tid == "orlo-runtime" || is_native_client_only {
            json!(0)
        } else {
            Value::Null
        };
        plugins.push(json!({
            "tool_id": tid,
            "id": tid,
            "label": cfg.get("label").cloned().unwrap_or_else(|| json!(tid)),
            "description": cfg.get("description").cloned().unwrap_or_else(|| json!("")),
            "enabled": enabled,
            "builtin": tid == "orlo-runtime",
            "is_custom": !builtin_tool_ids.contains(tid),
            "status": status,
            "latency_ms": latency_ms,
            "probe_detail": detail,
            "detail": detail,
            "web_url": cfg.get("web_url").cloned().unwrap_or(Value::Null),
            "api_url": cfg.get("api_url").cloned().unwrap_or(Value::Null),
            "bridge_script": cfg.get("bridge_script").cloned().unwrap_or(Value::Null),
            "client_script": cfg.get("client_script").cloned().unwrap_or(Value::Null),
            "has_bridge": has_bridge,
            "has_client_bundle": has_client_bundle,
            "ui": cfg.get("ui").cloned().unwrap_or(Value::Null),
            "has_mcp": cfg.get("mcp").map(|m| !m.is_null()).unwrap_or(false),
            "total_calls": 0,
            "last_call": Value::Null,
        }));
    }

    let locks = list_locks(data_dir).unwrap_or_else(|_| json!([]));
    let pending_proposals = store::count_pending_proposals(data_dir);
    let waiting_runs = store::count_waiting_human_runs(data_dir);
    let pending_boards = store::count_pending_board_reviews(data_dir);
    let programs_count = store::count_programs(data_dir);
    let inbox_count = waiting_runs + pending_proposals + pending_boards;
    let bots_count = count_bots(data_dir);
    let projects_val = store::list_projects(data_dir);
    let projects_count = projects_val
        .get("projects")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let skills_count = crate::skills::discover_skills(data_dir).len();

    json!({
        "workflows": workflows,
        "tools": tools_map,
        "plugins": plugins,
        "acp_providers": acp_providers,
        "default_provider_id": default_provider_id,
        "locks": locks,
        "pending_proposals": pending_proposals,
        "skills_count": skills_count,
        "inbox_count": inbox_count,
        "bots_count": bots_count,
        "projects_count": projects_count,
        "programs_count": programs_count,
        "_engine": "rust-native",
    })
}

/// Rust-native prototype topological DAG executor (note: Batch 8 replaces `depends_on` with full GraphIR v2.0 `edges[]`).
pub async fn execute_graph_dag(
    on_event: Option<DagEventCallback>,
    data_dir: &Path,
    graph_id: &str,
) -> Result<Value, String> {
    let graph_path = data_dir
        .join("workflows")
        .join(format!("{}.graph.json", graph_id));
    let raw = fs::read_to_string(&graph_path)
        .map_err(|e| format!("无法读取工作流图 {}: {}", graph_path.display(), e))?;
    let graph: Value =
        serde_json::from_str(&raw).map_err(|e| format!("工作流 JSON 解析失败: {}", e))?;

    let nodes = graph
        .get("nodes")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "工作流缺少 nodes 数组".to_string())?;

    let mut node_map: HashMap<String, Value> = HashMap::new();
    let mut indeg: HashMap<String, usize> = HashMap::new();
    let mut adj: HashMap<String, Vec<String>> = HashMap::new();

    for n in nodes {
        let Some(id) = n.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        node_map.insert(id.to_string(), n.clone());
        indeg.entry(id.to_string()).or_insert(0);
        if let Some(deps) = n.get("depends_on").and_then(|v| v.as_array()) {
            for d in deps {
                if let Some(dep_id) = d.as_str() {
                    adj.entry(dep_id.to_string())
                        .or_default()
                        .push(id.to_string());
                    *indeg.entry(id.to_string()).or_insert(0) += 1;
                }
            }
        }
    }

    let mut queue: VecDeque<String> = indeg
        .iter()
        .filter(|(_k, &v)| v == 0)
        .map(|(k, _)| k.clone())
        .collect();
    let mut order: Vec<String> = Vec::new();
    let mut visited: std::collections::HashSet<String> = std::collections::HashSet::new();

    while let Some(u) = queue.pop_front() {
        if !visited.insert(u.clone()) {
            continue;
        }
        order.push(u.clone());
        if let Some(nexts) = adj.get(&u) {
            for v in nexts {
                if let Some(d) = indeg.get_mut(v) {
                    *d = d.saturating_sub(1);
                    if *d == 0 {
                        queue.push_back(v.clone());
                    }
                }
            }
        }
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let run_id = format!("rust-dag-{}-{}", graph_id, ts);
    let mut step_results: Vec<Value> = Vec::new();
    let mut all_ok = true;

    for step_id in order {
        let Some(node) = node_map.get(&step_id) else {
            continue;
        };
        let kind = node
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("script");
        let name = node
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(&step_id);
        let t0 = Instant::now();

        if let Some(ref cb) = on_event {
            cb(
                "dag://step_update",
                json!({ "run_id": run_id, "step_id": step_id, "name": name, "status": "RUNNING" }),
            );
        }

        let cmd_str = node
            .get("config")
            .and_then(|c| c.get("command").or_else(|| c.get("script")))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let (status, stdout_str, stderr_str) = if !cmd_str.trim().is_empty()
            && (kind == "script" || kind == "shell" || kind == "command")
        {
            let mut cmd = if cfg!(target_os = "windows") {
                let mut c = Command::new("powershell");
                c.args(["-NoProfile", "-Command", cmd_str]);
                c
            } else {
                let mut c = Command::new("sh");
                c.args(["-c", cmd_str]);
                c
            };
            cmd.current_dir(data_dir)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(target_os = "windows")]
            {
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            match cmd.output().await {
                Ok(out) => {
                    let ok = out.status.success();
                    if !ok {
                        all_ok = false;
                    }
                    (
                        if ok { "SUCCEEDED" } else { "FAILED" },
                        String::from_utf8_lossy(&out.stdout).to_string(),
                        String::from_utf8_lossy(&out.stderr).to_string(),
                    )
                }
                Err(e) => {
                    all_ok = false;
                    ("FAILED", String::new(), format!("spawn error: {}", e))
                }
            }
        } else {
            (
                "SKIPPED",
                format!("Non-shell node ({}) skipped in standalone DAG mode", kind),
                String::new(),
            )
        };

        let dur_ms = t0.elapsed().as_millis() as u64;
        if let Some(ref cb) = on_event {
            cb(
                "dag://step_update",
                json!({
                    "run_id": run_id,
                    "step_id": step_id,
                    "name": name,
                    "status": status,
                    "duration_ms": dur_ms,
                }),
            );
        }

        step_results.push(json!({
            "step_id": step_id,
            "name": name,
            "kind": kind,
            "status": status,
            "duration_ms": dur_ms,
            "stdout": stdout_str.chars().take(2000).collect::<String>(),
            "stderr": stderr_str.chars().take(1000).collect::<String>(),
        }));

        if status == "FAILED" {
            break;
        }
    }

    Ok(json!({
        "run_id": run_id,
        "workflow_id": graph_id,
        "status": if all_ok { "SUCCEEDED" } else { "FAILED" },
        "steps": step_results,
        "_engine": "rust-native",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_overview_matches_fastapi_schema_keys() {
        let root = crate::paths::resolve_initial_data_dir();
        let ov = get_native_overview(&root);
        for key in [
            "workflows",
            "tools",
            "plugins",
            "acp_providers",
            "default_provider_id",
            "locks",
            "pending_proposals",
            "skills_count",
            "inbox_count",
            "bots_count",
            "projects_count",
        ] {
            assert!(ov.get(key).is_some(), "overview missing key: {}", key);
        }
        assert_eq!(ov["_engine"], "rust-native");
        assert!(ov["workflows"].as_array().unwrap().len() >= 3);
        assert!(ov["bots_count"].as_u64().unwrap() >= 1);
    }

    #[test]
    fn logs_filter_and_clear_work() {
        let dir = std::env::temp_dir().join(format!("ade_logs_{}", uuid::Uuid::new_v4()));
        let logs_dir = dir.join("runs").join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        fs::write(
            logs_dir.join("workflow-ade.log"),
            "2026-12-20 INFO workflow.server started\n2026-12-20 ERROR workflow.acp boom\n2026-12-20 WARNING workflow.http slow\n",
        )
        .unwrap();

        let errs = read_recent_logs_filtered(&dir, Some("ERROR"), None, Some("boom"), 50);
        assert_eq!(errs["entries"].as_array().unwrap().len(), 1);
        assert_eq!(errs["entries"][0]["level"], "ERROR");

        let cleared = clear_logs(&dir);
        assert_eq!(cleared["ok"], true);
        let after = read_recent_logs(&dir, 50);
        assert_eq!(after["entries"].as_array().unwrap().len(), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_orchestrator_catalog_includes_providers_and_roles() {
        let root = crate::paths::resolve_initial_data_dir();
        let cat = get_orchestrator_catalog(&root);
        let provs = cat["providers"]
            .as_array()
            .expect("native orchestrator catalog must include providers array");
        assert!(!provs.is_empty(), "providers must not be empty");
        assert!(provs
            .iter()
            .all(|p| p.get("provider_id").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)));
        assert!(cat.get("active_profile").and_then(|v| v.as_str()).is_some());
        assert!(cat.get("roles").map(|v| v.is_object()).unwrap_or(false));
    }
}
