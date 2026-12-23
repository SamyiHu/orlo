//! Multi-ACP Composite Delegation & Model Orchestrator.
//!
//! 100% parity with `runtime/orchestrator.py` and `runtime/routes/orchestrator.py`.

use crate::store;
use crate::supervisor::{CreateThreadOpts, SupervisorManager};
use futures_util::future::join_all;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

pub const DEFAULT_MAX_DEPTH: usize = 2;
pub const DEFAULT_MAX_DELEGATIONS_PER_TURN: usize = 128;
pub const MAX_ALLOWED_DELEGATIONS_PER_TURN: usize = 256;
pub const MAX_ALLOWED_CONCURRENCY: usize = 32;
pub const MAX_WARM_POOL_TOTAL: usize = 32;

#[derive(Debug, Clone)]
pub struct OrchestratorError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl OrchestratorError {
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

    pub fn rejected(msg: impl Into<String>) -> Self {
        Self {
            status_code: 403,
            code: "rejected",
            message: msg.into(),
        }
    }
}

fn permission_rank(policy: &str) -> i32 {
    match policy {
        "ask_all" => 0,
        "auto_wf_read" => 1,
        "auto_safe_all" => 2,
        "auto_workspace_edit" => 3,
        "auto_all" => 4,
        _ => 1,
    }
}

pub fn narrow_permission(parent_policy: Option<&str>, requested_policy: Option<&str>) -> String {
    let p = match parent_policy {
        Some(
            v @ ("ask_all"
            | "auto_wf_read"
            | "auto_safe_all"
            | "auto_workspace_edit"
            | "auto_all"),
        ) => v,
        _ => "auto_wf_read",
    };
    let Some(r) = requested_policy else {
        return p.to_string();
    };
    if !matches!(
        r,
        "ask_all" | "auto_wf_read" | "auto_safe_all" | "auto_workspace_edit" | "auto_all"
    ) {
        return p.to_string();
    }
    if permission_rank(r) <= permission_rank(p) {
        r.to_string()
    } else {
        p.to_string()
    }
}

pub fn narrow_supervision_mode(parent_mode: Option<&str>, requested_mode: Option<&str>) -> String {
    let p = parent_mode.unwrap_or("dev").trim().to_ascii_lowercase();
    if p == "triage" {
        return "triage".to_string();
    }
    let r = requested_mode
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| p.clone());
    if r == "dev" {
        "dev".to_string()
    } else {
        "triage".to_string()
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct DelegateRequest {
    pub prompt: String,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub supervision_mode: Option<String>,
    #[serde(default)]
    pub permission_policy: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default = "default_true")]
    pub inherit_memory: bool,
    #[serde(default)]
    pub warm_pool: Option<bool>,
    #[serde(default = "default_timeout_sec")]
    pub timeout_sec: f64,
}

fn default_true() -> bool {
    true
}

fn default_timeout_sec() -> f64 {
    180.0
}

#[derive(Default)]
struct OrchState {
    session_profiles: HashMap<String, String>,
    session_depth: HashMap<String, usize>,
    session_chain: HashMap<String, Vec<String>>,
}

pub struct OrchestratorManager {
    config_path: PathBuf,
    data_dir: PathBuf,
    supervisor: Arc<SupervisorManager>,
    state: StdMutex<OrchState>,
    warm_pool: AsyncMutex<HashMap<String, Vec<(String, Instant)>>>,
}

impl OrchestratorManager {
    pub fn new(data_dir: PathBuf, supervisor: Arc<SupervisorManager>) -> Arc<Self> {
        let mgr = Arc::new(Self {
            config_path: data_dir.join("registry").join("orchestrator_profiles.json"),
            data_dir,
            supervisor,
            state: StdMutex::new(OrchState::default()),
            warm_pool: AsyncMutex::new(HashMap::new()),
        });
        mgr.ensure_config_exists();
        mgr
    }

    async fn acquire_warm_worker(&self, pool_key: &str) -> Option<String> {
        loop {
            let candidate = {
                let mut pool = self.warm_pool.lock().await;
                pool.get_mut(pool_key).and_then(|v| v.pop())
            };
            let Some((sid, _ts)) = candidate else {
                return None;
            };
            if self.supervisor.is_session_live(&sid).await {
                return Some(sid);
            }
        }
    }

    async fn release_warm_worker(&self, pool_key: &str, sid: String, max_slots: usize) {
        if !self.supervisor.is_session_live(&sid).await {
            return;
        }
        let mut should_close = false;
        {
            let mut pool = self.warm_pool.lock().await;
            let total: usize = pool.values().map(|v| v.len()).sum();
            let slot_cap = max_slots.clamp(1, MAX_ALLOWED_CONCURRENCY);
            let bucket = pool.entry(pool_key.to_string()).or_default();
            if bucket.len() < slot_cap && total < MAX_WARM_POOL_TOTAL {
                bucket.push((sid.clone(), Instant::now()));
            } else {
                should_close = true;
            }
        }
        if should_close {
            let _ = self.supervisor.close_session(&sid).await;
        }
    }

    pub fn warm_worker_count_sync(&self) -> usize {
        self.warm_pool
            .try_lock()
            .map(|pool| pool.values().map(|v| v.len()).sum())
            .unwrap_or(0)
    }

    /// Evicts idle warm workers older than `ttl` (or dead) and bounds `OrchState` session maps.
    pub async fn reap_idle_warm_workers(&self, ttl: Duration) -> usize {
        let mut to_close: Vec<String> = Vec::new();
        {
            let mut pool = self.warm_pool.lock().await;
            for bucket in pool.values_mut() {
                let mut kept = Vec::with_capacity(bucket.len());
                for (sid, ts) in bucket.drain(..) {
                    if ts.elapsed() >= ttl {
                        to_close.push(sid);
                    } else {
                        kept.push((sid, ts));
                    }
                }
                *bucket = kept;
            }
            pool.retain(|_, v| !v.is_empty());
        }
        let reaped = to_close.len();
        for sid in to_close {
            let _ = self.supervisor.close_session(&sid).await;
        }
        if let Ok(mut st) = self.state.lock() {
            if st.session_profiles.len() > 256 {
                st.session_profiles.clear();
            }
            if st.session_depth.len() > 256 {
                st.session_depth.clear();
            }
            if st.session_chain.len() > 256 {
                st.session_chain.clear();
            }
        }
        reaped
    }

    pub async fn warm_pool_stats(&self) -> Value {
        let pool = self.warm_pool.lock().await;
        let idle_workers: usize = pool.values().map(|v| v.len()).sum();
        json!({
            "idle_workers": idle_workers,
            "buckets": pool.len(),
            "max_idle_workers": MAX_WARM_POOL_TOTAL,
        })
    }

    fn default_config() -> Value {
        json!({
            "default_profile": "single",
            "profiles": [
                {
                    "id": "single",
                    "name": "单引擎直连",
                    "mode": "single",
                    "description": "不启用跨 ACP 自动委派，完全由当前选中的 ACP 引擎独立完成任务。",
                    "roles": {},
                    "system_instruction": ""
                }
            ]
        })
    }

