//! Multiplexed per-(provider_id, supervision_mode) ACP connection pool and idle resource lifecycle reaper.

#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::acp::{
    load_providers, AcpClient, AcpError, ExitHandler, NotificationHandler, RequestHandler,
    ResolvedAcpProvider,
};
#[allow(unused_imports)]
use crate::paths::norm_slash;
#[allow(unused_imports)]
use crate::privacy::PrivacyGate;
#[allow(unused_imports)]
use crate::store::{self, now_iso_utc, SupervisorEventRow, SupervisorSessionRow};
#[allow(unused_imports)]
use regex::Regex;
#[allow(unused_imports)]
use serde::{Deserialize, Serialize};
#[allow(unused_imports)]
use serde_json::{json, Value};
#[allow(unused_imports)]
use std::collections::{HashMap, HashSet};
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use std::path::{Path, PathBuf};
#[allow(unused_imports)]
use std::sync::{Arc, Weak};
#[allow(unused_imports)]
use std::time::{Duration, Instant, UNIX_EPOCH};
#[allow(unused_imports)]
use tokio::sync::{broadcast, oneshot, Mutex};

pub(super) struct PooledConnection {
    pub(super) pool_key: (String, String),
    pub(super) client: Arc<AcpClient>,
    pub(super) multiplex: bool,
    pub(super) acp_to_sup: Mutex<HashMap<String, String>>,
    pub(super) ephemeral_collectors: Mutex<HashMap<String, Arc<Mutex<String>>>>,
    pub(super) last_activity: Mutex<Instant>,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SupervisorReapReport {
    pub sessions_reaped: usize,
    pub pools_reaped: usize,
}

impl SupervisorManager {
    pub fn active_session_count(&self) -> usize {
        self.live.try_lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn pooled_connection_count(&self) -> usize {
        self.pool.try_lock().map(|g| g.len()).unwrap_or(0)
    }

    /// Reaps idle non-turning supervisor sessions (setting DB state back to `IDLE` while
    /// keeping full history for seamless resume) and closes unreferenced idle pooled ACP processes.
    pub async fn reap_idle_resources(
        &self,
        session_idle_ttl: Duration,
        pool_idle_ttl: Duration,
    ) -> SupervisorReapReport {
        let mut report = SupervisorReapReport::default();

        // 1. Identify idle live sessions (never touch turning sessions or pending L2/permission gates)
        let snapshot: Vec<(String, Arc<LiveSession>)> = {
            self.live
                .lock()
                .await
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect()
        };
        let mut to_reap: Vec<String> = Vec::new();
        for (sid, live) in snapshot {
            let dead = !live.conn.client.is_running();
            let st = live.state.lock().await;
            let busy = st.active_turn.is_some()
                || !st.pending_permissions.is_empty()
                || st.record.status == "RUNNING"
                || st.record.status == "WAITING_PERMISSION";
            if !busy && (dead || st.last_activity.elapsed() >= session_idle_ttl) {
                to_reap.push(sid);
            }
        }

        for sid in to_reap {
            let live_opt = self.live.lock().await.remove(&sid);
            let Some(live) = live_opt else {
                continue;
            };
            let (acp_sid_opt, mut rec) = {
                let mut st = live.state.lock().await;
                st.thought_buf = String::new();
                st.thought_started_at = None;
                st.msg_buf = String::new();
                st.tool_calls.clear();
                st.tool_calls.shrink_to_fit();
                st.read_file_cache.clear();
                st.read_file_cache.shrink_to_fit();
                (st.record.acp_session_id.clone(), st.record.clone())
            };
            self.settle_session_acp_bg_tasks(&sid, Some(&live), "stopped");
            if let Some(ref acp_sid) = acp_sid_opt {
                live.conn.acp_to_sup.lock().await.remove(acp_sid);
                if live.conn.client.is_running() {
                    live.conn.client.close_session(acp_sid).await;
                }
            }
            *live.conn.last_activity.lock().await = Instant::now();
            if !live.conn.multiplex {
                live.conn.client.close().await;
            }
            if rec.status == "READY" || rec.status == "CONNECTED" {
                rec.status = "CLOSED".to_string();
                let _ = store::save_supervisor_session(&self.data_dir, &mut rec);
                let _ = live
                    .stream_tx
                    .send(json!({ "type": "status", "status": "CLOSED", "reason": "idle_reaped" }));
                self.publish_global_status(&rec);
            }
            report.sessions_reaped += 1;
        }

        // 2. Evict dead or unreferenced idle pooled ACP connections
        let pool_snapshot: Vec<((String, String), Arc<PooledConnection>)> = {
            self.pool
                .lock()
                .await
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect()
        };
        let mut pool_evict_keys: Vec<(String, String)> = Vec::new();
        for (key, pc) in pool_snapshot {
            let dead = !pc.client.is_running();
            let empty_refs = pc.acp_to_sup.lock().await.is_empty();
            let idle_expired = pc.last_activity.lock().await.elapsed() >= pool_idle_ttl;
            if dead || (empty_refs && idle_expired) {
                pool_evict_keys.push(key);
            }
        }
        let mut evicted_conns = Vec::new();
        if !pool_evict_keys.is_empty() {
            let mut pool_g = self.pool.lock().await;
            for key in pool_evict_keys {
                if let Some(pc) = pool_g.remove(&key) {
                    evicted_conns.push(pc);
                }
            }
        }
        for pc in evicted_conns {
            pc.client.close().await;
            report.pools_reaped += 1;
        }

        report
    }

    /// Evicts and closes any cached pooled ACP connections for `provider_id` so updated CLI/env
    /// settings take effect immediately on the next session.
    pub async fn evict_provider_pool(&self, provider_id: &str) {
        let evicted: Vec<Arc<PooledConnection>> = {
            let mut pool = self.pool.lock().await;
            let keys: Vec<(String, String)> = pool
                .keys()
                .filter(|(pid, _)| pid == provider_id)
                .cloned()
                .collect();
            keys.into_iter().filter_map(|k| pool.remove(&k)).collect()
        };
        for pc in evicted {
            pc.client.close().await;
        }
    }

    pub fn resolve_default_provider_id(&self, requested: Option<&str>) -> Result<String, SupervisorError> {
        self.resolve_default_provider(requested)
    }

    pub(super) fn resolve_default_provider(&self, requested: Option<&str>) -> Result<String, SupervisorError> {
        let providers = load_providers(&self.data_dir);
        if let Some(pid) = requested.map(str::trim).filter(|s| !s.is_empty()) {
            if providers.iter().any(|p| p.provider_id == pid) {
                return Ok(pid.to_string());
            }
            return Err(SupervisorError::bad_request(format!(
                "Unknown ACP provider: {}",
                pid
            )));
        }
        for preferred in [
            "agy-acp",
            "dsh-acp",
            "trae-acp",
            "codebuddy-acp",
            "claude-acp",
            "codex-acp",
            "opencode-acp",
        ] {
            if let Some(p) = providers.iter().find(|p| p.provider_id == preferred) {
                if p.enabled && p.resolved_argv.is_some() {
                    return Ok(p.provider_id.clone());
                }
            }
        }
        if let Some(p) = providers
            .iter()
            .find(|p| p.enabled && !p.is_builtin_mock && p.resolved_argv.is_some())
        {
            return Ok(p.provider_id.clone());
        }
        if let Some(p) = providers
            .iter()
            .find(|p| p.enabled && (p.is_builtin_mock || p.resolved_argv.is_some()))
        {
            return Ok(p.provider_id.clone());
        }
        Ok("mock-acp".to_string())
    }

    pub(super) fn find_provider_spec(&self, provider_id: &str) -> Result<ResolvedAcpProvider, SupervisorError> {
        load_providers(&self.data_dir)
            .into_iter()
            .find(|p| p.provider_id == provider_id)
            .ok_or_else(|| SupervisorError::bad_request(format!("Unknown ACP provider: {}", provider_id)))
    }

    pub(super) async fn build_mcp_servers(
        &self,
        workspace_cwd: Option<&Path>,
        supervision_mode: &str,
        disabled_mcp: Option<&HashSet<String>>,
        parent_session_id: Option<&str>,
        provider_id: Option<&str>,
    ) -> Value {
        self.build_mcp_servers_with_packs(
            workspace_cwd,
            supervision_mode,
            disabled_mcp,
            parent_session_id,
            provider_id,
            &[],
            &[],
        )
        .await
    }

    fn resolve_wf_bin_path(&self) -> Option<PathBuf> {
        std::env::current_exe()
            .ok()
            .and_then(|exe| {
                let is_cli = exe
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case("orlo") || s.eq_ignore_ascii_case("wf"))
                    .unwrap_or(false);
                if is_cli {
                    return Some(exe);
                }
                let parent = exe.parent()?;
                for name in ["orlo.exe", "orlo", "wf.exe", "wf"] {
                    let cand = parent.join(name);
                    if cand.is_file() {
                        return Some(cand);
                    }
                    let res_cand = parent.join("resources").join(name);
                    if res_cand.is_file() {
                        return Some(res_cand);
                    }
                }
                None
            })
            .or_else(|| {
                for rel in [
                    "target/release/orlo.exe",
                    "target/debug/orlo.exe",
                    "target/release/orlo",
                    "target/debug/orlo",
                    "target/release/wf.exe",
                    "target/debug/wf.exe",
                    "target/release/wf",
                    "target/debug/wf",
                ] {
                    let cand = self.data_dir.join(rel);
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
                None
            })
    }

    pub(super) async fn build_mcp_servers_with_packs(
        &self,
        workspace_cwd: Option<&Path>,
        supervision_mode: &str,
        disabled_mcp: Option<&HashSet<String>>,
        parent_session_id: Option<&str>,
        provider_id: Option<&str>,
        tool_pack_ids: &[String],
        explicit_allowed_tools: &[String],
    ) -> Value {
        let root_str = self.data_dir.to_string_lossy().to_string();
        let (api_url, api_token) = self.api_endpoint.lock().await.clone();
        let browser_token = self.browser_token_for_mode(supervision_mode).await;
        let desktop_token = self.desktop_token_for_mode(supervision_mode).await;
        let mut servers: Vec<Value> = Vec::new();

        // Resolve Tool Pack narrowing rules (progressive disclosure, rate limits, pinned params)
        let resolved_packs = if !tool_pack_ids.is_empty() {
            Some(crate::tool_packs::resolve_effective_tools(
                &self.data_dir,
                &crate::tool_packs::ResolveToolPacksInput {
                    bot_pack_ids: tool_pack_ids.to_vec(),
                    inheritance_mode: "narrow_only".to_string(),
                    ..Default::default()
                },
                None,
            ))
        } else {
            None
        };

        let mut wf_allowed: Vec<String> = explicit_allowed_tools
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let mut wf_denied: Vec<String> = Vec::new();
        let mut allowed_external_servers: Option<HashSet<String>> = None;
        let mut rate_limit_per_min: Option<i64> = None;
        let mut pinned_params_json: Option<String> = None;

        if let Some(ref eff) = resolved_packs {
            wf_denied.extend(eff.denied_tools.iter().cloned());
            rate_limit_per_min = eff.rate_limit_per_min;
            if !eff.pinned_params.is_empty() {
                pinned_params_json = serde_json::to_string(&eff.pinned_params).ok();
            }
            if !eff.mcp_tools.is_empty() {
                let mut ext_set = HashSet::new();
                for r in &eff.mcp_tools {
                    if r.server_id == "orlo-runtime" {
                        if !r.tool_names.is_empty() {
                            for tn in &r.tool_names {
                                if !wf_allowed.contains(tn) {
                                    wf_allowed.push(tn.clone());
                                }
                            }
                        }
                    } else {
                        ext_set.insert(r.server_id.clone());
                    }
                }
                allowed_external_servers = Some(ext_set);
            }
        }

        // Action-plane `orlo-runtime` server (pure-Rust `wf mcp`; no L2 approve tool exposed)
        let wf_bin = self
            .resolve_wf_bin_path()
            .map(|p| norm_slash(&p))
            .unwrap_or_else(|| "wf".to_string());
        let mut env_list = vec![json!({ "name": "ORLO_ROOT", "value": root_str })];
        if let Some(ws_cwd) = workspace_cwd {
            env_list.push(json!({
                "name": "ORLO_WORKSPACE_CWD",
                "value": norm_slash(ws_cwd)
            }));
        }
        if supervision_mode == "triage" {
            env_list.push(json!({
                "name": "ORLO_MCP_READONLY",
                "value": "1"
            }));
        }
        if !wf_allowed.is_empty() {
            env_list.push(json!({
                "name": "ORLO_ALLOWED_TOOLS",
                "value": wf_allowed.join(",")
            }));
        }
        if !wf_denied.is_empty() {
            env_list.push(json!({
                "name": "ORLO_DENIED_TOOLS",
                "value": wf_denied.join(",")
            }));
        }
        if let Some(rl) = rate_limit_per_min.filter(|&n| n > 0) {
            env_list.push(json!({
                "name": "WORKFLOW_RATE_LIMIT_PER_MIN",
                "value": rl.to_string()
            }));
        }
        if let Some(ref pinned) = pinned_params_json {
            env_list.push(json!({
                "name": "WORKFLOW_PINNED_PARAMS_JSON",
                "value": pinned
            }));
        }
        if !api_url.is_empty() {
            env_list.push(json!({ "name": "ORLO_API_URL", "value": api_url }));
            env_list.push(json!({ "name": "ORLO_BROWSER_API_URL", "value": api_url }));
            env_list.push(json!({ "name": "ORLO_DESKTOP_API_URL", "value": api_url }));
        }
        if !api_token.is_empty() {
            env_list.push(json!({ "name": "ORLO_API_TOKEN", "value": api_token }));
        }
        if !browser_token.is_empty() {
            env_list.push(json!({ "name": "ORLO_BROWSER_TOKEN", "value": browser_token }));
        }
        if !desktop_token.is_empty() {
            env_list.push(json!({ "name": "ORLO_DESKTOP_TOKEN", "value": desktop_token }));
        }
        if let Some(psid) = parent_session_id.map(str::trim).filter(|s| !s.is_empty()) {
            env_list.push(json!({ "name": "ORLO_PARENT_SESSION_ID", "value": psid }));
        }
        servers.push(json!({
            "name": "orlo-runtime",
            "command": wf_bin,
            "args": ["mcp"],
            "env": env_list,
        }));

        // Attach enabled external MCP servers deterministically (sorted by server name & env key),
        // skipping servers that `agy-acp` already loads identically from `~/.gemini/config/mcp_config.json`
        // so duplicate process spawns do not race Turn 1 and break prompt-cache prefixes.
        let agy_global_cmds = if provider_id == Some("agy-acp") && allowed_external_servers.is_none() {
            load_agy_global_mcp_commands()
        } else {
            HashMap::new()
        };
        let mut ext_servers: Vec<(String, Value)> = Vec::new();
        let merged_tools = crate::mcp::load_tools_merged(&self.data_dir);
        let (search_dirs, _) = crate::settings::augmented_search_dirs(&self.data_dir);
        let resolved_python_bin = crate::settings::find_executable_in_dirs("python", &search_dirs)
            .or_else(|| crate::settings::find_executable_in_dirs("python3", &search_dirs))
            .or_else(|| crate::settings::find_executable_in_dirs("py", &search_dirs))
            .map(|p| crate::paths::norm_slash(&p));
        for srv in crate::mcp::load_mcp_servers(&self.data_dir) {
            let enabled = srv.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let builtin = srv.get("builtin").and_then(|v| v.as_bool()).unwrap_or(false);
            if builtin || !enabled {
                continue;
            }
            let name = srv
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if name.is_empty()
                || disabled_mcp
                    .map(|set| set.contains(name))
                    .unwrap_or(false)
                || wf_denied.iter().any(|d| d == name)
                || allowed_external_servers
                    .as_ref()
                    .map(|set| !set.contains(name))
                    .unwrap_or(false)
            {
                continue;
            }
            let mut raw_cmd = srv
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace("${ORLO_ROOT}", &root_str)
                .replace("${WORKFLOW_ROOT}", &root_str);
            if raw_cmd.contains("${PYTHON_BIN}") {
                let Some(ref py) = resolved_python_bin else {
                    continue;
                };
                raw_cmd = raw_cmd.replace("${PYTHON_BIN}", py);
            }
            if raw_cmd.trim().is_empty() || raw_cmd.contains("${") {
                continue;
            }
            if let Some(global_cmd) = agy_global_cmds.get(name) {
                let norm_cmd = raw_cmd.trim().replace('\\', "/").to_ascii_lowercase();
                if *global_cmd == norm_cmd {
                    continue;
                }
            }
            let args: Vec<Value> = srv
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| {
                            x.as_str().map(|s| {
                                json!(s
                                    .replace("${ORLO_ROOT}", &root_str)
                                    .replace("${WORKFLOW_ROOT}", &root_str))
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let plugin_has_embedded_webview = merged_tools
                .get(name)
                .and_then(|t| t.get("embedded_webview"))
                .and_then(|ew| ew.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut env_pairs: Vec<(String, String)> = Vec::new();
            if let Some(eobj) = srv.get("env").and_then(|v| v.as_object()) {
                for (k, v) in eobj {
                    if !k.trim().is_empty() {
                        let mut val_str = v
                            .as_str()
                            .unwrap_or("")
                            .replace("${ORLO_ROOT}", &root_str)
                            .replace("${WORKFLOW_ROOT}", &root_str);
                        if plugin_has_embedded_webview {
                            if val_str.contains("${ORLO_BROWSER_API_URL}") {
                                val_str = val_str.replace("${ORLO_BROWSER_API_URL}", &api_url);
                            }
                            if val_str.contains("${ORLO_BROWSER_TOKEN}") {
                                val_str = val_str.replace("${ORLO_BROWSER_TOKEN}", &browser_token);
                            }
                        }
                        if !val_str.contains("${") {
                            env_pairs.push((k.clone(), val_str));
                        }
                    }
                }
            }
            env_pairs.sort_by(|a, b| a.0.cmp(&b.0));
            let env_list: Vec<Value> = env_pairs
                .into_iter()
                .map(|(k, v)| json!({ "name": k, "value": v }))
                .collect();
            ext_servers.push((
                name.to_string(),
                json!({
                    "name": name,
                    "command": raw_cmd,
                    "args": args,
                    "env": env_list,
                }),
            ));
        }
        ext_servers.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, server_val) in ext_servers {
            servers.push(server_val);
        }
        Value::Array(servers)
    }

    pub(super) async fn acquire_connection(
        &self,
        spec: &ResolvedAcpProvider,
        supervision_mode: &str,
    ) -> Result<Arc<PooledConnection>, SupervisorError> {
        let pool_key = (spec.provider_id.clone(), supervision_mode.to_string());
        let multiplex = spec.multiplex || spec.is_builtin_mock;

        let _guard = self.pool_lock.lock().await;
        if multiplex {
            if let Some(existing) = self.pool.lock().await.get(&pool_key).cloned() {
                if existing.client.is_running() {
                    return Ok(existing);
                }
            }
        }

        let weak_self = self.self_weak.lock().await.clone();
        let conn_holder: Arc<Mutex<Option<Arc<PooledConnection>>>> = Arc::new(Mutex::new(None));

        let ch_notif = Arc::clone(&conn_holder);
        let ws_notif = weak_self.clone();
        let on_notif: NotificationHandler = Arc::new(move |method, params| {
            let ch = Arc::clone(&ch_notif);
            let ws = ws_notif.clone();
            Box::pin(async move {
                let pc = ch.lock().await.clone();
                if let (Some(mgr), Some(pc)) = (ws.upgrade(), pc) {
                    mgr.handle_pooled_notification(pc, method, params).await;
                }
            })
        });

        let ch_req = Arc::clone(&conn_holder);
        let ws_req = weak_self.clone();
        let on_req: RequestHandler = Arc::new(move |method, params| {
            let ch = Arc::clone(&ch_req);
            let ws = ws_req.clone();
            Box::pin(async move {
                let pc = ch.lock().await.clone();
                match (ws.upgrade(), pc) {
                    (Some(mgr), Some(pc)) => mgr.handle_pooled_request(pc, method, params).await,
                    _ => Ok(json!({ "outcome": { "outcome": "cancelled" } })),
                }
            })
        });

        let ch_exit = Arc::clone(&conn_holder);
        let ws_exit = weak_self;
        let on_exit: ExitHandler = Arc::new(move |rc, stderr| {
            let ch = Arc::clone(&ch_exit);
            let ws = ws_exit.clone();
            Box::pin(async move {
                let pc = ch.lock().await.clone();
                if let (Some(mgr), Some(pc)) = (ws.upgrade(), pc) {
                    mgr.handle_pooled_exit(pc, rc, stderr).await;
                }
            })
        });

        let mut extra_env: HashMap<String, String> = HashMap::new();
        extra_env.insert("ORLO_ROOT".to_string(), self.data_dir.to_string_lossy().to_string());
        let (api_url, _master_api_token) = self.api_endpoint.lock().await.clone();
        let browser_token = self.browser_token_for_mode(supervision_mode).await;
        let desktop_token = self.desktop_token_for_mode(supervision_mode).await;
        // Security invariant: never expose master ORLO_API_TOKEN into ACP subprocess env;
        // expose only the mode-scoped browser/desktop bearer tokens (`wfb_*` / `wfd_*`).
        if !api_url.trim().is_empty() {
            extra_env.insert("ORLO_BROWSER_API_URL".to_string(), api_url.clone());
            extra_env.insert("ORLO_DESKTOP_API_URL".to_string(), api_url);
        }
        if !browser_token.trim().is_empty() {
            extra_env.insert("ORLO_BROWSER_TOKEN".to_string(), browser_token);
        }
        if !desktop_token.trim().is_empty() {
            extra_env.insert("ORLO_DESKTOP_TOKEN".to_string(), desktop_token);
        }
        if supervision_mode == "triage" {
            extra_env.insert("ORLO_CLI_READONLY".to_string(), "1".to_string());
        }
        if let Some(bin_dir) = self.resolve_wf_bin_path().and_then(|p| p.parent().map(Path::to_path_buf)) {
            extra_env.insert(
                "WF_EXTRA_PATH_DIR".to_string(),
                bin_dir.to_string_lossy().to_string(),
            );
        }

        let client = AcpClient::start_for_provider_with_env(
            spec,
            &self.data_dir,
            &self.data_dir,
            supervision_mode,
            Some(&extra_env),
            Some(on_notif),
            Some(on_req),
            Some(on_exit),
        )
        .map_err(|e| SupervisorError::from_acp("Failed to start ACP/CLI engine", e))?;

        let pooled = Arc::new(PooledConnection {
            pool_key: pool_key.clone(),
            client: Arc::clone(&client),
            multiplex,
            acp_to_sup: Mutex::new(HashMap::new()),
            ephemeral_collectors: Mutex::new(HashMap::new()),
            last_activity: Mutex::new(Instant::now()),
        });
        *conn_holder.lock().await = Some(Arc::clone(&pooled));

        let timeout = Duration::from_secs(spec.startup_timeout_sec.clamp(5, 60));
        if let Err(err) = client.initialize(timeout).await {
            client.close().await;
            return Err(SupervisorError::from_acp(
                &format!("ACP initialization failed for '{}'", spec.provider_id),
                err,
            ));
        }

        // Wait once per cold `agy-acp` process spawn so background global MCP registrations
        // settle before Turn 1 fires (prevents mid-conversation prefix shifts that break cache).
        if !cfg!(test) && spec.provider_id == "agy-acp" && !spec.is_builtin_mock {
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }

        if multiplex {
            self.pool.lock().await.insert(pool_key, Arc::clone(&pooled));
        }
        Ok(pooled)
    }

    pub fn shutdown_all_blocking(&self) {
        if let Ok(mut live_g) = self.live.try_lock() {
            for (_, live) in live_g.drain() {
                live.conn.client.force_kill_blocking();
            }
        }
        if let Ok(mut pool_g) = self.pool.try_lock() {
            for (_, conn) in pool_g.drain() {
                conn.client.force_kill_blocking();
            }
        }
    }
}

fn load_agy_global_mcp_commands() -> HashMap<String, String> {
    if cfg!(test) {
        return HashMap::new();
    }
    let path = PathBuf::from(crate::paths::user_home_dir())
        .join(".gemini")
        .join("config")
        .join("mcp_config.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return HashMap::new();
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return HashMap::new();
    };
    let Some(servers) = root.get("mcpServers").and_then(|v| v.as_object()) else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    for (name, cfg) in servers {
        if let Some(cmd) = cfg.get("command").and_then(|v| v.as_str()) {
            let norm = cmd.trim().replace('\\', "/").to_ascii_lowercase();
            if !norm.is_empty() {
                map.insert(name.trim().to_string(), norm);
            }
        }
    }
    map
}
