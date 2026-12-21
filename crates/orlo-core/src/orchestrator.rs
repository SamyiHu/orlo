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
use tokio::sync::Semaphore;

pub const DEFAULT_MAX_DEPTH: usize = 2;
pub const DEFAULT_MAX_DELEGATIONS_PER_TURN: usize = 6;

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
}

impl OrchestratorManager {
    pub fn new(data_dir: PathBuf, supervisor: Arc<SupervisorManager>) -> Arc<Self> {
        let mgr = Arc::new(Self {
            config_path: data_dir.join("registry").join("orchestrator_profiles.json"),
            data_dir,
            supervisor,
            state: StdMutex::new(OrchState::default()),
        });
        mgr.ensure_config_exists();
        mgr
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
        let normalized = json!({
            "id": pid,
            "name": payload.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(pid),
            "mode": payload.get("mode").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or("role_router"),
            "description": payload.get("description").and_then(|v| v.as_str()).unwrap_or("").trim(),
            "lead": payload.get("lead").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null),
            "roles": payload.get("roles").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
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
        lines.push(
            "安全约束：子 ACP 权限严格遵循 narrow_only（不超过父会话权限，只读模式不可委派写模式），禁止自环递归。".to_string(),
        );
        lines.join("\n")
    }

    pub async fn delegate(&self, req: DelegateRequest) -> Result<Value, OrchestratorError> {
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
        let role_cfg = req
            .role
            .as_deref()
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
                role_cfg
                    .get("effort")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(String::from);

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
                .or_else(|| role_cfg.get("supervision_mode").and_then(|v| v.as_str())),
        );
        let eff_policy = narrow_permission(
            parent_rec.as_ref().map(|r| r.permission_policy.as_str()),
            req.permission_policy.as_deref(),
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

        if let Some(psid) = parent_sid {
            self.supervisor
                .emit_delegation_trace(
                    psid,
                    json!({
                        "delegation_id": dlg_id,
                        "status": "running",
                        "role": role_label,
                        "provider_id": target_pid,
                        "model": target_model.clone().unwrap_or_default(),
                        "supervision_mode": eff_mode,
                        "prompt_preview": prompt_preview,
                    }),
                )
                .await;
        }

        let title_snippet: String = clean_prompt.chars().take(36).collect();
        let created = match self
            .supervisor
            .create_thread_session(CreateThreadOpts {
                provider_id: Some(target_pid.clone()),
                title: Some(format!(
                    "[委派:{}] {}",
                    req.role.as_deref().unwrap_or(&target_pid),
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
                    &dlg_id,
                    next_depth,
                )),
                attachments: Vec::new(),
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
                    "provider_id": target_pid,
                    "status": "failed",
                    "duration_ms": dur_ms,
                    "error": err.message,
                }));
            }
        };

        let sub_sid = created["session"]["session_id"]
            .as_str()
            .unwrap_or("")
            .to_string();
        if let Ok(mut st) = self.state.lock() {
            let mut next_chain = parent_chain;
            next_chain.push(target_pid.clone());
            st.session_depth.insert(sub_sid.clone(), next_depth);
            st.session_chain.insert(sub_sid.clone(), next_chain);
        }

        if let Some(ref model_val) = target_model {
            let _ = self
                .supervisor
                .set_config_option(&sub_sid, "model", model_val)
                .await;
        }
        if let Some(ref eff_val) = target_effort {
            for cid in ["reasoning_effort", "effort", "thinking_budget"] {
                if self
                    .supervisor
                    .set_config_option(&sub_sid, cid, eff_val)
                    .await
                    .is_ok()
                {
                    break;
                }
            }
        }

        let prev_max_seq = store::list_supervisor_events(&self.data_dir, &sub_sid, 0, 500)
            .ok()
            .and_then(|ev| ev.last().map(|e| e.seq))
            .unwrap_or(0);

        if let Err(err) = self
            .supervisor
            .send_prompt(&sub_sid, clean_prompt, None, false)
            .await
        {
            let dur_ms = t0.elapsed().as_millis() as u64;
            return Ok(json!({
                "ok": false,
                "delegation_id": dlg_id,
                "sub_session_id": sub_sid,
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

        if let Some(psid) = parent_sid {
            self.supervisor
                .emit_delegation_trace(
                    psid,
                    json!({
                        "delegation_id": dlg_id,
                        "status": "completed",
                        "role": role_label,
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
            "provider_id": target_pid,
            "model": target_model.unwrap_or_default(),
            "effort": target_effort.unwrap_or_default(),
            "supervision_mode": eff_mode,
            "permission_policy": eff_policy,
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
        let sem = Arc::new(Semaphore::new(max_concurrency.clamp(1, 5)));
        let futs = tasks
            .into_iter()
            .take(DEFAULT_MAX_DELEGATIONS_PER_TURN)
            .enumerate()
            .map(|(idx, t)| {
                let sem = Arc::clone(&sem);
                let psid = parent_session_id.clone();
                async move {
                    let _permit = sem.acquire_owned().await.ok();
                    let role = t.get("role").and_then(|v| v.as_str()).map(String::from);
                    let label = t
                        .get("label")
                        .and_then(|v| v.as_str())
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
                        timeout_sec: t
                            .get("timeout_sec")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(180.0),
                    };
                    let mut out_map: Map<String, Value> = match self.delegate(req).await {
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
        json!({
            "ok": ok_count > 0,
            "count": results.len(),
            "succeeded": ok_count,
            "results": results,
        })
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
                        "command": "orlo",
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
}