    fn ensure_config_exists(&self) {
        if let Some(parent) = self.config_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if !self.config_path.is_file() {
            if let Ok(text) = serde_json::to_string_pretty(&Self::default_config()) {
                let _ = fs::write(&self.config_path, text);
            }
        }
    }

    pub fn load_config(&self) -> Value {
        self.ensure_config_exists();
        if let Ok(text) = fs::read_to_string(&self.config_path) {
            if let Ok(raw) = serde_json::from_str::<Value>(&text) {
                if raw.is_object() && raw.get("profiles").and_then(|v| v.as_array()).is_some() {
                    return raw;
                }
            }
        }
        Self::default_config()
    }

    fn save_config(&self, cfg: &Value) -> Value {
        if let Some(parent) = self.config_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(&self.config_path, text);
        }
        cfg.clone()
    }

    pub fn list_profiles(&self) -> Vec<Value> {
        self.load_config()
            .get("profiles")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
    }

    pub fn get_default_profile_id(&self) -> String {
        self.load_config()
            .get("default_profile")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("single")
            .to_string()
    }

    pub fn get_profile(&self, profile_id: Option<&str>) -> Value {
        let cfg = self.load_config();
        let target = profile_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.get("default_profile").and_then(|v| v.as_str()))
            .unwrap_or("single");
        let profiles = cfg
            .get("profiles")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if let Some(found) = profiles
            .iter()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(target))
        {
            return found.clone();
        }
        profiles
            .into_iter()
            .next()
            .unwrap_or_else(|| Self::default_config()["profiles"][0].clone())
    }

    pub fn set_default_profile(&self, profile_id: &str) -> Result<Value, OrchestratorError> {
        let mut cfg = self.load_config();
        let ids: HashSet<String> = cfg
            .get("profiles")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        if !ids.contains(profile_id) {
            return Err(OrchestratorError::not_found(format!(
                "Unknown orchestrator profile: {}",
                profile_id
            )));
        }
        if let Some(obj) = cfg.as_object_mut() {
            obj.insert("default_profile".to_string(), json!(profile_id));
        }
        Ok(self.save_config(&cfg))
    }

    pub fn upsert_profile(
        &self,
        profile_id: &str,
        payload: &Value,
    ) -> Result<Value, OrchestratorError> {
        let pid = profile_id.trim();
        if pid.is_empty() {
            return Err(OrchestratorError::bad_request("Profile id is required"));
        }
        let mut cfg = self.load_config();
        let mut profiles = cfg
            .get("profiles")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let max_tasks = payload
            .get("max_tasks_per_turn")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_ALLOWED_DELEGATIONS_PER_TURN))
            .unwrap_or(32);
        let max_conc = payload
            .get("max_concurrency")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_ALLOWED_CONCURRENCY))
            .unwrap_or(4);
        let warm_pool = payload
            .get("warm_pool")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let groups = payload
            .get("groups")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let normalized = json!({
            "id": pid,
            "name": payload.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(pid),
            "mode": payload.get("mode").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("role_router"),
            "description": payload.get("description").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "lead": payload.get("lead").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null),
            "roles": payload.get("roles").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
            "groups": groups,
            "max_tasks_per_turn": max_tasks,
            "max_concurrency": max_conc,
            "warm_pool": warm_pool,
            "auto_review_on_diff": payload.get("auto_review_on_diff").and_then(|v| v.as_bool()).unwrap_or(false),
            "system_instruction": payload.get("system_instruction").and_then(|v| v.as_str()).unwrap_or("").trim(),
        });

        if let Some(slot) = profiles
            .iter_mut()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(pid))
        {
            *slot = normalized.clone();
        } else {
            profiles.push(normalized.clone());
        }
        if let Some(obj) = cfg.as_object_mut() {
            obj.insert("profiles".to_string(), Value::Array(profiles));
        }
        self.save_config(&cfg);
        Ok(normalized)
    }

    pub fn delete_profile(&self, profile_id: &str) -> Result<bool, OrchestratorError> {
        if profile_id == "single" {
            return Err(OrchestratorError::bad_request(
                "Cannot delete built-in 'single' profile",
            ));
        }
        let mut cfg = self.load_config();
        let profiles = cfg
            .get("profiles")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let before = profiles.len();
        let remaining: Vec<Value> = profiles
            .into_iter()
            .filter(|p| p.get("id").and_then(|v| v.as_str()) != Some(profile_id))
            .collect();
        if remaining.len() == before {
            return Ok(false);
        }
        if let Some(obj) = cfg.as_object_mut() {
            obj.insert("profiles".to_string(), Value::Array(remaining));
            if obj.get("default_profile").and_then(|v| v.as_str()) == Some(profile_id) {
                obj.insert("default_profile".to_string(), json!("single"));
            }
        }
        self.save_config(&cfg);
        Ok(true)
    }

    pub fn set_session_profile(
        &self,
        session_id: &str,
        profile_id: &str,
    ) -> Result<Value, OrchestratorError> {
        let cfg = self.load_config();
        let found = cfg
            .get("profiles")
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(profile_id))
                    .cloned()
            });
        let Some(prof) = found else {
            return Err(OrchestratorError::not_found(format!(
                "Unknown orchestrator profile: {}",
                profile_id
            )));
        };
        if let Ok(mut st) = self.state.lock() {
            st.session_profiles
                .insert(session_id.to_string(), profile_id.to_string());
        }
        Ok(prof)
    }

    pub fn get_session_profile_id(&self, session_id: Option<&str>) -> String {
        if let Some(sid) = session_id {
            if let Ok(st) = self.state.lock() {
                if let Some(pid) = st.session_profiles.get(sid) {
                    return pid.clone();
                }
            }
        }
        self.get_default_profile_id()
    }

    pub fn get_catalog(&self, session_id: Option<&str>) -> Value {
        let raw_providers = self
            .supervisor
            .list_providers()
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
        let cfg = self.load_config();
        let default_profile = cfg
            .get("default_profile")
            .and_then(|v| v.as_str())
            .unwrap_or("single");
        let active_profile_id = self.get_session_profile_id(session_id);
        let active_profile = self.get_profile(Some(&active_profile_id));
        json!({
            "providers": providers_out,
            "default_profile": default_profile,
            "active_profile": active_profile_id,
            "roles": active_profile.get("roles").cloned().unwrap_or_else(|| json!({})),
            "profiles": cfg.get("profiles").cloned().unwrap_or_else(|| json!([])),
            "multi_agent_approval_enabled": crate::settings::is_multi_agent_approval_enabled(&self.data_dir),
            "_engine": "rust-native",
        })
    }

    pub fn build_orchestrator_preamble(
        &self,
        profile_id: Option<&str>,
        session_id: &str,
        delegation_depth: usize,
    ) -> String {
        let prof = self.get_profile(profile_id);
        let pid = prof
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("single")
            .to_string();
        if let Ok(mut st) = self.state.lock() {
            st.session_profiles.insert(session_id.to_string(), pid.clone());
            st.session_depth
                .insert(session_id.to_string(), delegation_depth);
        }
        let mode = prof.get("mode").and_then(|v| v.as_str()).unwrap_or("single");
        if pid == "single" || mode == "single" {
            return format!(
                "当前会话编排模式：单引擎直连（session_id=`{}`）。如需临时跨引擎协作，也可主动调用 `orlo_acp_catalog()` 与 `orlo_acp_delegate(parent_session_id=...)`。",
                session_id
            );
        }
        let mut lines = vec![
            format!(
                "【多 ACP 模型编排器已激活：{} (`{}`)】",
                prof.get("name").and_then(|v| v.as_str()).unwrap_or(&pid),
                pid
            ),
            format!(
                "当前主会话 ID：`{}`（递归深度 `{}/{}`）。",
                session_id, delegation_depth, DEFAULT_MAX_DEPTH
            ),
        ];
        if let Some(inst) = prof
            .get("system_instruction")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            lines.push(inst.to_string());
        }
        if let Some(roles) = prof.get("roles").and_then(|v| v.as_object()) {
            if !roles.is_empty() {
                lines.push(
                    "已配置角色路由表（调用 `orlo_acp_delegate` 时传入 `parent_session_id` 与 `role` 即可自动路由）：".to_string(),
                );
                for (rname, rcfg) in roles {
                    let Some(ro) = rcfg.as_object() else {
                        continue;
                    };
                    let r_pid = ro.get("provider_id").and_then(|v| v.as_str()).unwrap_or("-");
                    let r_mode = ro
                        .get("supervision_mode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("triage");
                    let r_model = ro
                        .get("model")
                        .and_then(|v| v.as_str())
                        .map(|m| format!(" · model={}", m))
                        .unwrap_or_default();
                    let r_eff = ro
                        .get("effort")
                        .and_then(|v| v.as_str())
                        .map(|e| format!(" · effort={}", e))
                        .unwrap_or_default();
                    lines.push(format!(
                        "  - `{}` → `{}` ({}{}{})",
                        rname, r_pid, r_mode, r_model, r_eff
                    ));
                }
            }
        }
        if let Some(groups) = prof.get("groups").and_then(|v| v.as_array()) {
            if !groups.is_empty() {
                lines.push(
                    "已配置协作分组（调用 `orlo_acp_delegate` 或 `orlo_acp_fanout` 时传入 `group_id` 即可按组限流并复用 Warm 进程）：".to_string(),
                );
                for g in groups {
                    let Some(go) = g.as_object() else { continue };
                    let gid = go.get("id").and_then(|v| v.as_str()).unwrap_or("group");
                    let gname = go.get("name").and_then(|v| v.as_str()).unwrap_or(gid);
                    let gpid = go.get("provider_id").and_then(|v| v.as_str()).unwrap_or("default");
                    let gmax = go.get("max_instances").and_then(|v| v.as_u64()).unwrap_or(16);
                    let gconc = go.get("max_concurrency").and_then(|v| v.as_u64()).unwrap_or(4);
                    let gwarm = go.get("warm_pool").and_then(|v| v.as_bool()).unwrap_or(true);
                    lines.push(format!(
                        "  - 分组 `{}`（{}）→ `{}` · 上限 {} 任务 / 并发 {} / {}",
                        gid,
                        gname,
                        gpid,
                        gmax,
                        gconc,
                        if gwarm { "Warm复用" } else { "独立进程" }
                    ));
                }
            }
        }
        let max_tasks = prof
            .get("max_tasks_per_turn")
            .and_then(|v| v.as_u64())
            .unwrap_or(32);
        lines.push(format!(
            "协作约定：当任务可并行拆解或涉及独立审阅/检索时，主动调用 `orlo_acp_delegate(parent_session_id='{}', role=..., group_id=...)` 或 `orlo_acp_fanout(parent_session_id='{}', tasks=[...])`（单轮最多支持 {} 个切片任务）；权限严格遵循 narrow_only，禁止自环递归。",
            session_id, session_id, max_tasks
        ));
        lines.join("\n")
    }

    pub async fn delegate(&self, req: DelegateRequest) -> Result<Value, OrchestratorError> {
        self.delegate_inner(req, false).await
    }

    async fn delegate_inner(
        &self,
        req: DelegateRequest,
        pre_approved_by_fanout: bool,
    ) -> Result<Value, OrchestratorError> {
        let clean_prompt = req.prompt.trim();
        if clean_prompt.is_empty() {
            return Err(OrchestratorError::bad_request(
                "Delegation prompt cannot be empty",
            ));
        }
        let parent_sid = req
            .parent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let parent_rec = parent_sid
            .and_then(|sid| store::get_supervisor_session(&self.data_dir, sid).ok().flatten());

        let (parent_depth, parent_chain) = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let depth = parent_sid
                .and_then(|sid| st.session_depth.get(sid).copied())
                .unwrap_or(0);
            let chain = parent_sid
                .and_then(|sid| st.session_chain.get(sid).cloned())
                .unwrap_or_else(|| {
                    parent_rec
                        .as_ref()
                        .map(|r| vec![r.provider_id.clone()])
                        .unwrap_or_default()
                });
            (depth, chain)
        };

        let next_depth = parent_depth + 1;
        if next_depth > DEFAULT_MAX_DEPTH {
            return Ok(json!({
                "ok": false,
                "status": "blocked_depth",
                "error": format!(
                    "跨 ACP 委派深度超限（当前 {} > 上限 {}），已拦截以防递归失控。",
                    next_depth, DEFAULT_MAX_DEPTH
                ),
            }));
        }

        let profile_id = self.get_session_profile_id(parent_sid);
        let prof = self.get_profile(Some(&profile_id));

        // Resolve optional group config (matched by explicit group_id OR role matching group id/name)
        let group_cfg: Map<String, Value> = {
            let wanted = req
                .group_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| req.role.as_deref().map(str::trim).filter(|s| !s.is_empty()));
            wanted
                .and_then(|w| {
                    prof.get("groups")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| {
                            arr.iter().find(|g| {
                                g.get("id").and_then(|v| v.as_str()) == Some(w)
                                    || g.get("name").and_then(|v| v.as_str()) == Some(w)
                            })
                        })
                        .and_then(|v| v.as_object())
                        .cloned()
                })
                .unwrap_or_default()
        };
        let resolved_group_id = group_cfg
            .get("id")
            .and_then(|v| v.as_str())
            .map(String::from)
            .or_else(|| req.group_id.clone().filter(|s| !s.trim().is_empty()));

        let lookup_role = req
            .role
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| group_cfg.get("role").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()));
        let role_cfg = lookup_role
            .and_then(|rn| prof.get("roles").and_then(|r| r.get(rn)))
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();

        let target_pid = req
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                group_cfg
                    .get("provider_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            })
            .or_else(|| {
                role_cfg
                    .get("provider_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            })
            .or_else(|| self.supervisor.resolve_default_provider_id(None).ok())
            .ok_or_else(|| OrchestratorError::bad_request("No ACP provider available"))?;

        let target_model = req
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                group_cfg
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                role_cfg
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(String::from);
        let target_effort = req
            .effort
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                group_cfg
                    .get("effort")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                role_cfg
                    .get("effort")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(String::from);
        let use_warm_pool = req
            .warm_pool
            .or_else(|| group_cfg.get("warm_pool").and_then(|v| v.as_bool()))
            .or_else(|| role_cfg.get("warm_pool").and_then(|v| v.as_bool()))
            .or_else(|| prof.get("warm_pool").and_then(|v| v.as_bool()))
            .unwrap_or(pre_approved_by_fanout);
        let warm_slot_cap = group_cfg
            .get("max_concurrency")
            .and_then(|v| v.as_u64())
            .or_else(|| role_cfg.get("max_concurrency").and_then(|v| v.as_u64()))
            .or_else(|| prof.get("max_concurrency").and_then(|v| v.as_u64()))
            .unwrap_or(4) as usize;
        let role_sys_prompt = group_cfg
            .get("system_prompt")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                role_cfg
                    .get("system_prompt")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });

        // Anti-cycle check (block A -> B -> A)
        if parent_chain.len() >= 2 && parent_chain[..parent_chain.len() - 1].contains(&target_pid) {
            let mut full_chain = parent_chain.clone();
            full_chain.push(target_pid.clone());
            return Ok(json!({
                "ok": false,
                "status": "blocked_cycle",
                "error": format!(
                    "检测到循环委派链 {}，已自动拦截。",
                    full_chain.join(" -> ")
                ),
            }));
        }

        let eff_mode = narrow_supervision_mode(
            parent_rec.as_ref().map(|r| r.supervision_mode.as_str()),
            req.supervision_mode
                .as_deref()
                .or_else(|| group_cfg.get("supervision_mode").and_then(|v| v.as_str()))
                .or_else(|| role_cfg.get("supervision_mode").and_then(|v| v.as_str())),
        );
        let eff_policy = narrow_permission(
            parent_rec.as_ref().map(|r| r.permission_policy.as_str()),
            req.permission_policy
                .as_deref()
                .or_else(|| group_cfg.get("permission_policy").and_then(|v| v.as_str()))
                .or_else(|| role_cfg.get("permission_policy").and_then(|v| v.as_str())),
        );
        let eff_cwd = req.cwd.clone().or_else(|| {
            parent_rec
                .as_ref()
                .and_then(|r| r.worktree_path.clone().or_else(|| r.cwd.clone()))
        });
        let eff_project_id = req
            .project_id
            .clone()
            .or_else(|| parent_rec.as_ref().and_then(|r| r.project_id.clone()));

        let role_label = req
            .role
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("specialist");
        let dlg_id = format!("dlg_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let prompt_preview: String = clean_prompt.chars().take(180).collect();
        let t0 = Instant::now();

        // R3: Multi-Agent Pre-Dispatch Approval Switch (Beta, default ON).
        // Never weakens L2 WAITING_HUMAN gates, PrivacyGate, or narrow-only permission rails.
        let approval_enabled = crate::settings::is_multi_agent_approval_enabled(&self.data_dir);
        let mut approval_mode = if approval_enabled {
            "human_required"
        } else {
            "bypassed_beta_off"
        };

        if approval_enabled && !pre_approved_by_fanout {
            if let Some(psid) = parent_sid {
                let tool_title = format!("多 Agent 委派审批 · {} ({})", role_label, target_pid);
                let perm_input = json!({
                    "mode": "delegate",
                    "delegation_id": dlg_id,
                    "profile_id": profile_id,
                    "role": role_label,
                    "provider_id": target_pid,
                    "supervision_mode": eff_mode,
                    "permission_policy": eff_policy,
                    "task_preview": prompt_preview,
                });
                match self
                    .supervisor
                    .request_external_permission(psid, &tool_title, "multi_agent_delegate", perm_input, 180)
                    .await
                {
                    Ok(Some(false)) => {
                        let dur_ms = t0.elapsed().as_millis() as u64;
                        self.supervisor
                            .emit_delegation_trace(
                                psid,
                                json!({
                                    "delegation_id": dlg_id,
                                    "status": "rejected",
                                    "approval_mode": "human_required",
                                    "role": role_label,
                                    "provider_id": target_pid,
                                    "model": target_model.clone().unwrap_or_default(),
                                    "supervision_mode": eff_mode,
                                    "prompt_preview": prompt_preview,
                                    "result_text": "Multi-agent delegation rejected by human",
                                    "duration_ms": dur_ms,
                                }),
                            )
                            .await;
                        return Err(OrchestratorError::rejected(
                            "Multi-agent delegation rejected by human",
                        ));
                    }
                    Ok(Some(true)) => {
                        approval_mode = "human_approved";
                    }
                    Ok(None) => {
                        approval_mode = "non_interactive_parent";
                    }
                    Err(e) => {
                        return Err(OrchestratorError::rejected(format!(
                            "Multi-agent approval failed: {}",
                            e.message
                        )));
                    }
                }
            }
        } else if pre_approved_by_fanout && approval_enabled {
            approval_mode = "human_approved_fanout";
        }

        if let Some(psid) = parent_sid {
            self.supervisor
                .emit_delegation_trace(
                    psid,
                    json!({
                        "delegation_id": dlg_id,
                        "status": "running",
                        "approval_mode": approval_mode,
                        "role": role_label,
                        "provider_id": target_pid,
                        "model": target_model.clone().unwrap_or_default(),
                        "supervision_mode": eff_mode,
                        "prompt_preview": prompt_preview,
                    }),
                )
                .await;
        }

        let pool_key = format!(
            "{}|{}|{}|{}|{}|{}|{}",
            parent_sid.unwrap_or("global"),
            resolved_group_id.as_deref().unwrap_or(role_label),
            target_pid,
            target_model.as_deref().unwrap_or(""),
            eff_mode,
            eff_policy,
            eff_cwd.as_deref().unwrap_or("")
        );

        let mut reused_warm = false;
        let sub_sid = if use_warm_pool {
            if let Some(warm_sid) = self.acquire_warm_worker(&pool_key).await {
                reused_warm = true;
                warm_sid
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        let sub_sid = if !sub_sid.is_empty() {
            sub_sid
        } else {
            let title_snippet: String = clean_prompt.chars().take(36).collect();
            let sub_sid_alloc = format!("sub_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            let created = match self
                .supervisor
                .create_thread_session(CreateThreadOpts {
                    session_id: Some(sub_sid_alloc.clone()),
                    provider_id: Some(target_pid.clone()),
                    title: Some(format!(
                        "[委派:{}] {}",
                        resolved_group_id
                            .as_deref()
                            .or(req.role.as_deref())
                            .unwrap_or(&target_pid),
                        title_snippet
                    )),
                    project_id: eff_project_id,
                    cwd: eff_cwd,
                    worktree_path: None,
                    permission_policy: Some(eff_policy.clone()),
                    supervision_mode: Some(eff_mode.clone()),
                    scope_kind: Some("bot".to_string()),
                    initial_prompt: None,
                    inject_memory: Some(req.inherit_memory),
                    extra_preamble: Some(self.build_orchestrator_preamble(
                        Some("single"),
                        &sub_sid_alloc,
                        next_depth,
                    )),
                    disabled_mcp_servers: None,
                    attachments: Vec::new(),
                    auto_title: Some(false),
                })
                .await
            {
                Ok(v) => v,
                Err(err) => {
                    let dur_ms = t0.elapsed().as_millis() as u64;
                    if let Some(psid) = parent_sid {
                        self.supervisor
                            .emit_delegation_trace(
                                psid,
                                json!({
                                    "delegation_id": dlg_id,
                                    "status": "failed",
                                    "role": role_label,
                                    "group_id": resolved_group_id,
                                    "provider_id": target_pid,
                                    "model": target_model.clone().unwrap_or_default(),
                                    "supervision_mode": eff_mode,
                                    "prompt_preview": prompt_preview,
                                    "result_text": err.message,
                                    "duration_ms": dur_ms,
                                }),
                            )
                            .await;
                    }
                    return Ok(json!({
                        "ok": false,
                        "delegation_id": dlg_id,
                        "sub_session_id": "",
                        "group_id": resolved_group_id,
                        "provider_id": target_pid,
                        "status": "failed",
                        "duration_ms": dur_ms,
                        "error": err.message,
                    }));
                }
            };

            let sid_out = created["session"]["session_id"]
                .as_str()
                .unwrap_or("")
                .to_string();
            if let Some(ref model_val) = target_model {
                let _ = self
                    .supervisor
                    .set_config_option(&sid_out, "model", model_val)
                    .await;
            }
            if let Some(ref eff_val) = target_effort {
                for cid in ["reasoning_effort", "effort", "thinking_budget"] {
                    if self
                        .supervisor
                        .set_config_option(&sid_out, cid, eff_val)
                        .await
                        .is_ok()
                    {
                        break;
                    }
                }
            }
            sid_out
        };

        if let Ok(mut st) = self.state.lock() {
            let mut next_chain = parent_chain;
            next_chain.push(target_pid.clone());
            st.session_depth.insert(sub_sid.clone(), next_depth);
            st.session_chain.insert(sub_sid.clone(), next_chain);
        }

        let prev_max_seq = store::list_supervisor_events(&self.data_dir, &sub_sid, 0, 500)
            .ok()
            .and_then(|ev| ev.last().map(|e| e.seq))
            .unwrap_or(0);

        let effective_worker_prompt = if let Some(sp) = role_sys_prompt {
            format!("[角色/分组指令]\n{}\n\n[任务]\n{}", sp, clean_prompt)
        } else {
            clean_prompt.to_string()
        };

        if let Err(err) = self
            .supervisor
            .send_prompt(&sub_sid, &effective_worker_prompt, None, false)
            .await
        {
            let dur_ms = t0.elapsed().as_millis() as u64;
            return Ok(json!({
                "ok": false,
                "delegation_id": dlg_id,
                "sub_session_id": sub_sid,
                "group_id": resolved_group_id,
                "reused_warm": reused_warm,
                "provider_id": target_pid,
                "status": "failed",
                "duration_ms": dur_ms,
                "error": err.message,
            }));
        }

        let clamped_sec = req.timeout_sec.clamp(10.0, 600.0);
        if let Err(err) = self
            .supervisor
            .wait_for_turn(&sub_sid, Duration::from_secs_f64(clamped_sec))
            .await
        {
            let dur_ms = t0.elapsed().as_millis() as u64;
            if let Some(psid) = parent_sid {
                self.supervisor
                    .emit_delegation_trace(
                        psid,
                        json!({
                            "delegation_id": dlg_id,
                            "status": "failed",
                            "role": role_label,
                            "provider_id": target_pid,
                            "model": target_model.clone().unwrap_or_default(),
                            "supervision_mode": eff_mode,
                            "prompt_preview": prompt_preview,
                            "result_text": err.message,
                            "duration_ms": dur_ms,
                            "sub_session_id": sub_sid,
                        }),
                    )
                    .await;
            }
            return Ok(json!({
                "ok": false,
                "delegation_id": dlg_id,
                "sub_session_id": sub_sid,
                "provider_id": target_pid,
                "status": "timeout",
                "duration_ms": dur_ms,
                "error": err.message,
            }));
        }

        let new_events =
            store::list_supervisor_events(&self.data_dir, &sub_sid, prev_max_seq, 300)
                .unwrap_or_default();
        let reply_text = new_events
            .into_iter()
            .filter(|e| e.kind == "assistant_message")
            .filter_map(|e| e.payload.get("text").and_then(|v| v.as_str()).map(String::from))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
            .trim()
            .to_string();
        let dur_ms = t0.elapsed().as_millis() as u64;
        let reply_preview: String = reply_text.chars().take(2400).collect();

        if use_warm_pool {
            self.release_warm_worker(&pool_key, sub_sid.clone(), warm_slot_cap)
                .await;
        }

        if let Some(psid) = parent_sid {
            self.supervisor
                .emit_delegation_trace(
                    psid,
                    json!({
                        "delegation_id": dlg_id,
                        "status": "completed",
                        "role": role_label,
                        "group_id": resolved_group_id,
                        "reused_warm": reused_warm,
                        "provider_id": target_pid,
                        "model": target_model.clone().unwrap_or_default(),
                        "supervision_mode": eff_mode,
                        "prompt_preview": prompt_preview,
                        "result_text": reply_preview,
                        "duration_ms": dur_ms,
                        "sub_session_id": sub_sid,
                    }),
                )
                .await;
        }

        Ok(json!({
            "ok": true,
            "delegation_id": dlg_id,
            "sub_session_id": sub_sid,
            "role": role_label,
            "group_id": resolved_group_id,
            "reused_warm": reused_warm,
            "provider_id": target_pid,
            "model": target_model.unwrap_or_default(),
            "effort": target_effort.unwrap_or_default(),
            "supervision_mode": eff_mode,
            "permission_policy": eff_policy,
            "approval_mode": approval_mode,
            "duration_ms": dur_ms,
            "status": "completed",
            "reply_text": reply_text,
        }))
    }

    pub async fn fanout(
        &self,
        tasks: Vec<Value>,
        parent_session_id: Option<String>,
        max_concurrency: usize,
    ) -> Value {
        if tasks.is_empty() {
            return json!({ "ok": true, "count": 0, "succeeded": 0, "results": [] });
        }
        let profile_id = self.get_session_profile_id(parent_session_id.as_deref());
        let prof = self.get_profile(Some(&profile_id));
        let prof_task_cap = prof
            .get("max_tasks_per_turn")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_ALLOWED_DELEGATIONS_PER_TURN))
            .unwrap_or(DEFAULT_MAX_DELEGATIONS_PER_TURN);
        let effective_task_cap = prof_task_cap.max(DEFAULT_MAX_DELEGATIONS_PER_TURN);
        let capped_tasks: Vec<Value> = tasks.into_iter().take(effective_task_cap).collect();

        // R3: Single batched pre-dispatch approval for fanout on interactive parent session.
        let approval_enabled = crate::settings::is_multi_agent_approval_enabled(&self.data_dir);
        let mut approval_mode = if approval_enabled {
            "human_required"
        } else {
            "bypassed_beta_off"
        };
        if approval_enabled {
            if let Some(psid) = parent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let summary_tasks: Vec<Value> = capped_tasks
                    .iter()
                    .enumerate()
                    .map(|(i, t)| {
                        json!({
                            "index": i,
                            "label": t.get("label").and_then(|v| v.as_str()).unwrap_or(""),
                            "role": t.get("role").and_then(|v| v.as_str()).unwrap_or("specialist"),
                            "provider_id": t.get("provider_id").and_then(|v| v.as_str()).unwrap_or("default"),
                            "prompt_preview": t.get("prompt").and_then(|v| v.as_str()).unwrap_or("").chars().take(100).collect::<String>(),
                        })
                    })
                    .collect();
                let title = format!("多 Agent 并行扇出审批 · {} 个子任务", capped_tasks.len());
                let perm_input = json!({
                    "mode": "fanout",
                    "count": capped_tasks.len(),
                    "tasks": summary_tasks,
                });
                match self
                    .supervisor
                    .request_external_permission(psid, &title, "multi_agent_fanout", perm_input, 180)
                    .await
                {
                    Ok(Some(false)) => {
                        let fan_id = format!("fan_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                        self.supervisor
                            .emit_delegation_trace(
                                psid,
                                json!({
                                    "delegation_id": fan_id,
                                    "status": "rejected",
                                    "approval_mode": "human_required",
                                    "role": "fanout",
                                    "provider_id": "multi",
                                    "prompt_preview": format!("并行扇出 {} 个子任务被人工拒绝", capped_tasks.len()),
                                    "result_text": "Multi-agent fanout rejected by human",
                                    "duration_ms": 0,
                                }),
                            )
                            .await;
                        return json!({
                            "ok": false,
                            "status": "rejected",
                            "approval_mode": "human_required",
                            "count": capped_tasks.len(),
                            "succeeded": 0,
                            "error": "Multi-agent fanout rejected by human",
                            "results": [],
                        });
                    }
                    Ok(Some(true)) => {
                        approval_mode = "human_approved";
                    }
                    Ok(None) => {
                        approval_mode = "non_interactive_parent";
                    }
                    Err(e) => {
                        return json!({
                            "ok": false,
                            "status": "rejected",
                            "approval_mode": "human_required",
                            "count": capped_tasks.len(),
                            "succeeded": 0,
                            "error": format!("Multi-agent fanout approval failed: {}", e.message),
                            "results": [],
                        });
                    }
                }
            }
        }

        let prof_conc = prof
            .get("max_concurrency")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(4);
        let eff_global_conc = if max_concurrency == 0 {
            prof_conc
        } else {
            max_concurrency
        }
        .clamp(1, MAX_ALLOWED_CONCURRENCY);
        let sem = Arc::new(Semaphore::new(eff_global_conc));

        let mut group_sems: HashMap<String, Arc<Semaphore>> = HashMap::new();
        if let Some(groups) = prof.get("groups").and_then(|v| v.as_array()) {
            for g in groups {
                if let Some(gid) = g.get("id").and_then(|v| v.as_str()) {
                    let gc = g
                        .get("max_concurrency")
                        .and_then(|v| v.as_u64())
                        .map(|n| (n as usize).clamp(1, MAX_ALLOWED_CONCURRENCY))
                        .unwrap_or(eff_global_conc);
                    group_sems.insert(gid.to_string(), Arc::new(Semaphore::new(gc)));
                }
            }
        }
        let group_sems = Arc::new(group_sems);
        let prof_warm = prof
            .get("warm_pool")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let futs = capped_tasks
            .into_iter()
            .enumerate()
            .map(|(idx, t)| {
                let sem = Arc::clone(&sem);
                let group_sems = Arc::clone(&group_sems);
                let psid = parent_session_id.clone();
                async move {
                    let group_id = t.get("group_id").and_then(|v| v.as_str()).map(String::from);
                    let g_sem = group_id
                        .as_deref()
                        .and_then(|gid| group_sems.get(gid).cloned());
                    let _g_permit = match g_sem {
                        Some(gs) => gs.acquire_owned().await.ok(),
                        None => None,
                    };
                    let _permit = sem.acquire_owned().await.ok();
                    let role = t.get("role").and_then(|v| v.as_str()).map(String::from);
                    let label = t
                        .get("label")
                        .and_then(|v| v.as_str())
                        .or(group_id.as_deref())
                        .or(role.as_deref())
                        .map(String::from)
                        .unwrap_or_else(|| format!("task_{}", idx + 1));
                    let req = DelegateRequest {
                        prompt: t
                            .get("prompt")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        parent_session_id: psid,
                        role,
                        group_id,
                        provider_id: t.get("provider_id").and_then(|v| v.as_str()).map(String::from),
                        model: t.get("model").and_then(|v| v.as_str()).map(String::from),
                        effort: t.get("effort").and_then(|v| v.as_str()).map(String::from),
                        supervision_mode: t
                            .get("supervision_mode")
                            .and_then(|v| v.as_str())
                            .map(String::from),
                        permission_policy: t
                            .get("permission_policy")
                            .and_then(|v| v.as_str())
                            .map(String::from),
                        cwd: t.get("cwd").and_then(|v| v.as_str()).map(String::from),
                        project_id: t.get("project_id").and_then(|v| v.as_str()).map(String::from),
                        inherit_memory: t
                            .get("inherit_memory")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true),
                        warm_pool: Some(
                            t.get("warm_pool")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(prof_warm),
                        ),
                        timeout_sec: t
                            .get("timeout_sec")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(180.0),
                    };
                    let mut out_map: Map<String, Value> = match self.delegate_inner(req, true).await {
                        Ok(v) => v.as_object().cloned().unwrap_or_default(),
                        Err(e) => {
                            let mut m = Map::new();
                            m.insert("ok".to_string(), json!(false));
                            m.insert("status".to_string(), json!("failed"));
                            m.insert("error".to_string(), json!(e.message));
                            m
                        }
                    };
                    out_map.insert("index".to_string(), json!(idx));
                    out_map.insert("label".to_string(), json!(label));
                    Value::Object(out_map)
                }
            });
        let results = join_all(futs).await;
        let ok_count = results
            .iter()
            .filter(|r| r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false))
            .count();
        let warm_reused = results
            .iter()
            .filter(|r| r.get("reused_warm").and_then(|v| v.as_bool()).unwrap_or(false))
            .count();
        json!({
            "ok": ok_count > 0,
            "approval_mode": approval_mode,
            "max_concurrency": eff_global_conc,
            "warm_reused": warm_reused,
            "count": results.len(),
            "succeeded": ok_count,
            "results": results,
        })
    }

    pub async fn explicit_dispatch(
        &self,
        parent_session_id: &str,
        raw_user_text: &str,
        tasks: Vec<Value>,
        max_concurrency: usize,
    ) -> Result<Value, OrchestratorError> {
        if tasks.is_empty() {
            return Err(OrchestratorError::bad_request("Dispatch tasks cannot be empty"));
        }
        self.supervisor
            .emit_user_and_assistant_messages(parent_session_id, raw_user_text, "")
            .await;

        let res = if tasks.len() == 1 {
            let t = &tasks[0];
            let req = DelegateRequest {
                prompt: t
                    .get("prompt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                parent_session_id: Some(parent_session_id.to_string()),
                role: t.get("role").and_then(|v| v.as_str()).map(String::from),
                group_id: t.get("group_id").and_then(|v| v.as_str()).map(String::from),
                provider_id: t.get("provider_id").and_then(|v| v.as_str()).map(String::from),
                model: t.get("model").and_then(|v| v.as_str()).map(String::from),
                effort: t.get("effort").and_then(|v| v.as_str()).map(String::from),
                supervision_mode: t.get("supervision_mode").and_then(|v| v.as_str()).map(String::from),
                permission_policy: t.get("permission_policy").and_then(|v| v.as_str()).map(String::from),
                cwd: t.get("cwd").and_then(|v| v.as_str()).map(String::from),
                project_id: t.get("project_id").and_then(|v| v.as_str()).map(String::from),
                inherit_memory: true,
                warm_pool: t.get("warm_pool").and_then(|v| v.as_bool()),
                timeout_sec: t.get("timeout_sec").and_then(|v| v.as_f64()).unwrap_or(180.0),
            };
            let single = self.delegate(req).await?;
            let ok = single.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            json!({
                "ok": ok,
                "count": 1,
                "succeeded": if ok { 1 } else { 0 },
                "warm_reused": if single.get("reused_warm").and_then(|v| v.as_bool()).unwrap_or(false) { 1 } else { 0 },
                "results": [single],
            })
        } else {
            self.fanout(tasks, Some(parent_session_id.to_string()), max_concurrency)
                .await
        };

        let results = res
            .get("results")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let succeeded = res.get("succeeded").and_then(|v| v.as_u64()).unwrap_or(0);
        let warm_reused = res.get("warm_reused").and_then(|v| v.as_u64()).unwrap_or(0);
        let mut md = format!(
            "### 多 Agent 协作结果（{}/{} 成功{}）\n\n",
            succeeded,
            results.len(),
            if warm_reused > 0 {
                format!(" · Warm 复用 {}", warm_reused)
            } else {
                String::new()
            }
        );
        for (i, item) in results.iter().enumerate() {
            let role = item
                .get("group_id")
                .and_then(|v| v.as_str())
                .or_else(|| item.get("role").and_then(|v| v.as_str()))
                .or_else(|| item.get("label").and_then(|v| v.as_str()))
                .unwrap_or("worker");
            let pid = item.get("provider_id").and_then(|v| v.as_str()).unwrap_or("-");
            let dur = item.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);
            let ok = item.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let warm_tag = if item.get("reused_warm").and_then(|v| v.as_bool()).unwrap_or(false) {
                " · Warm"
            } else {
                ""
            };
            md.push_str(&format!(
                "#### {}. `{}` (`{}` · {}ms{})\n",
                i + 1,
                role,
                pid,
                dur,
                warm_tag
            ));
            if ok {
                let txt = item
                    .get("reply_text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("（无正文返回）");
                md.push_str(txt);
            } else {
                let err = item
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("执行失败");
                md.push_str(&format!("> 执行失败：{}", err));
            }
            md.push_str("\n\n");
        }

        self.supervisor
            .emit_user_and_assistant_messages(parent_session_id, "", &md)
            .await;

        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::broadcast;

    #[test]
    fn narrow_only_safety_helpers() {
        assert_eq!(narrow_supervision_mode(Some("triage"), Some("dev")), "triage");
        assert_eq!(narrow_supervision_mode(Some("dev"), Some("triage")), "triage");
        assert_eq!(narrow_permission(Some("ask_all"), Some("auto_safe_all")), "ask_all");
        assert_eq!(narrow_permission(Some("auto_safe_all"), Some("auto_wf_read")), "auto_wf_read");
    }

    #[tokio::test]
    async fn profile_crud_depth_cycle_guards_and_live_mock_delegate_fanout() {
        let dir = std::env::temp_dir().join(format!("ade_orch_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Mock",
                        "command": "wf",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let (tx, _) = broadcast::channel(64);
        let sup = SupervisorManager::new(dir.clone(), tx);
        let orch = OrchestratorManager::new(dir.clone(), Arc::clone(&sup));

        assert_eq!(orch.delete_profile("single").unwrap_err().status_code, 400);
        let saved = orch
            .upsert_profile(
                "review_team",
                &json!({
                    "name": "Review Team",
                    "mode": "role_router",
                    "roles": { "reviewer": { "provider_id": "mock-acp", "supervision_mode": "triage" } }
                }),
            )
            .unwrap();
        assert_eq!(saved["id"], "review_team");
        orch.set_default_profile("review_team").unwrap();
        assert_eq!(orch.get_default_profile_id(), "review_team");

        let d1 = orch
            .delegate(DelegateRequest {
                prompt: "请审核 SPI 时钟配置".to_string(),
                role: Some("reviewer".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(d1["ok"], true);
        assert_eq!(d1["supervision_mode"], "triage");
        assert!(!d1["reply_text"].as_str().unwrap().is_empty());

        // Depth block
        let child_sid = d1["sub_session_id"].as_str().unwrap().to_string();
        if let Ok(mut st) = orch.state.lock() {
            st.session_depth.insert(child_sid.clone(), DEFAULT_MAX_DEPTH);
        }
        let blocked_d = orch
            .delegate(DelegateRequest {
                prompt: "deep call".to_string(),
                parent_session_id: Some(child_sid.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(blocked_d["status"], "blocked_depth");

        // Cycle block
        if let Ok(mut st) = orch.state.lock() {
            st.session_depth.insert("cyc_sess".to_string(), 1);
            st.session_chain.insert(
                "cyc_sess".to_string(),
                vec!["mock-acp".to_string(), "other-acp".to_string()],
            );
        }
        let blocked_c = orch
            .delegate(DelegateRequest {
                prompt: "loop back".to_string(),
                parent_session_id: Some("cyc_sess".to_string()),
                provider_id: Some("mock-acp".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(blocked_c["status"], "blocked_cycle");

        // Fanout
        let fo = orch
            .fanout(
                vec![
                    json!({ "label": "t1", "prompt": "check A", "provider_id": "mock-acp" }),
                    json!({ "label": "t2", "prompt": "check B", "provider_id": "mock-acp" }),
                ],
                None,
                2,
            )
            .await;
        assert_eq!(fo["ok"], true);
        assert_eq!(fo["succeeded"], 2);

        assert!(orch.delete_profile("review_team").unwrap());
        assert_eq!(orch.get_default_profile_id(), "single");

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn multi_agent_approval_beta_switch_gates_and_toggles_cleanly() {
        let dir = std::env::temp_dir().join(format!("ade_orch_r3_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            json!({
                "acp_providers": {
                    "mock-acp": {
                        "enabled": true,
                        "label": "Mock",
                        "command": "wf",
                        "args": ["mock-acp"],
                        "multiplex": true,
                        "pass_mcp_servers": false,
                        "startup_timeout_sec": 10
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        assert!(crate::settings::is_multi_agent_approval_enabled(&dir));

        let (tx, _) = broadcast::channel(64);
        let sup = SupervisorManager::new(dir.clone(), tx);
        let orch = OrchestratorManager::new(dir.clone(), Arc::clone(&sup));

        let parent = sup
            .create_thread_session(CreateThreadOpts {
                provider_id: Some("mock-acp".to_string()),
                title: Some("Parent Thread".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let parent_sid = parent["session"]["session_id"].as_str().unwrap().to_string();

        // 1. Default ON: delegate pauses parent on WAITING_PERMISSION; human rejects -> Err
        let orch_c = Arc::clone(&orch);
        let psid_c = parent_sid.clone();
        let rej_task = tokio::spawn(async move {
            orch_c
                .delegate(DelegateRequest {
                    prompt: "请分析接口定义".to_string(),
                    parent_session_id: Some(psid_c),
                    provider_id: Some("mock-acp".to_string()),
                    ..Default::default()
                })
                .await
        });

        let mut req_id_opt: Option<String> = None;
        for _ in 0..60 {
            if let Ok(detail) = sup.get_session_detail(&parent_sid).await {
                let sess = &detail["session"];
                if sess["status"] == "WAITING_PERMISSION" {
                    if let Some(arr) = sess["pending_permissions"].as_array() {
                        if let Some(first) = arr.first() {
                            assert_eq!(first["tool_kind"], "multi_agent_delegate");
                            req_id_opt = first["request_id"].as_str().map(String::from);
                            break;
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let req_id = req_id_opt.expect("expected WAITING_PERMISSION for multi_agent_delegate");
        sup.resolve_permission(&parent_sid, &req_id, Some("reject_once"), false)
            .await
            .unwrap();
        let rej_res = rej_task.await.unwrap();
        assert!(rej_res.is_err());
        assert_eq!(rej_res.unwrap_err().status_code, 403);

        // 2. Default ON: human allows once -> delegate succeeds
        let orch_c2 = Arc::clone(&orch);
        let psid_c2 = parent_sid.clone();
        let allow_task = tokio::spawn(async move {
            orch_c2
                .delegate(DelegateRequest {
                    prompt: "请审核协议文档".to_string(),
                    parent_session_id: Some(psid_c2),
                    provider_id: Some("mock-acp".to_string()),
                    ..Default::default()
                })
                .await
        });
        let mut req_id2: Option<String> = None;
        for _ in 0..60 {
            if let Ok(detail) = sup.get_session_detail(&parent_sid).await {
                let sess = &detail["session"];
                if let Some(first) = sess["pending_permissions"].as_array().and_then(|a| a.first()) {
                    req_id2 = first["request_id"].as_str().map(String::from);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        sup.resolve_permission(&parent_sid, &req_id2.expect("expected perm"), Some("allow_once"), false)
            .await
            .unwrap();
        let allow_res = allow_task.await.unwrap().unwrap();
        assert_eq!(allow_res["ok"], true);
        assert_eq!(allow_res["approval_mode"], "human_approved");

        // 3. Toggle OFF -> autonomous delegation without waiting for human permission
        crate::settings::save_app_settings(
            &dir,
            &json!({ "general": { "multi_agent_approval_enabled": false } }),
        );
        let auto_res = orch
            .delegate(DelegateRequest {
                prompt: "自动委派测试".to_string(),
                parent_session_id: Some(parent_sid.clone()),
                provider_id: Some("mock-acp".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(auto_res["ok"], true);
        assert_eq!(auto_res["approval_mode"], "bypassed_beta_off");

        // 4. Toggle back ON -> gate restored immediately
        crate::settings::save_app_settings(
            &dir,
            &json!({ "general": { "multi_agent_approval_enabled": true } }),
        );
        assert!(crate::settings::is_multi_agent_approval_enabled(&dir));

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn custom_roles_groups_high_fanout_and_warm_pool_reuse_work() {
        let dir = std::env::temp_dir().join(format!("ade_orch_warm_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("registry")).unwrap();
        crate::settings::save_app_settings(
            &dir,
            &json!({ "general": { "multi_agent_approval_enabled": false } }),
        );
        let (tx, _) = broadcast::channel(128);
        let sup = SupervisorManager::new(dir.clone(), tx);
        let orch = OrchestratorManager::new(dir.clone(), Arc::clone(&sup));

        // Upsert profile with custom role + grouped warm pool + 128-task queue cap
        orch.upsert_profile(
            "swarm_128",
            &json!({
                "name": "128 分组并发池",
                "mode": "role_router",
                "max_tasks_per_turn": 128,
                "max_concurrency": 4,
                "warm_pool": true,
                "roles": {
                    "auditor_x": {
                        "label": "自定义审计员",
                        "provider_id": "mock-acp",
                        "supervision_mode": "triage",
                        "warm_pool": true
                    }
                },
                "groups": [
                    {
                        "id": "grp_scan",
                        "name": "检索组",
                        "role": "auditor_x",
                        "provider_id": "mock-acp",
                        "supervision_mode": "triage",
                        "max_instances": 128,
                        "max_concurrency": 2,
                        "warm_pool": true
                    }
                ]
            }),
        )
        .unwrap();

        let parent = sup
            .create_thread_session(CreateThreadOpts {
                session_id: Some("thr_warm_parent".to_string()),
                provider_id: Some("mock-acp".to_string()),
                title: Some("Warm Pool Parent".to_string()),
                permission_policy: Some("auto_safe_all".to_string()),
                supervision_mode: Some("dev".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
        let parent_sid = parent["session"]["session_id"].as_str().unwrap().to_string();
        assert_eq!(parent_sid, "thr_warm_parent");
        orch.set_session_profile(&parent_sid, "swarm_128").unwrap();

        // Dispatch 8 tasks (> old hard cap of 6) through group `grp_scan` with concurrency 2 -> warm workers MUST be reused!
        let tasks: Vec<Value> = (1..=8)
            .map(|i| {
                json!({
                    "label": format!("slice_{}", i),
                    "group_id": "grp_scan",
                    "prompt": format!("分析切片 {}", i),
                })
            })
            .collect();
        let res = orch
            .explicit_dispatch(&parent_sid, "/swarm grp_scan 8 切片检查", tasks, 2)
            .await
            .unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["count"], 8);
        assert_eq!(res["succeeded"], 8);
        assert!(
            res["warm_reused"].as_u64().unwrap_or(0) >= 1,
            "Expected warm pool reuse across 8 tasks with concurrency=2, got: {:?}",
            res
        );

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
    }
}
