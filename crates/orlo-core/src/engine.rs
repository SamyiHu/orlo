//! Pure-Rust GraphIR v2.0 DAG execution engine (zero Python, zero LLM required for deterministic graphs).
//!
//! Supports all 9 `NodeKind`s: `input`, `script` (including generic `builtin_op`s and `command`),
//! `mcp_tool`, `condition`, `gate` (hard L2 human gate), `agent_skill`, `agent_router`,
//! `foreach` (bounded parallel fanout), and `bot_unit` (Swarm lineage & ToolPack narrowing).

use crate::evolution::EvolutionManager;
use crate::ir::{
    self, discover_graphs_and_workflows, evaluate_condition, resolve_value, EdgeKind, GraphIR,
    GraphNode, NodeKind,
};
use crate::privacy::PrivacyGate;
use crate::settings::utc_now_iso;
use crate::store::{
    self, ArtifactRecord, RunRecord, StepRecord, ToolCallRecord,
};
use crate::supervisor::{GraphNodeTaskOpts, SupervisorManager};
use crate::swarm::{BotControlEnvelope, SpawnParams, SwarmEngine};
use crate::tool_packs::{self, ResolveToolPacksInput};
use crate::workspace::{normalize_lexical, resolve_confined_under, EffectiveWorkspace};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::{broadcast, Semaphore};

#[derive(Debug, Clone)]
pub struct EngineError {
    pub status_code: u16,
    pub code: &'static str,
    pub message: String,
}

impl EngineError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self { status_code: 400, code: "bad_request", message: msg.into() }
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self { status_code: 403, code: "permission_denied", message: msg.into() }
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self { status_code: 404, code: "not_found", message: msg.into() }
    }
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self { status_code: 409, code: "conflict", message: msg.into() }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self { status_code: 500, code: "internal_error", message: msg.into() }
    }
}

fn gen_run_id() -> String {
    let ts = utc_now_iso()
        .replace(['-', ':', 'T', 'Z'], "")
        .chars()
        .take(14)
        .collect::<String>();
    let short = &uuid::Uuid::new_v4().simple().to_string()[..6];
    format!("run_{}_{}", ts, short)
}

fn new_artifact_id() -> String {
    format!("art_{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

fn log_line(step_id: Option<&str>, level: &str, msg: &str) -> String {
    let sid = step_id.unwrap_or("engine");
    format!("[{}] [{}] [{}] {}", utc_now_iso(), level, sid, msg)
}

fn parse_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                if in_quotes && chars.peek() == Some(&'"') {
                    chars.next();
                    cur.push('"');
                } else {
                    in_quotes = !in_quotes;
                }
            }
            ',' if !in_quotes => {
                fields.push(cur.trim().to_string());
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    fields.push(cur.trim().to_string());
    fields
}

fn is_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => {
            let l = s.trim().to_ascii_lowercase();
            !l.is_empty() && l != "false" && l != "0" && l != "null" && l != "none"
        }
        Value::Array(a) => !a.is_empty(),
        Value::Object(m) => !m.is_empty(),
    }
}

struct NodeExecOutput {
    status: String, // SUCCEEDED | FAILED | SKIPPED | WAITING_HUMAN | WAITING_AI
    output: Value,
    error: Option<String>,
    suspend_reason: Option<String>,
    suspend_payload: Value,
    artifacts: Vec<ArtifactRecord>,
    tool_calls: Vec<ToolCallRecord>,
    active_handles: Option<Vec<String>>,
    param_patch: Option<Map<String, Value>>,
}

impl NodeExecOutput {
    fn ok(output: Value) -> Self {
        Self {
            status: "SUCCEEDED".to_string(),
            output,
            error: None,
            suspend_reason: None,
            suspend_payload: json!({}),
            artifacts: Vec::new(),
            tool_calls: Vec::new(),
            active_handles: None,
            param_patch: None,
        }
    }
    fn skipped(reason: &str) -> Self {
        Self {
            status: "SKIPPED".to_string(),
            output: json!({ "summary": reason }),
            error: None,
            suspend_reason: None,
            suspend_payload: json!({}),
            artifacts: Vec::new(),
            tool_calls: Vec::new(),
            active_handles: None,
            param_patch: None,
        }
    }
    fn failed(msg: impl Into<String>) -> Self {
        Self {
            status: "FAILED".to_string(),
            output: json!({}),
            error: Some(msg.into()),
            suspend_reason: None,
            suspend_payload: json!({}),
            artifacts: Vec::new(),
            tool_calls: Vec::new(),
            active_handles: None,
            param_patch: None,
        }
    }
    fn waiting_ai(reason: &str, payload: Value, msg: &str) -> Self {
        Self {
            status: "WAITING_AI".to_string(),
            output: json!({ "summary": msg }),
            error: None,
            suspend_reason: Some(reason.to_string()),
            suspend_payload: payload,
            artifacts: Vec::new(),
            tool_calls: Vec::new(),
            active_handles: None,
            param_patch: None,
        }
    }
    fn waiting_human(reason: &str, payload: Value, msg: &str) -> Self {
        Self {
            status: "WAITING_HUMAN".to_string(),
            output: json!({ "summary": msg }),
            error: None,
            suspend_reason: Some(reason.to_string()),
            suspend_payload: payload,
            artifacts: Vec::new(),
            tool_calls: Vec::new(),
            active_handles: None,
            param_patch: None,
        }
    }
}

pub struct RunEngine {
    pub data_dir: PathBuf,
    pub supervisor: Arc<SupervisorManager>,
    pub swarm: Arc<SwarmEngine>,
    pub evolution: EvolutionManager,
    pub(crate) extra_readonly_roots: Vec<PathBuf>,
    global_events_tx: broadcast::Sender<Value>,
    active_cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl RunEngine {
    pub fn new(
        data_dir: PathBuf,
        supervisor: Arc<SupervisorManager>,
        swarm: Arc<SwarmEngine>,
        global_events_tx: broadcast::Sender<Value>,
    ) -> Arc<Self> {
        Self::new_with_readonly_roots(data_dir, supervisor, swarm, global_events_tx, Vec::new())
    }

    pub fn new_with_readonly_roots(
        data_dir: PathBuf,
        supervisor: Arc<SupervisorManager>,
        swarm: Arc<SwarmEngine>,
        global_events_tx: broadcast::Sender<Value>,
        extra_readonly_roots: Vec<PathBuf>,
    ) -> Arc<Self> {
        let evolution = EvolutionManager::new(&data_dir);
        Arc::new(Self {
            data_dir,
            supervisor,
            swarm,
            evolution,
            extra_readonly_roots,
            global_events_tx,
            active_cancels: Mutex::new(HashMap::new()),
        })
    }

    pub fn runs_dir(&self) -> PathBuf {
        self.data_dir.join("runs")
    }

    fn publish(&self, event_type: &str, payload: Value) {
        let _ = self.global_events_tx.send(json!({
            "type": event_type,
            "ts": utc_now_iso(),
            "data": payload,
        }));
    }

    fn persist_and_publish(&self, run: &RunRecord) {
        let _ = store::save_run(&self.data_dir, run);
        self.publish(
            "run_updated",
            json!({
                "run_id": run.run_id,
                "workflow_id": run.workflow_id,
                "status": run.status,
                "current_step_id": run.current_step_id,
                "summary": run.summary,
            }),
        );
    }

    fn register_cancel_flag(&self, run_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut guard = self.active_cancels.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(run_id.to_string(), Arc::clone(&flag));
        flag
    }

    fn clear_cancel_flag(&self, run_id: &str) {
        let mut guard = self.active_cancels.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(run_id);
    }

    pub fn load_graph_for_workflow(&self, workflow_id: &str) -> Result<GraphIR, EngineError> {
        let (graphs, _) = discover_graphs_and_workflows(&self.data_dir);
        graphs
            .into_iter()
            .find(|g| g.id == workflow_id)
            .ok_or_else(|| EngineError::not_found(format!("Workflow not found: {}", workflow_id)))
    }

    pub fn build_ai_view(&self, run: &RunRecord) -> Value {
        let steps_json: Vec<Value> = run
            .steps
            .iter()
            .map(|s| {
                json!({
                    "step_id": s.step_id,
                    "name": s.name,
                    "kind": s.kind,
                    "risk": s.risk,
                    "depends_on": s.depends_on,
                    "stage": s.stage,
                    "execution_mode": s.execution_mode,
                    "status": s.status,
                    "attempt": s.attempt,
                    "rework_count": s.rework_count,
                    "duration_ms": s.duration_ms,
                    "error": s.error,
                    "output_summary": s.output.get("summary"),
                    "highlights": s.output.get("highlights"),
                    "key_metrics": s.output.get("metrics"),
                    "tool_calls": s.tool_calls,
                })
            })
            .collect();
        let artifacts_json: Vec<Value> = run
            .artifacts
            .iter()
            .map(|a| {
                json!({
                    "artifact_id": a.artifact_id,
                    "name": a.name,
                    "kind": a.kind,
                    "path": a.path,
                    "cloud_safe": a.cloud_safe,
                    "summary": a.summary,
                })
            })
            .collect();
        let start = run.logs.len().saturating_sub(15);
        let raw = json!({
            "run_id": run.run_id,
            "workflow_id": run.workflow_id,
            "status": run.status,
            "current_step_id": run.current_step_id,
            "summary": run.summary,
            "params": run.params,
            "suspend_info": run.suspend_info,
            "steps": steps_json,
            "artifacts": artifacts_json,
            "recent_logs": &run.logs[start..],
        });
        PrivacyGate::from_data_dir(&self.data_dir)
            .with_source("工作流视图")
            .sanitize_json(&raw)
    }

    pub fn resolve_artifact_file(&self, run_id: &str, artifact_id: &str) -> Result<(PathBuf, ArtifactRecord), EngineError> {
        let run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        let art = run
            .artifacts
            .into_iter()
            .find(|a| a.artifact_id == artifact_id)
            .ok_or_else(|| EngineError::not_found(format!("Artifact not found: {}", artifact_id)))?;
        let runs_root = self.runs_dir();
        let _ = fs::create_dir_all(&runs_root);
        let rel_path = art
            .path
            .strip_prefix("runs/")
            .or_else(|| art.path.strip_prefix("runs\\"))
            .unwrap_or(&art.path);
        let resolved = resolve_confined_under(&runs_root, rel_path)
            .map_err(|_| EngineError::forbidden("Artifact path escapes runs/ directory"))?;
        if !resolved.is_file() {
            return Err(EngineError::not_found("Artifact file does not exist on disk"));
        }
        Ok((resolved, art))
    }

    /// Saves a human-uploaded file under `runs/{run_id}/uploads/` and registers it on the run.
    pub fn save_run_upload(
        &self,
        run_id: &str,
        step_id: Option<&str>,
        raw_filename: &str,
        bytes: &[u8],
    ) -> Result<ArtifactRecord, EngineError> {
        let mut run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        let base_name = raw_filename
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(raw_filename)
            .trim();
        let cleaned: String = base_name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let collapsed = cleaned.trim_start_matches('.').trim_matches('_');
        let sanitized_name = if collapsed.is_empty() {
            "upload.bin".to_string()
        } else {
            collapsed.chars().take(120).collect::<String>()
        };
        let ext = Path::new(&sanitized_name)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let kind = match ext.as_str() {
            "mp4" | "webm" | "mov" => "video",
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" => "image",
            "html" | "htm" => "html",
            "md" | "markdown" => "markdown",
            "json" => "json",
            _ => "file",
        };
        let runs_root = self.runs_dir();
        let _ = fs::create_dir_all(&runs_root);
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let rel_target = format!("{}/uploads/{}_{}", run_id, short_id, sanitized_name);
        let dest = resolve_confined_under(&runs_root, &rel_target)
            .map_err(|_| EngineError::forbidden("Upload path escapes runs/ directory"))?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| EngineError::internal(e.to_string()))?;
        }
        fs::write(&dest, bytes).map_err(|e| EngineError::internal(e.to_string()))?;
        let rel_saved = dest
            .strip_prefix(fs::canonicalize(&runs_root).unwrap_or_else(|_| runs_root.clone()))
            .or_else(|_| dest.strip_prefix(&runs_root))
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| rel_target.clone());
        let resolved_step = step_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("human_upload")
            .to_string();
        let art = ArtifactRecord {
            artifact_id: new_artifact_id(),
            run_id: run_id.to_string(),
            step_id: resolved_step,
            name: sanitized_name,
            kind: kind.to_string(),
            path: rel_saved,
            cloud_safe: true,
            summary: format!("Human uploaded file ({} bytes)", bytes.len()),
            parent_ids: Vec::new(),
            created_at: utc_now_iso(),
        };
        run.artifacts.push(art.clone());
        self.persist_and_publish(&run);
        Ok(art)
    }

    pub fn create_run_record(
        &self,
        workflow_id: &str,
        params: Option<Value>,
        trigger_source: &str,
    ) -> Result<(RunRecord, GraphIR), EngineError> {
        let graph = self.load_graph_for_workflow(workflow_id)?;
        let (deps_map, stage_map, mode_map) = graph.compute_dag();
        let mut merged_params = graph.default_params();
        if let Some(Value::Object(override_map)) = params {
            for (k, v) in override_map {
                merged_params.insert(k, v);
            }
        }
        let mut ordered_nodes = graph.nodes.clone();
        ordered_nodes.sort_by_key(|n| (stage_map.get(&n.id).copied().unwrap_or(0), n.id.clone()));
        let steps: Vec<StepRecord> = ordered_nodes
            .iter()
            .map(|n| StepRecord {
                step_id: n.id.clone(),
                name: n.name.clone(),
                kind: n.kind.as_str().to_string(),
                risk: n.risk.as_str().to_string(),
                depends_on: deps_map.get(&n.id).cloned().unwrap_or_default(),
                stage: stage_map.get(&n.id).copied().unwrap_or(0) as i64,
                execution_mode: mode_map
                    .get(&n.id)
                    .cloned()
                    .unwrap_or_else(|| "serial".to_string()),
                status: "PENDING".to_string(),
                attempt: 0,
                rework_count: 0,
                started_at: None,
                finished_at: None,
                duration_ms: None,
                output: json!({}),
                error: None,
                suspend_reason: None,
                suspend_payload: json!({}),
                tool_calls: Vec::new(),
            })
            .collect();

        let now = utc_now_iso();
        let run_id = gen_run_id();
        let snap = serde_json::to_value(&graph).unwrap_or_else(|_| json!({}));
        let run = RunRecord {
            run_id: run_id.clone(),
            workflow_id: graph.id.clone(),
            workflow_version: graph.version.clone(),
            status: "PENDING".to_string(),
            trigger_source: if trigger_source.trim().is_empty() {
                "manual".to_string()
            } else {
                trigger_source.trim().to_string()
            },
            params: Value::Object(merged_params),
            current_step_id: None,
            created_at: now.clone(),
            started_at: None,
            finished_at: None,
            duration_ms: None,
            summary: String::new(),
            suspend_info: json!({}),
            graph_snapshot: snap,
            steps,
            artifacts: Vec::new(),
            logs: vec![log_line(None, "INFO", &format!("Created run {} for workflow {}", run_id, graph.id))],
        };
        store::save_run(&self.data_dir, &run).map_err(EngineError::internal)?;
        self.publish(
            "run_created",
            json!({ "run_id": run.run_id, "workflow_id": run.workflow_id, "status": run.status }),
        );
        Ok((run, graph))
    }

    pub async fn start_and_execute(
        self: &Arc<Self>,
        workflow_id: &str,
        params: Option<Value>,
        trigger_source: &str,
    ) -> Result<RunRecord, EngineError> {
        let (run, graph) = self.create_run_record(workflow_id, params, trigger_source)?;
        self.execute_graph_from_checkpoint(run, graph, None, Map::new(), HashMap::new())
            .await
    }

    pub async fn execute_run(self: &Arc<Self>, run_id: &str) -> Result<RunRecord, EngineError> {
        let run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        let graph: GraphIR = if run.graph_snapshot.is_object()
            && run.graph_snapshot.get("nodes").is_some()
        {
            serde_json::from_value(run.graph_snapshot.clone())
                .map_err(|e| EngineError::internal(format!("Invalid graph snapshot: {}", e)))?
        } else {
            self.load_graph_for_workflow(&run.workflow_id)?
        };
        self.execute_graph_from_checkpoint(run, graph, None, Map::new(), HashMap::new())
            .await
    }

    pub fn cancel_run(&self, run_id: &str, note: &str) -> Result<RunRecord, EngineError> {
        let mut run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        if let Some(flag) = self
            .active_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(run_id)
        {
            flag.store(true, Ordering::Relaxed);
        }
        if matches!(run.status.as_str(), "SUCCEEDED" | "FAILED" | "REJECTED" | "CANCELLED") {
            return Ok(run);
        }
        run.status = "CANCELLED".to_string();
        run.finished_at = Some(utc_now_iso());
        run.summary = if note.trim().is_empty() {
            "Cancelled by operator".to_string()
        } else {
            format!("Cancelled: {}", note.trim())
        };
        for s in &mut run.steps {
            if matches!(s.status.as_str(), "RUNNING" | "WAITING_HUMAN" | "WAITING_AI") {
                s.status = "CANCELLED".to_string();
                s.finished_at = Some(utc_now_iso());
                s.error = Some(run.summary.clone());
            }
        }
        run.logs.push(log_line(run.current_step_id.as_deref(), "WARN", &run.summary));
        self.persist_and_publish(&run);
        Ok(run)
    }

    pub fn delete_run(&self, run_id: &str) -> Result<bool, EngineError> {
        let Some(run) = store::get_run(&self.data_dir, run_id).map_err(EngineError::internal)? else {
            return Ok(false);
        };
        if run.status == "RUNNING" {
            return Err(EngineError::conflict(format!(
                "Run {} is currently RUNNING; cancel it first before deleting.",
                run_id
            )));
        }
        let deleted = store::delete_run_checked(&self.data_dir, run_id)
            .map_err(EngineError::internal)?;
        if deleted {
            let runs_root = self.runs_dir();
            if runs_root.is_dir() {
                if let Ok(target) = resolve_confined_under(&runs_root, run_id) {
                    if target != normalize_lexical(&fs::canonicalize(&runs_root).unwrap_or(runs_root))
                        && target.is_dir()
                    {
                        let _ = fs::remove_dir_all(&target);
                    }
                }
            }
            self.publish("run_deleted", json!({ "run_id": run_id }));
        }
        Ok(deleted)
    }

    pub async fn approve_human_gate(
        self: &Arc<Self>,
        run_id: &str,
        approve: bool,
        decision: Option<&str>,
        note: &str,
        edited_data: Option<Value>,
        actor: &str,
    ) -> Result<RunRecord, EngineError> {
        // HARD L2 HUMAN GATE: never allow AI/MCP or any non-human actor to approve/rework/reject.
        if actor != "human" {
            return Err(EngineError::forbidden(
                "L2 human gate cannot be approved programmatically via AI/MCP; requires explicit human confirmation.",
            ));
        }
        let mut run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        if run.status != "WAITING_HUMAN" {
            return Err(EngineError::conflict(format!(
                "Run {} is not WAITING_HUMAN (current: {})",
                run_id, run.status
            )));
        }
        let effective_decision = decision
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(if approve { "approve" } else { "reject" });
        let target_status = if effective_decision == "reject" {
            "REJECTED"
        } else {
            "RUNNING"
        };
        let cas_ok = store::compare_and_set_run_status(
            &self.data_dir,
            run_id,
            "WAITING_HUMAN",
            target_status,
        )
        .map_err(EngineError::internal)?;
        if !cas_ok {
            return Err(EngineError::conflict(format!(
                "Run {} is no longer WAITING_HUMAN (concurrent approval or state change)",
                run_id
            )));
        }

        let step_id = run.current_step_id.clone().unwrap_or_default();
        if effective_decision == "reject" {
            for s in &mut run.steps {
                if s.step_id == step_id {
                    s.status = "REJECTED".to_string();
                    s.finished_at = Some(utc_now_iso());
                    s.error = Some(if note.is_empty() {
                        "Rejected at L2 human gate".to_string()
                    } else {
                        note.to_string()
                    });
                }
            }
            run.status = "REJECTED".to_string();
            run.finished_at = Some(utc_now_iso());
            run.summary = format!(
                "Rejected by human at step '{}': {}",
                step_id,
                if note.is_empty() { "no reason given" } else { note }
            );
            run.logs.push(log_line(Some(&step_id), "WARN", &run.summary));
            self.persist_and_publish(&run);
            return Ok(run);
        }

        let graph: GraphIR = if run.graph_snapshot.is_object()
            && run.graph_snapshot.get("nodes").is_some()
        {
            serde_json::from_value(run.graph_snapshot.clone())
                .map_err(|e| EngineError::internal(format!("Invalid graph snapshot: {}", e)))?
        } else {
            self.load_graph_for_workflow(&run.workflow_id)?
        };

        if effective_decision == "rework" {
            let rework_edge = graph
                .edges
                .iter()
                .find(|e| e.kind == EdgeKind::Rework && e.source == step_id)
                .cloned()
                .ok_or_else(|| {
                    EngineError::bad_request(format!(
                        "Gate '{}' has no configured rework edge.",
                        step_id
                    ))
                })?;
            let max_reworks = graph
                .node_map()
                .get(&step_id)
                .and_then(|n| n.config.get("max_reworks"))
                .and_then(|v| v.as_i64())
                .unwrap_or(5);
            if let Some(gate_step) = run.steps.iter_mut().find(|s| s.step_id == step_id) {
                if gate_step.rework_count >= max_reworks {
                    return Err(EngineError::conflict(format!(
                        "Gate '{}' reached maximum rework limit ({}).",
                        step_id, max_reworks
                    )));
                }
                gate_step.rework_count += 1;
            }
            let target_id = rework_edge.target.clone();
            let (deps_map, _, _) = graph.compute_dag();
            let mut to_reset: HashSet<String> = HashSet::new();
            to_reset.insert(target_id.clone());
            let mut changed = true;
            while changed {
                changed = false;
                for (nid, deps) in &deps_map {
                    if !to_reset.contains(nid) && deps.iter().any(|d| to_reset.contains(d)) {
                        to_reset.insert(nid.clone());
                        changed = true;
                    }
                }
            }
            for s in &mut run.steps {
                if to_reset.contains(&s.step_id) {
                    s.status = "PENDING".to_string();
                    s.started_at = None;
                    s.finished_at = None;
                    s.duration_ms = None;
                    s.error = None;
                    s.suspend_reason = None;
                    s.suspend_payload = json!({});
                    s.output = json!({});
                }
            }
            run.suspend_info = json!({});
            run.logs.push(log_line(
                Some(&step_id),
                "WARN",
                &format!(
                    "Human requested rework from '{}' -> '{}': {}",
                    step_id,
                    target_id,
                    if note.is_empty() { "rework requested" } else { note }
                ),
            ));
            let mut feedback = HashMap::new();
            feedback.insert(
                target_id,
                if note.is_empty() {
                    "请根据人工审核意见重新修正产出".to_string()
                } else {
                    note.to_string()
                },
            );
            return self
                .execute_graph_from_checkpoint(run, graph, None, Map::new(), feedback)
                .await;
        }

        // Approve: reset gate step back to PENDING so execute_graph_from_checkpoint runs it with human_approved=true and continues downstream.
        if let Some(gate_step) = run.steps.iter_mut().find(|s| s.step_id == step_id) {
            gate_step.status = "PENDING".to_string();
            gate_step.suspend_reason = None;
            gate_step.suspend_payload = json!({});
        }
        run.logs.push(log_line(
            Some(&step_id),
            "INFO",
            &format!("Human approved L2 gate on step '{}'. {}", step_id, note),
        ));
        run.suspend_info = json!({});
        let mut edited_map = Map::new();
        if let Some(Value::Object(m)) = edited_data {
            edited_map = m;
        }
        self.execute_graph_from_checkpoint(
            run,
            graph,
            Some(step_id),
            edited_map,
            HashMap::new(),
        )
        .await
    }

    pub async fn resume_retry(
        self: &Arc<Self>,
        run_id: &str,
        param_patch: Option<Map<String, Value>>,
        diagnosis: &str,
        actor: &str,
    ) -> Result<RunRecord, EngineError> {
        let mut run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        if run.status == "WAITING_HUMAN" {
            return Err(EngineError::forbidden(format!(
                "Run {} is paused at an L2 human gate (WAITING_HUMAN). Use human approval instead.",
                run_id
            )));
        }
        if !matches!(run.status.as_str(), "WAITING_AI" | "FAILED" | "CANCELLED") {
            return Err(EngineError::conflict(format!(
                "Run {} cannot be retried from status {}",
                run_id, run.status
            )));
        }
        if let Some(patch) = param_patch.as_ref() {
            if let Some(pmap) = run.params.as_object_mut() {
                for (k, v) in patch {
                    pmap.insert(k.clone(), v.clone());
                }
            }
        }
        if let Some(cur) = run.current_step_id.clone() {
            if let Some(s) = run.steps.iter_mut().find(|x| x.step_id == cur) {
                if matches!(s.status.as_str(), "WAITING_AI" | "FAILED" | "CANCELLED") {
                    s.status = "PENDING".to_string();
                    s.error = None;
                    s.suspend_reason = None;
                    s.suspend_payload = json!({});
                }
            }
        }
        run.suspend_info = json!({});
        run.logs.push(log_line(
            run.current_step_id.as_deref(),
            "INFO",
            &format!(
                "Resuming via {}. Diagnosis={}",
                actor,
                diagnosis.chars().take(200).collect::<String>()
            ),
        ));
        let graph: GraphIR = if run.graph_snapshot.is_object()
            && run.graph_snapshot.get("nodes").is_some()
        {
            serde_json::from_value(run.graph_snapshot.clone())
                .map_err(|e| EngineError::internal(format!("Invalid graph snapshot: {}", e)))?
        } else {
            self.load_graph_for_workflow(&run.workflow_id)?
        };
        self.execute_graph_from_checkpoint(run, graph, None, Map::new(), HashMap::new())
            .await
    }

    pub async fn rerun_from_step(
        self: &Arc<Self>,
        run_id: &str,
        step_id: &str,
        param_patch: Option<Map<String, Value>>,
        note: &str,
        actor: &str,
    ) -> Result<RunRecord, EngineError> {
        let mut run = store::get_run(&self.data_dir, run_id)
            .map_err(EngineError::internal)?
            .ok_or_else(|| EngineError::not_found(format!("Run not found: {}", run_id)))?;
        if run.status == "RUNNING" {
            return Err(EngineError::conflict(format!(
                "Run {} is currently RUNNING",
                run_id
            )));
        }
        let graph: GraphIR = if run.graph_snapshot.is_object()
            && run.graph_snapshot.get("nodes").is_some()
        {
            serde_json::from_value(run.graph_snapshot.clone())
                .map_err(|e| EngineError::internal(format!("Invalid graph snapshot: {}", e)))?
        } else {
            self.load_graph_for_workflow(&run.workflow_id)?
        };
        if !graph.nodes.iter().any(|n| n.id == step_id) {
            return Err(EngineError::not_found(format!("Step not found: {}", step_id)));
        }
        if let Some(patch) = param_patch {
            if let Some(pmap) = run.params.as_object_mut() {
                for (k, v) in patch {
                    pmap.insert(k, v);
                }
            }
        }
        let (deps_map, _, _) = graph.compute_dag();
        let mut to_reset: HashSet<String> = HashSet::new();
        to_reset.insert(step_id.to_string());
        let mut changed = true;
        while changed {
            changed = false;
            for (nid, deps) in &deps_map {
                if !to_reset.contains(nid) && deps.iter().any(|d| to_reset.contains(d)) {
                    to_reset.insert(nid.clone());
                    changed = true;
                }
            }
        }
        for s in &mut run.steps {
            if to_reset.contains(&s.step_id) {
                s.status = "PENDING".to_string();
                s.started_at = None;
                s.finished_at = None;
                s.duration_ms = None;
                s.error = None;
                s.suspend_reason = None;
                s.suspend_payload = json!({});
                s.output = json!({});
            }
        }
        run.suspend_info = json!({});
        run.status = "RUNNING".to_string();
        run.finished_at = None;
        run.logs.push(log_line(
            Some(step_id),
            "INFO",
            &format!("Rerun from step '{}' by {}: {}", step_id, actor, note),
        ));
        self.execute_graph_from_checkpoint(run, graph, None, Map::new(), HashMap::new())
            .await
    }

    async fn execute_graph_from_checkpoint(
        self: &Arc<Self>,
        mut run: RunRecord,
        graph: GraphIR,
        human_approved_step_id: Option<String>,
        human_edited_data: Map<String, Value>,
        rework_feedback_by_node: HashMap<String, String>,
    ) -> Result<RunRecord, EngineError> {
        let t_run = Instant::now();
        let cancel_flag = self.register_cancel_flag(&run.run_id);
        let run_dir = self.runs_dir().join(&run.run_id);
        let _ = fs::create_dir_all(&run_dir);

        if run.started_at.is_none() {
            run.started_at = Some(utc_now_iso());
        }
        run.status = "RUNNING".to_string();
        self.persist_and_publish(&run);

        let node_map: HashMap<String, GraphNode> =
            graph.nodes.iter().map(|n| (n.id.clone(), n.clone())).collect();
        let (deps_map, stage_map, _) = graph.compute_dag();

        // Register Swarm global envelope if graph uses bot_unit / bot_swarm
        if graph.canvas_mode == "bot_swarm"
            || graph.nodes.iter().any(|n| n.kind == NodeKind::BotUnit)
        {
            let gp: BotControlEnvelope = serde_json::from_value(Value::Object(
                graph.default_control_envelope.clone(),
            ))
            .unwrap_or_default();
            self.swarm.ensure_run(&run.run_id, &graph.canvas_mode, Some(gp));
            for grp in &graph.groups {
                if !grp.group_policy.is_empty() {
                    let gpol: BotControlEnvelope =
                        serde_json::from_value(Value::Object(grp.group_policy.clone()))
                            .unwrap_or_default();
                    self.swarm.set_group_policy(&run.run_id, &grp.id, gpol);
                }
            }
        }

        // Branch activation tracking: maps node_id -> set of active outgoing edge handles
        let mut routed_handles: HashMap<String, HashSet<String>> = HashMap::new();
        // Pre-seed already succeeded condition/router nodes from previous run checkpoint
        for s in &run.steps {
            if s.status == "SUCCEEDED" {
                if let Some(handles) = s.output.get("active_handles").and_then(|v| v.as_array()) {
                    let set: HashSet<String> = handles
                        .iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect();
                    if !set.is_empty() {
                        routed_handles.insert(s.step_id.clone(), set);
                    }
                } else if let Some(br) = s.output.get("branch").and_then(|v| v.as_str()) {
                    let mut set = HashSet::new();
                    set.insert(br.to_string());
                    routed_handles.insert(s.step_id.clone(), set);
                }
            }
        }

        let max_waves = graph.nodes.len() + 4;
        for _wave in 0..max_waves {
            if cancel_flag.load(Ordering::Relaxed) {
                run.status = "CANCELLED".to_string();
                run.finished_at = Some(utc_now_iso());
                run.summary = "Run cancelled".to_string();
                self.persist_and_publish(&run);
                self.clear_cancel_flag(&run.run_id);
                return Ok(run);
            }

            // Determine ready PENDING nodes whose non-rework dependencies are all SUCCEEDED or SKIPPED
            let step_status_map: HashMap<String, String> = run
                .steps
                .iter()
                .map(|s| (s.step_id.clone(), s.status.clone()))
                .collect();

            let mut ready: Vec<String> = Vec::new();
            for s in &run.steps {
                if s.status != "PENDING" {
                    continue;
                }
                let deps = deps_map.get(&s.step_id).cloned().unwrap_or_default();
                let all_done = deps.iter().all(|d| {
                    matches!(
                        step_status_map.get(d).map(String::as_str),
                        Some("SUCCEEDED" | "SKIPPED")
                    )
                });
                if all_done {
                    ready.push(s.step_id.clone());
                }
            }
            if ready.is_empty() {
                break;
            }
            ready.sort_by_key(|id| (stage_map.get(id).copied().unwrap_or(0), id.clone()));

            // Evaluate branch pruning for ready nodes
            let mut to_execute: Vec<String> = Vec::new();
            for nid in ready {
                let incoming: Vec<_> = graph
                    .edges
                    .iter()
                    .filter(|e| e.target == nid && e.kind != EdgeKind::Rework)
                    .collect();
                if !incoming.is_empty() {
                    let any_active = incoming.iter().any(|e| {
                        let src_st = step_status_map
                            .get(&e.source)
                            .map(String::as_str)
                            .unwrap_or("");
                        if src_st == "SKIPPED" {
                            return false;
                        }
                        if let Some(h) = e
                            .source_handle
                            .as_deref()
                            .filter(|s| !s.is_empty() && *s != "out" && *s != "default")
                        {
                            if let Some(active) = routed_handles.get(&e.source) {
                                return active.contains(h);
                            }
                        }
                        true
                    });
                    if !any_active {
                        if let Some(st) = run.steps.iter_mut().find(|s| s.step_id == nid) {
                            st.status = "SKIPPED".to_string();
                            st.finished_at = Some(utc_now_iso());
                            st.output = json!({ "summary": "Skipped (inactive branch)" });
                        }
                        run.logs.push(log_line(Some(&nid), "INFO", "Skipped due to inactive branch"));
                        continue;
                    }
                }
                to_execute.push(nid);
            }

            if to_execute.is_empty() {
                self.persist_and_publish(&run);
                continue;
            }

            // Build current scope snapshot (`params` + `nodes.<id>.output`)
            let scope = self.build_scope(&run);

            // Mark wave nodes RUNNING
            for nid in &to_execute {
                if let Some(st) = run.steps.iter_mut().find(|s| s.step_id == *nid) {
                    st.status = "RUNNING".to_string();
                    st.attempt += 1;
                    st.started_at = Some(utc_now_iso());
                    st.error = None;
                }
            }
            run.current_step_id = to_execute.first().cloned();
            self.persist_and_publish(&run);

            // Execute wave in parallel (bounded by wave size)
            let mut futs = Vec::new();
            for nid in &to_execute {
                let Some(node) = node_map.get(nid).cloned() else {
                    continue;
                };
                let eng = Arc::clone(self);
                let run_id = run.run_id.clone();
                let wf_id = run.workflow_id.clone();
                let run_params = run.params.clone();
                let run_dir_c = run_dir.clone();
                let scope_c = scope.clone();
                let approved_here = human_approved_step_id.as_deref() == Some(nid.as_str());
                let edited_c = if approved_here {
                    human_edited_data.clone()
                } else {
                    Map::new()
                };
                let rework_fb = rework_feedback_by_node.get(nid).cloned();
                let graph_c = graph.clone();
                let ai_view_c = self.build_ai_view(&run);
                let cancel_c = Arc::clone(&cancel_flag);
                futs.push(async move {
                    let t0 = Instant::now();
                    let res = eng
                        .execute_node(
                            &run_id,
                            &wf_id,
                            &graph_c,
                            &node,
                            &run_params,
                            &scope_c,
                            &run_dir_c,
                            approved_here,
                            &edited_c,
                            rework_fb.as_deref(),
                            &ai_view_c,
                            &cancel_c,
                        )
                        .await;
                    (nid.clone(), t0.elapsed().as_millis() as i64, res)
                });
            }

            let results = futures_util::future::join_all(futs).await;

            let mut suspended_status: Option<(String, String, String, Value)> = None;
            let mut failed_step: Option<(String, String)> = None;

            for (nid, elapsed_ms, res) in results {
                // Apply any param patch emitted by self-heal
                if let Some(patch) = res.param_patch {
                    if let Some(pmap) = run.params.as_object_mut() {
                        for (k, v) in patch {
                            pmap.insert(k, v);
                        }
                    }
                }
                if !res.artifacts.is_empty() {
                    run.artifacts.extend(res.artifacts);
                }
                if let Some(handles) = res.active_handles {
                    routed_handles.insert(nid.clone(), handles.into_iter().collect());
                }
                if let Some(st) = run.steps.iter_mut().find(|s| s.step_id == nid) {
                    st.status = res.status.clone();
                    st.duration_ms = Some(elapsed_ms);
                    st.output = res.output.clone();
                    st.error = res.error.clone();
                    st.suspend_reason = res.suspend_reason.clone();
                    st.suspend_payload = res.suspend_payload.clone();
                    if !res.tool_calls.is_empty() {
                        st.tool_calls.extend(res.tool_calls);
                    }
                    if matches!(res.status.as_str(), "SUCCEEDED" | "SKIPPED" | "FAILED") {
                        st.finished_at = Some(utc_now_iso());
                    }
                }
                match res.status.as_str() {
                    "WAITING_HUMAN" => {
                        let msg = res
                            .output
                            .get("summary")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Waiting for human L2 gate approval")
                            .to_string();
                        run.logs.push(log_line(Some(&nid), "WARN", &msg));
                        suspended_status = Some((
                            "WAITING_HUMAN".to_string(),
                            nid.clone(),
                            msg,
                            res.suspend_payload,
                        ));
                    }
                    "WAITING_AI" => {
                        let msg = res
                            .output
                            .get("summary")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Waiting for AI triage/resolution")
                            .to_string();
                        run.logs.push(log_line(Some(&nid), "WARN", &msg));
                        if suspended_status.is_none() {
                            suspended_status = Some((
                                "WAITING_AI".to_string(),
                                nid.clone(),
                                msg,
                                res.suspend_payload,
                            ));
                        }
                    }
                    "FAILED" => {
                        let err = res.error.unwrap_or_else(|| "step failed".to_string());
                        run.logs.push(log_line(Some(&nid), "ERROR", &err));
                        if failed_step.is_none() {
                            failed_step = Some((nid.clone(), err));
                        }
                    }
                    _ => {
                        let summ = res
                            .output
                            .get("summary")
                            .and_then(|v| v.as_str())
                            .unwrap_or("completed");
                        run.logs.push(log_line(Some(&nid), "INFO", summ));
                    }
                }
            }

            if let Some((status, sid, msg, payload)) = suspended_status {
                run.status = status.clone();
                run.current_step_id = Some(sid.clone());
                run.summary = msg;
                run.suspend_info = payload;
                run.duration_ms = Some(t_run.elapsed().as_millis() as i64);
                self.persist_and_publish(&run);
                // Notify run tracker (non-blocking best-effort)
                let view = self.build_ai_view(&run);
                self.supervisor
                    .notify_run_milestone(&run.run_id, &run.workflow_id, &status, Some(&sid), view)
                    .await;
                self.clear_cancel_flag(&run.run_id);
                return Ok(run);
            }
            if let Some((sid, err)) = failed_step {
                run.status = "FAILED".to_string();
                run.current_step_id = Some(sid.clone());
                run.finished_at = Some(utc_now_iso());
                run.duration_ms = Some(t_run.elapsed().as_millis() as i64);
                run.summary = format!("Failed at step '{}': {}", sid, err);
                self.persist_and_publish(&run);
                let view = self.build_ai_view(&run);
                self.supervisor
                    .notify_run_milestone(&run.run_id, &run.workflow_id, "FAILED", Some(&sid), view)
                    .await;
                self.clear_cancel_flag(&run.run_id);
                return Ok(run);
            }

            self.persist_and_publish(&run);
        }

        // All reachable nodes completed
        run.status = "SUCCEEDED".to_string();
        run.current_step_id = None;
        run.finished_at = Some(utc_now_iso());
        run.duration_ms = Some(t_run.elapsed().as_millis() as i64);
        let done_count = run
            .steps
            .iter()
            .filter(|s| s.status == "SUCCEEDED" || s.status == "SKIPPED")
            .count();
        run.summary = format!(
            "Workflow '{}' completed ({}/{} steps).",
            run.workflow_id,
            done_count,
            run.steps.len()
        );
        self.persist_and_publish(&run);
        let view = self.build_ai_view(&run);
        self.supervisor
            .notify_run_milestone(&run.run_id, &run.workflow_id, "SUCCEEDED", None, view)
            .await;
        self.clear_cancel_flag(&run.run_id);
        Ok(run)
    }

    fn build_scope(&self, run: &RunRecord) -> Value {
        let mut nodes_obj = Map::new();
        for s in &run.steps {
            // Expose both `output` and `outputs` (merging nested `outputs` keys) for GraphIR v2 compatibility.
            let mut merged_outputs = s.output.as_object().cloned().unwrap_or_default();
            if let Some(inner) = s.output.get("outputs").and_then(|v| v.as_object()) {
                for (k, v) in inner {
                    merged_outputs.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
            let out_val = Value::Object(merged_outputs);
            nodes_obj.insert(
                s.step_id.clone(),
                json!({
                    "status": s.status,
                    "output": s.output,
                    "outputs": out_val,
                    "error": s.error,
                }),
            );
        }
        json!({
            "run_id": run.run_id,
            "workflow_id": run.workflow_id,
            "params": run.params,
            "input": run.params,
            "nodes": nodes_obj,
            "artifacts": run.artifacts,
        })
    }

    fn scope_with_node_inputs(&self, node: &GraphNode, base_scope: &Value) -> Value {
        let mut sc = base_scope.clone();
        let resolved_inputs = resolve_value(&Value::Object(node.inputs.clone()), base_scope);
        if let Some(obj) = sc.as_object_mut() {
            obj.insert("inputs".to_string(), resolved_inputs);
        }
        sc
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_node(
        &self,
        run_id: &str,
        workflow_id: &str,
        graph: &GraphIR,
        node: &GraphNode,
        run_params: &Value,
        base_scope: &Value,
        run_dir: &Path,
        human_approved: bool,
        human_edited_data: &Map<String, Value>,
        rework_feedback: Option<&str>,
        ai_view: &Value,
        cancel_flag: &Arc<AtomicBool>,
    ) -> NodeExecOutput {
        let scope_owned = self.scope_with_node_inputs(node, base_scope);
        let scope = &scope_owned;
        // Check optional node-level `skip_when`
        if let Some(skip_expr) = node.config.get("skip_when").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            if let Ok(true) = evaluate_condition(skip_expr, scope) {
                return NodeExecOutput::skipped(&format!("Skipped by condition: {}", skip_expr));
            }
        }

        // Optional resource lock guard
        let lock_res_opt = node
            .config
            .get("resource_lock")
            .or_else(|| node.config.get("lock_resource"))
            .and_then(|v| {
                let resolved = resolve_value(v, scope);
                resolved.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from)
            });
        let held_lock = if let Some(ref res_name) = lock_res_opt {
            let ttl = node
                .config
                .get("lock_ttl_seconds")
                .and_then(|v| v.as_i64())
                .unwrap_or(300);
            match store::acquire_lock(&self.data_dir, res_name, run_id, &node.id, ttl) {
                Ok((true, _)) => Some(res_name.clone()),
                Ok((false, holder)) => {
                    return NodeExecOutput::waiting_ai(
                        "resource_lock_busy",
                        json!({
                            "resource": holder.resource,
                            "holder_run_id": holder.owner_run_id,
                            "holder_step_id": holder.step_id,
                            "expires_at": holder.expires_at,
                        }),
                        &format!(
                            "Resource '{}' is locked by run '{}' (step '{}').",
                            holder.resource, holder.owner_run_id, holder.step_id
                        ),
                    );
                }
                Err(e) => return NodeExecOutput::failed(format!("lock error: {}", e)),
            }
        } else {
            None
        };

        let ws = EffectiveWorkspace::resolve(
            &self.data_dir,
            &graph.workspace_policy,
            scope,
            run_dir,
            &self.extra_readonly_roots,
        );

        let out = match node.kind {
            NodeKind::Input => NodeExecOutput::ok(json!({
                "summary": format!("Validated inputs for {}", workflow_id),
                "params": run_params,
            })),
            NodeKind::Script => {
                self.exec_script_with_self_heal(run_id, node, scope, run_dir, &ws, ai_view, cancel_flag)
                    .await
            }
            NodeKind::McpTool => self.exec_mcp_tool(run_id, node, scope).await,
            NodeKind::Condition => self.exec_condition(node, scope),
            NodeKind::Gate => {
                self.exec_gate(run_id, workflow_id, graph, node, scope, human_approved, human_edited_data, ai_view)
                    .await
            }
            NodeKind::AgentSkill => {
                self.exec_agent_skill(run_id, workflow_id, node, scope, run_dir, &ws, rework_feedback)
                    .await
            }
            NodeKind::AgentRouter => {
                self.exec_agent_router(run_id, workflow_id, node, scope, run_dir, &ws)
                    .await
            }
            NodeKind::Foreach => {
                self.exec_foreach(run_id, workflow_id, node, scope, run_dir, &ws, cancel_flag)
                    .await
            }
            NodeKind::BotUnit => {
                self.exec_bot_unit(run_id, workflow_id, graph, node, scope, run_dir, &ws)
                    .await
            }
        };

        if let Some(res_name) = held_lock {
            let _ = store::release_lock(&self.data_dir, &res_name, Some(run_id));
        }
        out
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_script_with_self_heal(
        &self,
        run_id: &str,
        node: &GraphNode,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
        ai_view: &Value,
        cancel_flag: &Arc<AtomicBool>,
    ) -> NodeExecOutput {
        let mut cur_scope = scope.clone();
        let heal_cfg = node.config.get("self_heal");
        let heal_enabled = heal_cfg
            .and_then(|c| c.get("enabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let max_rounds = heal_cfg
            .and_then(|c| c.get("max_rounds"))
            .and_then(|v| v.as_i64())
            .unwrap_or(2)
            .clamp(1, 5) as usize;
        let heal_provider_owned = heal_cfg
            .and_then(|c| c.as_object())
            .and_then(|m| self.resolve_node_ai_routing(m, scope).0);
        let heal_provider = heal_provider_owned.as_deref();

        let mut accumulated_patch = Map::new();
        for round in 0..=if heal_enabled { max_rounds } else { 0 } {
            if cancel_flag.load(Ordering::Relaxed) {
                return NodeExecOutput::failed("Cancelled");
            }
            let mut res = self.exec_script_once(run_id, node, &cur_scope, run_dir, ws).await;
            if res.status != "FAILED" || !heal_enabled || round >= max_rounds {
                if !accumulated_patch.is_empty() {
                    res.param_patch = Some(accumulated_patch);
                }
                return res;
            }
            let err_msg = res.error.clone().unwrap_or_default();
            match self
                .supervisor
                .run_self_heal_task(
                    run_id,
                    &node.id,
                    &err_msg,
                    ai_view,
                    heal_provider,
                )
                .await
            {
                Ok(heal) => {
                    let action = heal.get("action").and_then(|v| v.as_str()).unwrap_or("escalate");
                    if action == "patch_inputs" {
                        if let Some(patch) = heal.get("param_patch").and_then(|v| v.as_object()) {
                            for (k, v) in patch {
                                accumulated_patch.insert(k.clone(), v.clone());
                                if let Some(pmap) = cur_scope.get_mut("params").and_then(|p| p.as_object_mut()) {
                                    pmap.insert(k.clone(), v.clone());
                                }
                            }
                            continue;
                        }
                    }
                    let diag = heal
                        .get("diagnosis")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Self-heal escalated to human/AI review");
                    return NodeExecOutput::waiting_ai(
                        "self_heal_escalated",
                        json!({ "error": err_msg, "heal": heal }),
                        diag,
                    );
                }
                Err(_) => return res,
            }
        }
        NodeExecOutput::failed("self-heal loop exhausted")
    }

    async fn exec_script_once(
        &self,
        run_id: &str,
        node: &GraphNode,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
    ) -> NodeExecOutput {
        // Optional `handover_when` condition -> pause as WAITING_AI
        if let Some(hw_expr) = node.config.get("handover_when").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            if let Ok(true) = evaluate_condition(hw_expr, scope) {
                let reason = node
                    .config
                    .get("handover_reason")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_else(|| "handover_triggered".to_string());
                let msg = node
                    .config
                    .get("handover_message")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_else(|| "Condition matched handover_when; awaiting AI intervention".to_string());
                let suggested = node
                    .config
                    .get("suggested_param_keys")
                    .cloned()
                    .unwrap_or_else(|| json!([]));
                return NodeExecOutput::waiting_ai(
                    &reason,
                    json!({ "expression": hw_expr, "suggested_param_keys": suggested }),
                    &msg,
                );
            }
        }

        // Optional `fail_when` condition (deterministic error trigger, e.g. for self-heal demos)
        if let Some(fw_expr) = node.config.get("fail_when").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            if let Ok(true) = evaluate_condition(fw_expr, scope) {
                let msg = node
                    .config
                    .get("fail_message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Deterministic fail_when condition triggered");
                return NodeExecOutput::failed(msg);
            }
        }

        if let Some(op) = node.config.get("builtin_op").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            return self.exec_builtin_op(run_id, node, op, scope, run_dir, ws);
        }

        if let Some(cmd_raw) = node.config.get("command").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            let resolved_cmd = resolve_value(&json!(cmd_raw), scope)
                .as_str()
                .unwrap_or(cmd_raw)
                .to_string();
            let timeout_sec = node
                .config
                .get("timeout_sec")
                .and_then(|v| v.as_u64())
                .unwrap_or(120)
                .clamp(5, 900);
            return self
                .exec_shell_command(run_id, node, &resolved_cmd, scope, run_dir, ws, timeout_sec)
                .await;
        }

        if node.config.get("inline_python").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false) {
            return NodeExecOutput::failed(
                "inline_python is deprecated in pure-Rust runtime; migrate this node to builtin_op or command.",
            );
        }

        if let Some(py_script) = node.config.get("python_script").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            return NodeExecOutput::failed(format!(
                "External python_script '{}' is disabled in pure-Rust runtime; migrate to builtin_op or command.",
                py_script
            ));
        }

        NodeExecOutput::failed(format!("Script node '{}' has no executable action", node.id))
    }

    fn exec_builtin_op(
        &self,
        run_id: &str,
        node: &GraphNode,
        op: &str,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
    ) -> NodeExecOutput {
        let cfg = &node.config;
        match op {
            "csv_aggregate" => {
                let src_val = cfg
                    .get("source_path")
                    .map(|v| resolve_value(v, scope))
                    .unwrap_or(Value::Null);
                let src_str = src_val.as_str().unwrap_or("").trim().to_string();
                let mut rows: Vec<HashMap<String, String>> = Vec::new();
                let mut used_source = "sample".to_string();

                if !src_str.is_empty() {
                    if let Ok(resolved) = ws.resolve_read(&src_str, false) {
                        if resolved.is_file() {
                            if let Ok(content) = fs::read_to_string(&resolved) {
                                let mut lines = content.lines().filter(|l| !l.trim().is_empty());
                                if let Some(header_line) = lines.next() {
                                    let headers = parse_csv_line(header_line);
                                    for line in lines {
                                        let vals = parse_csv_line(line);
                                        let mut row = HashMap::new();
                                        for (i, h) in headers.iter().enumerate() {
                                            row.insert(
                                                h.clone(),
                                                vals.get(i).cloned().unwrap_or_default(),
                                            );
                                        }
                                        rows.push(row);
                                    }
                                    used_source = src_str.clone();
                                }
                            }
                        }
                    }
                }
                if rows.is_empty() {
                    if let Some(sample_arr) = cfg.get("sample_rows").and_then(|v| v.as_array()) {
                        for item in sample_arr {
                            if let Some(obj) = item.as_object() {
                                let mut row = HashMap::new();
                                for (k, v) in obj {
                                    row.insert(
                                        k.clone(),
                                        v.as_str()
                                            .map(String::from)
                                            .unwrap_or_else(|| v.to_string()),
                                    );
                                }
                                rows.push(row);
                            }
                        }
                    } else if !src_str.is_empty()
                        && cfg
                            .get("missing_file_wait_ai")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                    {
                        return NodeExecOutput::waiting_ai(
                            "missing_input_file",
                            json!({
                                "source_path": src_str,
                                "suggested_param_keys": cfg.get("suggested_param_keys").cloned().unwrap_or_else(|| json!([])),
                            }),
                            &format!("Input CSV file not found: {}", src_str),
                        );
                    }
                }

                let status_col = cfg.get("status_column").and_then(|v| v.as_str()).unwrap_or("status");
                let pass_val = cfg
                    .get("pass_value")
                    .and_then(|v| v.as_str())
                    .unwrap_or("PASS")
                    .to_ascii_uppercase();
                let group_col = cfg.get("group_column").and_then(|v| v.as_str()).unwrap_or("bin");
                let detail_col = cfg.get("detail_column").and_then(|v| v.as_str()).unwrap_or("message");
                let extra_groups: Vec<String> = cfg
                    .get("extra_group_columns")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();

                let total = rows.len();
                let mut passed = 0usize;
                let mut failed = 0usize;
                let mut bins: HashMap<String, usize> = HashMap::new();
                let mut extra_counts: HashMap<String, HashMap<String, usize>> = extra_groups
                    .iter()
                    .map(|c| (c.clone(), HashMap::new()))
                    .collect();
                let mut failed_items: Vec<Value> = Vec::new();
                let mut sample_details: Vec<String> = Vec::new();

                for r in &rows {
                    let st = r
                        .get(status_col)
                        .map(|s| s.trim().to_ascii_uppercase())
                        .unwrap_or_default();
                    if st == pass_val || st == "OK" || st == "TRUE" || st == "1" {
                        passed += 1;
                    } else {
                        failed += 1;
                        let grp = r.get(group_col).cloned().unwrap_or_else(|| "UNKNOWN".to_string());
                        *bins.entry(grp.clone()).or_insert(0) += 1;
                        for ec in &extra_groups {
                            let val = r
                                .get(ec)
                                .map(|s| if ec == status_col { s.trim().to_ascii_uppercase() } else { s.trim().to_string() })
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "UNKNOWN".to_string());
                            if let Some(m) = extra_counts.get_mut(ec) {
                                *m.entry(val).or_insert(0) += 1;
                            }
                        }
                        let msg = r.get(detail_col).cloned().unwrap_or_default();
                        if sample_details.len() < 3 && !msg.is_empty() {
                            sample_details.push(msg.clone());
                        }
                        failed_items.push(json!({ "group": grp, "status": st, "detail": msg, "row": r }));
                    }
                }
                let pass_rate = if total > 0 {
                    ((passed as f64) * 10000.0 / (total as f64)).round() / 100.0
                } else {
                    100.0
                };
                let fail_rate = if total > 0 {
                    ((failed as f64) * 10000.0 / (total as f64)).round() / 100.0
                } else {
                    0.0
                };
                let mut top_bins: Vec<(String, usize)> = bins.into_iter().collect();
                top_bins.sort_by(|a, b| b.1.cmp(&a.1));
                let (top_site, top_site_fails) = top_bins
                    .first()
                    .cloned()
                    .unwrap_or_else(|| ("NONE".to_string(), 0));
                let top_site_share_pct = if failed > 0 {
                    ((top_site_fails as f64) * 10000.0 / (failed as f64)).round() / 100.0
                } else {
                    0.0
                };
                let top_bins_json: Vec<Value> = top_bins
                    .iter()
                    .take(10)
                    .map(|(k, c)| json!({ "group": k, "count": c }))
                    .collect();

                let mut metrics_map = Map::new();
                metrics_map.insert("total_count".to_string(), json!(total));
                metrics_map.insert("passed_count".to_string(), json!(passed));
                metrics_map.insert("failed_count".to_string(), json!(failed));
                metrics_map.insert("pass_rate_pct".to_string(), json!(pass_rate));
                metrics_map.insert("fail_rate_pct".to_string(), json!(fail_rate));
                metrics_map.insert("top_site".to_string(), json!(top_site));
                metrics_map.insert("top_site_fail_share_pct".to_string(), json!(top_site_share_pct));
                for (col, counts) in extra_counts {
                    let counts_json: Map<String, Value> =
                        counts.into_iter().map(|(k, v)| (k, json!(v))).collect();
                    metrics_map.insert(format!("{}_counts", col), Value::Object(counts_json));
                }
                let metrics = Value::Object(metrics_map);

                let mut artifacts = Vec::new();
                if let Some(out_name) = cfg.get("output_file").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    let fname = Path::new(out_name)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("aggregate.json");
                    let dest = run_dir.join(fname);
                    let content = json!({
                        "source": used_source,
                        "metrics": metrics,
                        "top_groups": top_bins_json,
                        "failed_items": failed_items,
                    });
                    if fs::write(&dest, serde_json::to_string_pretty(&content).unwrap_or_default()).is_ok() {
                        artifacts.push(ArtifactRecord {
                            artifact_id: new_artifact_id(),
                            run_id: run_id.to_string(),
                            step_id: node.id.clone(),
                            name: fname.to_string(),
                            kind: "json".to_string(),
                            path: format!("{}/{}", run_id, fname),
                            cloud_safe: cfg.get("cloud_safe").and_then(|v| v.as_bool()).unwrap_or(true),
                            summary: format!("{} rows aggregated ({} failed)", total, failed),
                            parent_ids: Vec::new(),
                            created_at: utc_now_iso(),
                        });
                    }
                }
                let mut res = NodeExecOutput::ok(json!({
                    "summary": format!("Aggregated {} records ({} passed, {} failed, {:.2}% pass; top {}={})", total, passed, failed, pass_rate, group_col, top_site),
                    "source": used_source,
                    "metrics": metrics,
                    "top_groups": top_bins_json,
                    "sample_details": sample_details,
                    "failed_items": failed_items,
                }));
                res.artifacts = artifacts;
                res
            }
            "json_rules_match" => {
                let rules_file = cfg
                    .get("rules_file")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                let mut rules_list: Vec<Value> = Vec::new();
                if !rules_file.trim().is_empty() {
                    if let Ok(resolved) = ws.resolve_read(&rules_file, false) {
                        if let Ok(txt) = fs::read_to_string(&resolved) {
                            if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                                if let Some(arr) = v.get("rules").and_then(|x| x.as_array()) {
                                    rules_list = arr.clone();
                                } else if let Some(arr) = v.as_array() {
                                    rules_list = arr.clone();
                                }
                            }
                        }
                    }
                }
                if let Some(inline) = cfg.get("rules").and_then(|v| v.as_array()) {
                    rules_list.extend(inline.iter().cloned());
                }

                let items_val = cfg
                    .get("items")
                    .map(|v| resolve_value(v, scope))
                    .unwrap_or_else(|| json!([]));
                let items = items_val.as_array().cloned().unwrap_or_default();
                let mut matched_rules: Vec<Value> = Vec::new();
                let mut unmatched_items: Vec<Value> = Vec::new();
                let mut highlights: Vec<String> = Vec::new();

                // Mode A: generic structured predicate matching (`config.context` + `rule.match` object)
                if let Some(ctx_raw) = cfg.get("context") {
                    let ctx_val = resolve_value(ctx_raw, scope);
                    let ctx_map = ctx_val.as_object().cloned().unwrap_or_default();
                    let map_aliases = cfg.get("map_key_aliases").and_then(|v| v.as_object());
                    let contains_aliases = cfg.get("contains_aliases").and_then(|v| v.as_object());
                    for rule in &rules_list {
                        if rule.get("active").and_then(|v| v.as_bool()) == Some(false) {
                            continue;
                        }
                        let Some(cond_obj) = rule.get("match").and_then(|v| v.as_object()) else {
                            continue;
                        };
                        let mut ok = true;
                        for (ck, cv) in cond_obj {
                            if let Some(target_key) = ck.strip_prefix("min_") {
                                let actual = ctx_map
                                    .get(target_key)
                                    .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                                    .unwrap_or(0.0);
                                let want = cv.as_f64().unwrap_or(0.0);
                                if actual < want {
                                    ok = false;
                                }
                            } else if let Some(target_key) = ck.strip_prefix("max_") {
                                let actual = ctx_map
                                    .get(target_key)
                                    .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                                    .unwrap_or(0.0);
                                let want = cv.as_f64().unwrap_or(f64::MAX);
                                if actual > want {
                                    ok = false;
                                }
                            } else if let Some(map_field) = map_aliases
                                .and_then(|m| m.get(ck))
                                .and_then(|v| v.as_str())
                            {
                                let needle = cv.as_str().unwrap_or("").to_ascii_uppercase();
                                let cnt = ctx_map
                                    .get(map_field)
                                    .and_then(|v| v.as_object())
                                    .and_then(|m| {
                                        m.iter()
                                            .find(|(k, _)| k.to_ascii_uppercase() == needle)
                                            .and_then(|(_, v)| v.as_f64())
                                    })
                                    .unwrap_or(0.0);
                                if cnt <= 0.0 {
                                    ok = false;
                                }
                            } else if ck.ends_with("_contains") {
                                let target_key = contains_aliases
                                    .and_then(|m| m.get(ck))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_else(|| ck.trim_end_matches("_contains"));
                                let needle = cv.as_str().unwrap_or("").to_ascii_uppercase();
                                let matched_sub = match ctx_map.get(target_key) {
                                    Some(Value::Object(m)) => {
                                        m.keys().any(|k| k.to_ascii_uppercase().contains(&needle))
                                    }
                                    Some(Value::Array(a)) => a.iter().any(|item| {
                                        item.as_str()
                                            .unwrap_or("")
                                            .to_ascii_uppercase()
                                            .contains(&needle)
                                    }),
                                    Some(Value::String(s)) => {
                                        s.to_ascii_uppercase().contains(&needle)
                                    }
                                    _ => false,
                                };
                                if !matched_sub {
                                    ok = false;
                                }
                            } else {
                                let actual = ctx_map
                                    .get(ck)
                                    .map(|v| v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))
                                    .unwrap_or_default()
                                    .to_ascii_uppercase();
                                let want = cv
                                    .as_str()
                                    .map(String::from)
                                    .unwrap_or_else(|| cv.to_string())
                                    .to_ascii_uppercase();
                                if actual != want {
                                    ok = false;
                                }
                            }
                            if !ok {
                                break;
                            }
                        }
                        if ok {
                            let rid = rule.get("id").and_then(|v| v.as_str()).unwrap_or("RULE");
                            let title = rule
                                .get("name")
                                .or_else(|| rule.get("title"))
                                .and_then(|v| v.as_str())
                                .unwrap_or(rid);
                            let action = rule
                                .get("recommended_action")
                                .or_else(|| rule.get("action"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            matched_rules.push(json!({
                                "rule_id": rid,
                                "name": title,
                                "severity": rule.get("severity").cloned().unwrap_or_else(|| json!("INFO")),
                                "diagnosis": rule.get("diagnosis").cloned().unwrap_or_else(|| json!("")),
                                "recommended_action": action,
                            }));
                            highlights.push(format!("{}: {}", rid, title));
                        }
                    }
                    let summary = format!(
                        "自动命中 {} 条规则：{}",
                        matched_rules.len(),
                        matched_rules
                            .iter()
                            .filter_map(|r| r.get("rule_id").and_then(|v| v.as_str()))
                            .collect::<Vec<_>>()
                            .join(", ")
                    );
                    return NodeExecOutput::ok(json!({
                        "summary": summary,
                        "highlights": highlights,
                        "metrics": {
                            "rules_loaded": rules_list.len(),
                            "matched_count": matched_rules.len(),
                            "matched_rule_ids": matched_rules.iter().filter_map(|r| r.get("rule_id").cloned()).collect::<Vec<_>>(),
                        },
                        "matched_rules": matched_rules,
                        "unmatched_items": [],
                    }));
                }

                // Mode B: pattern/regex matching over `config.items`
                for item in &items {
                    let hay = if let Some(s) = item.as_str() {
                        s.to_string()
                    } else {
                        serde_json::to_string(item).unwrap_or_default()
                    };
                    let hay_low = hay.to_ascii_lowercase();
                    let mut matched_any = false;
                    for rule in &rules_list {
                        if rule.get("active").and_then(|v| v.as_bool()) == Some(false) {
                            continue;
                        }
                        let pat = rule
                            .get("pattern")
                            .or_else(|| rule.get("regex"))
                            .or_else(|| rule.get("contains"))
                            .or_else(|| rule.get("match"))
                            .or_else(|| rule.get("keyword"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let hit = if pat.is_empty() {
                            false
                        } else if let Ok(re) = Regex::new(&format!("(?i){}", pat)) {
                            re.is_match(&hay)
                        } else {
                            hay_low.contains(&pat.to_ascii_lowercase())
                        };
                        if hit {
                            matched_any = true;
                            let rid = rule.get("id").and_then(|v| v.as_str()).unwrap_or("RULE");
                            let title = rule
                                .get("title")
                                .or_else(|| rule.get("name"))
                                .or_else(|| rule.get("category"))
                                .and_then(|v| v.as_str())
                                .unwrap_or(rid);
                            let action = rule
                                .get("action")
                                .or_else(|| rule.get("recommendation"))
                                .or_else(|| rule.get("diagnosis"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            matched_rules.push(json!({
                                "rule_id": rid,
                                "title": title,
                                "action": action,
                                "item": item,
                            }));
                            let hl = format!("{}: {}", rid, title);
                            if !highlights.contains(&hl) {
                                highlights.push(hl);
                            }
                            break;
                        }
                    }
                    if !matched_any {
                        unmatched_items.push(item.clone());
                    }
                }

                let suspend_unmatched = cfg
                    .get("wait_ai_on_unmatched")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if suspend_unmatched && !unmatched_items.is_empty() {
                    return NodeExecOutput::waiting_ai(
                        "unmatched_rules",
                        json!({
                            "matched_count": matched_rules.len(),
                            "unmatched_count": unmatched_items.len(),
                            "unmatched_items": unmatched_items,
                            "rules_file": rules_file,
                        }),
                        &format!(
                            "{} item(s) did not match known rules; awaiting AI triage.",
                            unmatched_items.len()
                        ),
                    );
                }

                let summary = format!(
                    "Matched {} / {} items across {} rules ({} unmatched)",
                    matched_rules.len(),
                    items.len(),
                    rules_list.len(),
                    unmatched_items.len()
                );
                NodeExecOutput::ok(json!({
                    "summary": summary,
                    "highlights": highlights,
                    "metrics": {
                        "rules_loaded": rules_list.len(),
                        "items_checked": items.len(),
                        "matched_count": matched_rules.len(),
                        "unmatched_count": unmatched_items.len(),
                    },
                    "matched_rules": matched_rules,
                    "unmatched_items": unmatched_items,
                }))
            }
            "template_file" => {
                let raw_tpl = if let Some(tf) = cfg.get("template_file").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    match ws.resolve_read(tf, false) {
                        Ok(p) => fs::read_to_string(&p).unwrap_or_default(),
                        Err(e) => return NodeExecOutput::failed(e),
                    }
                } else {
                    cfg.get("template")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Workflow report generated.")
                        .to_string()
                };
                let rendered = resolve_value(&json!(raw_tpl), scope)
                    .as_str()
                    .unwrap_or(&raw_tpl)
                    .to_string();
                let out_name_raw = cfg
                    .get("output_file")
                    .and_then(|v| v.as_str())
                    .unwrap_or("report.md");
                let out_name = resolve_value(&json!(out_name_raw), scope)
                    .as_str()
                    .unwrap_or(out_name_raw)
                    .to_string();
                let fname = Path::new(&out_name)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("report.md");
                let dest = run_dir.join(fname);
                if let Err(e) = fs::write(&dest, &rendered) {
                    return NodeExecOutput::failed(format!("write template artifact failed: {}", e));
                }
                let kind = if fname.ends_with(".json") {
                    "json"
                } else if fname.ends_with(".md") {
                    "markdown"
                } else if fname.ends_with(".svd") || fname.ends_with(".xml") {
                    "xml"
                } else {
                    "file"
                };
                let art = ArtifactRecord {
                    artifact_id: new_artifact_id(),
                    run_id: run_id.to_string(),
                    step_id: node.id.clone(),
                    name: fname.to_string(),
                    kind: kind.to_string(),
                    path: format!("{}/{}", run_id, fname),
                    cloud_safe: cfg.get("cloud_safe").and_then(|v| v.as_bool()).unwrap_or(true),
                    summary: cfg
                        .get("summary")
                        .map(|v| resolve_value(v, scope))
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_else(|| format!("Generated {}", fname)),
                    parent_ids: Vec::new(),
                    created_at: utc_now_iso(),
                };
                let mut out_val = json!({
                    "summary": art.summary,
                    "artifact_path": art.path,
                    "highlights": cfg.get("highlights").map(|v| resolve_value(v, scope)).unwrap_or_else(|| json!([])),
                    "metrics": cfg.get("metrics").map(|v| resolve_value(v, scope)).unwrap_or_else(|| json!({ "bytes": rendered.len() })),
                });
                if let Some(obj) = out_val.as_object_mut() {
                    if let Some(ok_key) = cfg.get("output_key").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        obj.insert(ok_key.to_string(), json!(art.path));
                    }
                    if let Some(extra) = cfg.get("extra_outputs").and_then(|v| v.as_object()) {
                        for (k, v) in extra {
                            obj.insert(k.clone(), resolve_value(v, scope));
                        }
                    }
                    if let Some(conds) = cfg.get("conditional_outputs").and_then(|v| v.as_array()) {
                        for item in conds {
                            let when = item.get("when").and_then(|v| v.as_str()).unwrap_or("");
                            if !when.is_empty() && evaluate_condition(when, scope).unwrap_or(false) {
                                if let Some(set_map) = item.get("set").and_then(|v| v.as_object()) {
                                    for (k, v) in set_map {
                                        obj.insert(k.clone(), resolve_value(v, scope));
                                    }
                                }
                            }
                        }
                    }
                }
                let mut res = NodeExecOutput::ok(out_val);
                if let Some(tid) = cfg.get("tool_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    res.tool_calls.push(ToolCallRecord {
                        call_id: format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                        run_id: run_id.to_string(),
                        step_id: node.id.clone(),
                        tool_id: tid.to_string(),
                        action: cfg.get("action").and_then(|v| v.as_str()).unwrap_or("template_file").to_string(),
                        risk: node.risk.as_str().to_string(),
                        mode: "builtin".to_string(),
                        status: "SUCCEEDED".to_string(),
                        args_summary: json!({ "output_file": fname }),
                        result_summary: json!({ "bytes": rendered.len(), "artifact_path": art.path }),
                        duration_ms: Some(1),
                        created_at: utc_now_iso(),
                    });
                }
                res.artifacts.push(art);
                res
            }
            "copy_artifact" => {
                let src_raw = cfg
                    .get("source_path")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                let dest_name_raw = cfg
                    .get("dest_name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("copied_artifact.dat");
                let dest_name = resolve_value(&json!(dest_name_raw), scope)
                    .as_str()
                    .unwrap_or(dest_name_raw)
                    .to_string();
                let fname = Path::new(&dest_name)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("copied_artifact.dat");
                let dest = run_dir.join(fname);
                let copied = if !src_raw.is_empty() {
                    if let Ok(src_p) = ws.resolve_read(&src_raw, true) {
                        if src_p.is_file() {
                            fs::copy(&src_p, &dest).is_ok()
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };
                if !copied {
                    let fallback = cfg
                        .get("fallback_content")
                        .map(|v| resolve_value(v, scope))
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_else(|| format!("Artifact placeholder for {}", node.id));
                    let _ = fs::write(&dest, fallback);
                }
                let art = ArtifactRecord {
                    artifact_id: new_artifact_id(),
                    run_id: run_id.to_string(),
                    step_id: node.id.clone(),
                    name: fname.to_string(),
                    kind: "file".to_string(),
                    path: format!("{}/{}", run_id, fname),
                    cloud_safe: cfg.get("cloud_safe").and_then(|v| v.as_bool()).unwrap_or(false),
                    summary: if copied {
                        format!("Copied {} -> {}", src_raw, fname)
                    } else {
                        format!("Created artifact {}", fname)
                    },
                    parent_ids: Vec::new(),
                    created_at: utc_now_iso(),
                };
                let mut res = NodeExecOutput::ok(json!({
                    "summary": art.summary,
                    "copied": copied,
                    "artifact_path": art.path,
                }));
                res.artifacts.push(art);
                res
            }
            "static_check" => {
                let target_dir_raw = cfg
                    .get("target_dir")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                let checks = cfg.get("checks").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let mut files_scanned = 0usize;
                let mut findings: Vec<Value> = Vec::new();
                let mut highlights: Vec<String> = Vec::new();

                if !target_dir_raw.is_empty() {
                    if let Ok(resolved) = ws.resolve_read(&target_dir_raw, false) {
                        let exts: Vec<String> = cfg
                            .get("extensions")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_ascii_lowercase())).collect())
                            .unwrap_or_default();
                        let mut stack = vec![resolved];
                        while let Some(cur) = stack.pop() {
                            if files_scanned >= 200 {
                                break;
                            }
                            if cur.is_dir() {
                                if let Ok(rd) = fs::read_dir(&cur) {
                                    for entry in rd.flatten() {
                                        let p = entry.path();
                                        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                                        if name.starts_with('.') || name == "target" || name == "node_modules" {
                                            continue;
                                        }
                                        stack.push(p);
                                    }
                                }
                            } else if cur.is_file() {
                                let name_low = cur.file_name().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
                                if !exts.is_empty() && !exts.iter().any(|e| name_low.ends_with(e)) {
                                    continue;
                                }
                                files_scanned += 1;
                                if let Ok(text) = fs::read_to_string(&cur) {
                                    for chk in &checks {
                                        let pat = chk.get("pattern").and_then(|v| v.as_str()).unwrap_or("");
                                        if pat.is_empty() {
                                            continue;
                                        }
                                        if let Ok(re) = Regex::new(pat) {
                                            let hits = re.find_iter(&text).count();
                                            if hits > 0 {
                                                let rule_id = chk.get("id").and_then(|v| v.as_str()).unwrap_or("CHK");
                                                let label = chk.get("label").and_then(|v| v.as_str()).unwrap_or(rule_id);
                                                let sev = chk.get("severity").and_then(|v| v.as_str()).unwrap_or("warn");
                                                findings.push(json!({
                                                    "rule_id": rule_id,
                                                    "label": label,
                                                    "severity": sev,
                                                    "file": cur.file_name().and_then(|s| s.to_str()).unwrap_or(""),
                                                    "hits": hits,
                                                }));
                                                let hl = format!("[{}] {}: {} hits", sev.to_ascii_uppercase(), label, hits);
                                                if highlights.len() < 12 && !highlights.contains(&hl) {
                                                    highlights.push(hl);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                let mut res = NodeExecOutput::ok(json!({
                    "summary": format!("Scanned {} file(s), {} finding(s)", files_scanned, findings.len()),
                    "highlights": highlights,
                    "metrics": {
                        "files_scanned": files_scanned,
                        "findings_count": findings.len(),
                        "checks_count": checks.len(),
                    },
                    "findings": findings,
                }));
                if let Some(tid) = cfg.get("tool_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    res.tool_calls.push(ToolCallRecord {
                        call_id: format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                        run_id: run_id.to_string(),
                        step_id: node.id.clone(),
                        tool_id: tid.to_string(),
                        action: cfg.get("action").and_then(|v| v.as_str()).unwrap_or("static_check").to_string(),
                        risk: node.risk.as_str().to_string(),
                        mode: "builtin".to_string(),
                        status: "SUCCEEDED".to_string(),
                        args_summary: json!({ "target_dir": target_dir_raw }),
                        result_summary: json!({ "files_scanned": files_scanned, "findings": res.output["metrics"]["findings_count"] }),
                        duration_ms: Some(1),
                        created_at: utc_now_iso(),
                    });
                }
                res
            }
            "json_transform" => {
                let mut out_val = cfg
                    .get("output")
                    .map(|v| resolve_value(v, scope))
                    .unwrap_or_else(|| json!({}));
                if !out_val.is_object() {
                    out_val = json!({ "value": out_val });
                }
                let obj = out_val.as_object_mut().expect("object");
                if !obj.contains_key("summary") {
                    let s = cfg
                        .get("summary")
                        .map(|v| resolve_value(v, scope))
                        .unwrap_or_else(|| json!(format!("Completed {}", node.name)));
                    obj.insert("summary".to_string(), s);
                }
                if let Some(m) = cfg.get("metrics") {
                    obj.insert("metrics".to_string(), resolve_value(m, scope));
                }
                if let Some(h) = cfg.get("highlights") {
                    obj.insert("highlights".to_string(), resolve_value(h, scope));
                }
                let mut artifacts = Vec::new();
                if let Some(aname_raw) = cfg.get("artifact_name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    let aname = resolve_value(&json!(aname_raw), scope)
                        .as_str()
                        .unwrap_or(aname_raw)
                        .to_string();
                    let fname = Path::new(&aname)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("output.json");
                    let dest = run_dir.join(fname);
                    let body = if let Some(ac) = cfg.get("artifact_content") {
                        let resolved = resolve_value(ac, scope);
                        match resolved {
                            Value::String(s) => s,
                            other => serde_json::to_string_pretty(&other).unwrap_or_default(),
                        }
                    } else {
                        serde_json::to_string_pretty(&Value::Object(obj.clone())).unwrap_or_default()
                    };
                    if fs::write(&dest, body).is_ok() {
                        let rel = format!("{}/{}", run_id, fname);
                        obj.insert("artifact_path".to_string(), json!(rel));
                        if let Some(ok_key) = cfg.get("output_key").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            obj.insert(ok_key.to_string(), json!(rel));
                        }
                        artifacts.push(ArtifactRecord {
                            artifact_id: new_artifact_id(),
                            run_id: run_id.to_string(),
                            step_id: node.id.clone(),
                            name: fname.to_string(),
                            kind: if fname.ends_with(".md") { "markdown" } else { "json" }.to_string(),
                            path: rel,
                            cloud_safe: cfg.get("cloud_safe").and_then(|v| v.as_bool()).unwrap_or(true),
                            summary: obj
                                .get("summary")
                                .and_then(|v| v.as_str())
                                .unwrap_or(fname)
                                .to_string(),
                            parent_ids: Vec::new(),
                            created_at: utc_now_iso(),
                        });
                    }
                }
                if let Some(extra) = cfg.get("extra_outputs").and_then(|v| v.as_object()) {
                    for (k, v) in extra {
                        obj.insert(k.clone(), resolve_value(v, scope));
                    }
                }
                if let Some(conds) = cfg.get("conditional_outputs").and_then(|v| v.as_array()) {
                    for item in conds {
                        let when = item.get("when").and_then(|v| v.as_str()).unwrap_or("");
                        if !when.is_empty() && evaluate_condition(when, scope).unwrap_or(false) {
                            if let Some(set_map) = item.get("set").and_then(|v| v.as_object()) {
                                for (k, v) in set_map {
                                    obj.insert(k.clone(), resolve_value(v, scope));
                                }
                            }
                        }
                    }
                }
                let mut res = NodeExecOutput::ok(out_val);
                if let Some(tid) = cfg.get("tool_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    res.tool_calls.push(ToolCallRecord {
                        call_id: format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                        run_id: run_id.to_string(),
                        step_id: node.id.clone(),
                        tool_id: tid.to_string(),
                        action: cfg.get("action").and_then(|v| v.as_str()).unwrap_or("json_transform").to_string(),
                        risk: node.risk.as_str().to_string(),
                        mode: "builtin".to_string(),
                        status: "SUCCEEDED".to_string(),
                        args_summary: json!({ "step_id": node.id }),
                        result_summary: json!({ "ok": true }),
                        duration_ms: Some(1),
                        created_at: utc_now_iso(),
                    });
                }
                res.artifacts = artifacts;
                res
            }
            "git_diff_audit" => {
                let cfg_loc = &node.config;
                let get_str = |key: &str| -> String {
                    cfg_loc
                        .get(key)
                        .map(|v| resolve_value(v, scope))
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_default()
                };
                let repo_raw = get_str("repo");
                let base_ref = get_str("base_ref");
                let head_ref = get_str("head_ref");
                let exclude_globs: Vec<String> = cfg_loc
                    .get("exclude_globs")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                let max_reviewable = cfg_loc
                    .get("max_reviewable_lines")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1000) as usize;
                if repo_raw.trim().is_empty() {
                    return NodeExecOutput::failed("git_diff_audit requires config.repo".to_string());
                }
                let repo = match ws.resolve_read(&repo_raw, false) {
                    Ok(p) => p,
                    Err(e) => return NodeExecOutput::failed(e),
                };
                match crate::project_audit::git_diff_audit(
                    &repo,
                    &base_ref,
                    &head_ref,
                    &exclude_globs,
                    max_reviewable,
                ) {
                    Ok(detail) => {
                        let reviewable_files = detail["reviewable_files"].as_u64().unwrap_or(0);
                        let reviewable_lines = detail["reviewable_changed_lines"].as_u64().unwrap_or(0);
                        let exceeds = detail["exceeds_limit"].as_bool().unwrap_or(false);
                        let summary = format!(
                            "Diff audit: {} file(s), {} reviewable changed line(s) after excluding {} generated file(s){}",
                            detail["total_files"].as_u64().unwrap_or(0),
                            reviewable_lines,
                            detail["excluded_files"].as_u64().unwrap_or(0),
                            if exceeds { " — EXCEEDS reviewable line limit" } else { "" }
                        );
                        let mut out = NodeExecOutput::ok(json!({
                            "summary": summary,
                            "metrics": {
                                "total_files": detail["total_files"],
                                "total_added_lines": detail["total_added_lines"],
                                "total_deleted_lines": detail["total_deleted_lines"],
                                "reviewable_files": reviewable_files,
                                "reviewable_changed_lines": reviewable_lines,
                                "excluded_files": detail["excluded_files"],
                                "excluded_changed_lines": detail["excluded_changed_lines"],
                                "exceeds_limit": exceeds,
                                "max_reviewable_lines": max_reviewable,
                            },
                            "highlights": [
                                format!("审核面：{} 个文件 / {} 行（阈值 {} 行）", reviewable_files, reviewable_lines, max_reviewable)
                            ],
                            "files": detail["files"],
                            "binary_files": detail["binary_files"],
                        }));
                        if exceeds {
                            // Advisory: workflows may promote this to a hard gate via fail_when.
                            out.output["advisory"] = json!(format!(
                                "reviewable changed lines {} exceeds limit {} — consider splitting the version",
                                reviewable_lines, max_reviewable
                            ));
                        }
                        out
                    }
                    Err(e) => NodeExecOutput::failed(e),
                }
            }
            "hex_array_parity" => {
                let cfg_loc = &node.config;
                let get_str = |key: &str| -> String {
                    cfg_loc
                        .get(key)
                        .map(|v| resolve_value(v, scope))
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_default()
                };
                let hex_raw = get_str("hex_path");
                let array_raw = get_str("array_file");
                let symbol = {
                    let s = get_str("array_symbol");
                    if s.trim().is_empty() { "MCUTESTCODE".to_string() } else { s }
                };
                if hex_raw.trim().is_empty() || array_raw.trim().is_empty() {
                    return NodeExecOutput::failed(
                        "hex_array_parity requires config.hex_path and config.array_file".to_string(),
                    );
                }
                let hex_path = match ws.resolve_read(&hex_raw, false) {
                    Ok(p) => p,
                    Err(e) => return NodeExecOutput::failed(e),
                };
                let array_file = match ws.resolve_read(&array_raw, false) {
                    Ok(p) => p,
                    Err(e) => return NodeExecOutput::failed(e),
                };
                match crate::project_audit::hex_array_parity(&hex_path, &array_file, &symbol) {
                    Ok(detail) => {
                        let ok = detail["parity_ok"].as_bool().unwrap_or(false);
                        let summary = format!(
                            "HEX ↔ array parity: {} byte(s) vs {} byte(s), {} difference(s)",
                            detail["hex_bytes"].as_u64().unwrap_or(0),
                            detail["array_bytes"].as_u64().unwrap_or(0),
                            detail["diff_count"].as_u64().unwrap_or(0)
                        );
                        let mut out = NodeExecOutput::ok(json!({
                            "summary": summary,
                            "metrics": {
                                "hex_bytes": detail["hex_bytes"],
                                "array_bytes": detail["array_bytes"],
                                "array_declared_len": detail["array_declared_len"],
                                "declared_len_matches": detail["declared_len_matches"],
                                "length_delta": detail["length_delta"],
                                "diff_count": detail["diff_count"],
                                "parity_ok": ok,
                            },
                            "highlights": [
                                format!("镜像一致性：差异 {} 处", detail["diff_count"].as_u64().unwrap_or(0))
                            ],
                            "first_diffs": detail["first_diffs"],
                            "array_symbol": symbol,
                        }));
                        if !ok {
                            out.status = "FAILED".to_string();
                            out.error = Some(format!(
                                "hex image and array differ at {} position(s)",
                                detail["diff_count"].as_u64().unwrap_or(0)
                            ));
                        }
                        out
                    }
                    Err(e) => NodeExecOutput::failed(e),
                }
            }
            "encoding_check" => {
                let cfg_loc = &node.config;
                let get_str = |key: &str| -> String {
                    cfg_loc
                        .get(key)
                        .map(|v| resolve_value(v, scope))
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_default()
                };
                let target_raw = get_str("target_dir");
                let expect_encoding = {
                    let s = get_str("expect_encoding");
                    if s.trim().is_empty() { "any".to_string() } else { s }
                };
                let expect_eol = {
                    let s = get_str("expect_eol");
                    if s.trim().is_empty() { "any".to_string() } else { s }
                };
                let extensions: Vec<String> = cfg_loc
                    .get("extensions")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                let max_files = cfg_loc
                    .get("max_files")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(400) as usize;
                if target_raw.trim().is_empty() {
                    return NodeExecOutput::failed(
                        "encoding_check requires config.target_dir".to_string(),
                    );
                }
                let target = match ws.resolve_read(&target_raw, false) {
                    Ok(p) => p,
                    Err(e) => return NodeExecOutput::failed(e),
                };
                match crate::project_audit::encoding_check(
                    &target,
                    &extensions,
                    &expect_encoding,
                    &expect_eol,
                    max_files,
                ) {
                    Ok(detail) => {
                        let clean = detail["clean"].as_bool().unwrap_or(false);
                        let mut out = NodeExecOutput::ok(json!({
                            "summary": format!(
                                "Encoding audit: {} file(s) scanned, {} finding(s) (expect encoding={}, eol={})",
                                detail["files_scanned"].as_u64().unwrap_or(0),
                                detail["findings_count"].as_u64().unwrap_or(0),
                                expect_encoding,
                                expect_eol
                            ),
                            "metrics": {
                                "files_scanned": detail["files_scanned"],
                                "bom_files": detail["bom_files"],
                                "mixed_eol_files": detail["mixed_eol_files"],
                                "wrong_eol_files": detail["wrong_eol_files"],
                                "encoding_mismatch_files": detail["encoding_mismatch_files"],
                                "findings_count": detail["findings_count"],
                                "clean": clean,
                            },
                            "highlights": [
                                format!("编码/行尾：{} 项待确认", detail["findings_count"].as_u64().unwrap_or(0))
                            ],
                            "findings": detail["findings"],
                        }));
                        if cfg_loc.get("strict").and_then(|v| v.as_bool()).unwrap_or(false) && !clean {
                            out.status = "FAILED".to_string();
                            out.error = Some(format!(
                                "encoding/eol audit found {} issue(s)",
                                detail["findings_count"].as_u64().unwrap_or(0)
                            ));
                        }
                        out
                    }
                    Err(e) => NodeExecOutput::failed(e),
                }
            }
            "symbol_map_lookup" => {
                let cfg_loc = &node.config;
                let map_raw = cfg_loc
                    .get("map_file")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                let mut symbols: Vec<String> = cfg_loc
                    .get("symbols")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| match v {
                        Value::Array(a) => Some(
                            a.iter()
                                .filter_map(|x| x.as_str().map(String::from))
                                .collect(),
                        ),
                        Value::String(s) => Some(
                            s.split(',')
                                .map(|p| p.trim().to_string())
                                .filter(|p| !p.is_empty())
                                .collect(),
                        ),
                        _ => None,
                    })
                    .unwrap_or_default();
                symbols.retain(|s| !s.trim().is_empty());
                if map_raw.trim().is_empty() {
                    return NodeExecOutput::failed(
                        "symbol_map_lookup requires config.map_file".to_string(),
                    );
                }
                let map_path = match ws.resolve_read(&map_raw, false) {
                    Ok(p) => p,
                    Err(e) => return NodeExecOutput::failed(e),
                };
                match crate::project_audit::symbol_map_lookup(&map_path, &symbols) {
                    Ok(detail) => NodeExecOutput::ok(json!({
                        "summary": format!(
                            "Map lookup: {} / {} symbol(s) found",
                            detail["found"].as_array().map(|a| a.len()).unwrap_or(0),
                            detail["symbols_requested"].as_u64().unwrap_or(0)
                        ),
                        "metrics": {
                            "symbols_requested": detail["symbols_requested"],
                            "found_count": detail["found"].as_array().map(|a| a.len()).unwrap_or(0),
                            "missing_count": detail["missing"].as_array().map(|a| a.len()).unwrap_or(0),
                            "all_found": detail["all_found"],
                        },
                        "found": detail["found"],
                        "missing": detail["missing"],
                    })),
                    Err(e) => NodeExecOutput::failed(e),
                }
            }
            "binary_guard" => {
                let cfg_loc = &node.config;
                let bin_raw = cfg_loc
                    .get("binary_path")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                let clean_raw = cfg_loc
                    .get("clean_dir")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                let parse_str_list = |key: &str| -> Vec<String> {
                    cfg_loc
                        .get(key)
                        .map(|v| resolve_value(v, scope))
                        .and_then(|v| match v {
                            Value::Array(a) => Some(
                                a.iter()
                                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                                    .filter(|s| !s.is_empty())
                                    .collect(),
                            ),
                            Value::String(s) => Some(
                                s.split(',')
                                    .map(|p| p.trim().to_string())
                                    .filter(|p| !p.is_empty())
                                    .collect(),
                            ),
                            _ => None,
                        })
                        .unwrap_or_default()
                };
                let must_contain = parse_str_list("must_contain_hex");
                let forbid = parse_str_list("forbid_hex");
                let forbid_globs = parse_str_list("forbid_globs");
                let max_scan_files = cfg_loc
                    .get("max_scan_files")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(500) as usize;
                let fail_on_violation = cfg_loc
                    .get("fail_on_violation")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);

                let bin_path = if !bin_raw.trim().is_empty() {
                    match ws.resolve_read(&bin_raw, false) {
                        Ok(p) => Some(p),
                        Err(e) => return NodeExecOutput::failed(e),
                    }
                } else {
                    None
                };
                let clean_path = if !clean_raw.trim().is_empty() {
                    match ws.resolve_read(&clean_raw, true) {
                        Ok(p) => Some(p),
                        Err(e) => return NodeExecOutput::failed(e),
                    }
                } else {
                    None
                };
                if bin_path.is_none() && clean_path.is_none() {
                    return NodeExecOutput::failed(
                        "binary_guard requires config.binary_path or config.clean_dir".to_string(),
                    );
                }
                match crate::project_audit::binary_guard(
                    bin_path.as_deref(),
                    &must_contain,
                    &forbid,
                    clean_path.as_deref(),
                    &forbid_globs,
                    max_scan_files,
                ) {
                    Ok(detail) => {
                        let ok = detail["guard_ok"].as_bool().unwrap_or(false);
                        let summary = format!(
                            "Binary guard {}: sum24={}, missing={}, forbidden_bytes={}, forbidden_files={}",
                            if ok { "PASS" } else { "FAIL" },
                            detail["sum24"].as_str().unwrap_or("-"),
                            detail["missing_required"].as_array().map(|a| a.len()).unwrap_or(0),
                            detail["forbidden_hits"].as_array().map(|a| a.len()).unwrap_or(0),
                            detail["forbidden_files"].as_array().map(|a| a.len()).unwrap_or(0),
                        );
                        let payload = json!({
                            "summary": summary,
                            "metrics": detail,
                        });
                        if !ok && fail_on_violation {
                            let mut out = NodeExecOutput::failed(summary);
                            out.output = payload;
                            out
                        } else {
                            NodeExecOutput::ok(payload)
                        }
                    }
                    Err(e) => NodeExecOutput::failed(e),
                }
            }
            other => NodeExecOutput::failed(format!("Unknown builtin_op: {}", other)),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_shell_command(
        &self,
        run_id: &str,
        node: &GraphNode,
        cmd_str: &str,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
        timeout_sec: u64,
    ) -> NodeExecOutput {
        let step_dir = run_dir.join(&node.id);
        let _ = fs::create_dir_all(&step_dir);
        let resolved_inputs = resolve_value(&Value::Object(node.inputs.clone()), scope);
        let params_val = scope.get("input").cloned().unwrap_or_else(|| json!({}));
        let inputs_file = step_dir.join("_inputs.json");
        let params_file = step_dir.join("_params.json");
        let _ = fs::write(
            &inputs_file,
            serde_json::to_string_pretty(&resolved_inputs).unwrap_or_else(|_| "{}".to_string()),
        );
        let _ = fs::write(
            &params_file,
            serde_json::to_string_pretty(&params_val).unwrap_or_else(|_| "{}".to_string()),
        );

        let mut cmd = if cfg!(target_os = "windows") {
            let mut c = Command::new("cmd.exe");
            c.arg("/C").arg(cmd_str);
            c
        } else {
            let mut c = Command::new("sh");
            c.arg("-c").arg(cmd_str);
            c
        };
        let shell_cwd = match ws.shell_cwd(&node.config, scope) {
            Ok(d) => d,
            Err(e) => return NodeExecOutput::failed(e),
        };
        let ws_dir_env = ws.bound_workspace_dir().unwrap_or(&self.data_dir);
        cmd.current_dir(&shell_cwd)
            .env("WF_RUN_ID", run_id)
            .env("WF_NODE_ID", &node.id)
            .env("WF_OUTPUT_DIR", run_dir)
            .env("WF_STEP_DIR", &step_dir)
            .env("WF_DATA_DIR", &self.data_dir)
            .env("WF_WORKSPACE_DIR", ws_dir_env)
            .env("WF_WORKSPACE_POLICY_MODE", &ws.mode)
            .env(
                "WF_WORKSPACE_WRITABLE",
                if ws.is_bound_workspace_writable() { "1" } else { "0" },
            )
            .env("WF_INPUTS_FILE", &inputs_file)
            .env("WF_PARAMS_FILE", &params_file)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let waited = tokio::time::timeout(Duration::from_secs(timeout_sec), cmd.output()).await;
        match waited {
            Ok(Ok(out)) => {
                let stdout = String::from_utf8_lossy(&out.stdout).to_string();
                let stderr = String::from_utf8_lossy(&out.stderr).to_string();
                if out.status.success() {
                    let parsed = stdout
                        .lines()
                        .rev()
                        .find(|l| l.trim().starts_with('{'))
                        .and_then(|l| serde_json::from_str::<Value>(l.trim()).ok());
                    let fallback_summary: String = stdout.trim().chars().take(240).collect();
                    let mut obj = json!({
                        "summary": if fallback_summary.is_empty() { format!("Command succeeded ({})", node.id) } else { fallback_summary },
                        "exit_code": out.status.code().unwrap_or(0),
                    });
                    let mut artifacts = Vec::new();
                    if let Some(p) = parsed {
                        if let Some(pmap) = p.as_object() {
                            if let Some(s) = pmap.get("summary").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                                obj["summary"] = json!(s);
                            }
                            let mut outputs_map = Map::new();
                            for (k, v) in pmap {
                                if k == "artifacts" {
                                    continue;
                                }
                                outputs_map.insert(k.clone(), v.clone());
                            }
                            obj["outputs"] = Value::Object(outputs_map);
                            if let Some(arr) = pmap.get("artifacts").and_then(|v| v.as_array()) {
                                let runs_root = self.runs_dir();
                                for item in arr {
                                    let Some(path_s) = item.get("path").and_then(|v| v.as_str()) else {
                                        continue;
                                    };
                                    let candidate = PathBuf::from(path_s);
                                    let full = if candidate.is_absolute() {
                                        candidate
                                    } else {
                                        let in_step = step_dir.join(&candidate);
                                        if in_step.is_file() {
                                            in_step
                                        } else {
                                            self.data_dir.join(&candidate)
                                        }
                                    };
                                    if full.is_file() {
                                        if let Ok(rel) = full.strip_prefix(&runs_root) {
                                            let name = item
                                                .get("name")
                                                .and_then(|v| v.as_str())
                                                .map(String::from)
                                                .unwrap_or_else(|| {
                                                    full.file_name()
                                                        .and_then(|s| s.to_str())
                                                        .unwrap_or("artifact")
                                                        .to_string()
                                                });
                                            let kind = item
                                                .get("kind")
                                                .and_then(|v| v.as_str())
                                                .unwrap_or("file")
                                                .to_string();
                                            let art_sum = item
                                                .get("summary")
                                                .and_then(|v| v.as_str())
                                                .map(String::from)
                                                .unwrap_or_else(|| format!("Produced by '{}'", node.id));
                                            artifacts.push(ArtifactRecord {
                                                artifact_id: new_artifact_id(),
                                                run_id: run_id.to_string(),
                                                step_id: node.id.clone(),
                                                name,
                                                kind,
                                                path: rel.to_string_lossy().replace('\\', "/"),
                                                cloud_safe: item
                                                    .get("cloud_safe")
                                                    .and_then(|v| v.as_bool())
                                                    .unwrap_or(true),
                                                summary: art_sum,
                                                parent_ids: Vec::new(),
                                                created_at: utc_now_iso(),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                        obj["result"] = p;
                    }
                    let mut res = NodeExecOutput::ok(obj);
                    res.artifacts = artifacts;
                    res
                } else {
                    let msg: String = format!("{}\n{}", stderr.trim(), stdout.trim())
                        .trim()
                        .chars()
                        .take(500)
                        .collect();
                    NodeExecOutput::failed(if msg.is_empty() {
                        format!("command exited with {:?}", out.status.code())
                    } else {
                        msg
                    })
                }
            }
            Ok(Err(e)) => NodeExecOutput::failed(format!("spawn command failed: {}", e)),
            Err(_) => NodeExecOutput::failed(format!("command timed out after {}s", timeout_sec)),
        }
    }

    async fn exec_mcp_tool(&self, run_id: &str, node: &GraphNode, scope: &Value) -> NodeExecOutput {
        let cfg = &node.config;
        let tool_id = cfg
            .get("tool_id")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let action = cfg
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("call")
            .to_string();
        let args = cfg
            .get("args")
            .map(|v| resolve_value(v, scope))
            .unwrap_or_else(|| json!({}));

        if let Some(hw_expr) = cfg.get("handover_when").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            if let Ok(true) = evaluate_condition(hw_expr, scope) {
                return NodeExecOutput::waiting_ai(
                    "mcp_handover",
                    json!({ "tool_id": tool_id, "action": action, "args": args }),
                    &format!("MCP tool '{}.{}' paused for AI review", tool_id, action),
                );
            }
        }

        let t0 = Instant::now();
        // Optional deterministic fallback / mock result (lets offline graphs declare expected output shape)
        let mut status = "SUCCEEDED".to_string();
        let result_val = if let Some(mock_res) = cfg.get("mock_result") {
            resolve_value(mock_res, scope)
        } else {
            let tools = crate::mcp::load_tools_merged(&self.data_dir);
            let tool_cfg = tools.get(&tool_id);
            let endpoint = tool_cfg
                .and_then(|c| c.get("endpoint").or_else(|| c.get("url")))
                .and_then(|v| v.as_str())
                .map(String::from);
            if let Some(url) = endpoint.filter(|s| s.starts_with("http")) {
                let client = reqwest::Client::builder()
                    .timeout(Duration::from_secs(10))
                    .build()
                    .unwrap_or_default();
                match client
                    .post(&url)
                    .json(&json!({ "action": action, "args": args }))
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        resp.json::<Value>().await.unwrap_or_else(|_| json!({ "ok": true }))
                    }
                    Ok(resp) => {
                        status = "FAILED".to_string();
                        let http_status = resp.status();
                        let body = resp.text().await.unwrap_or_default();
                        let (err_msg, err_code) = format_mcp_http_error(http_status, &body);
                        let mut err_obj = json!({
                            "ok": false,
                            "status": http_status.as_u16(),
                            "error": err_msg,
                        });
                        if let Some(code) = err_code {
                            err_obj["code"] = json!(code);
                        }
                        err_obj
                    }
                    Err(e) => {
                        if cfg.get("on_unavailable").and_then(|v| v.as_str()) == Some("wait_ai") {
                            return NodeExecOutput::waiting_ai(
                                "mcp_unavailable",
                                json!({ "tool_id": tool_id, "action": action, "error": e.to_string() }),
                                &format!("MCP tool '{}' unavailable ({}); awaiting AI", tool_id, e),
                            );
                        }
                        if cfg.get("required").and_then(|v| v.as_bool()).unwrap_or(false) {
                            return NodeExecOutput::failed(format!("MCP tool '{}' unreachable: {}", tool_id, e));
                        }
                        status = "SKIPPED".to_string();
                        json!({ "ok": false, "offline": true, "error": e.to_string() })
                    }
                }
            } else {
                // Offline/local plugin stub receipt when no HTTP endpoint is running
                json!({
                    "ok": true,
                    "tool_id": tool_id,
                    "action": action,
                    "mode": "local_stub",
                    "args": args,
                })
            }
        };

        let dur = t0.elapsed().as_millis() as i64;
        let gate = PrivacyGate::from_data_dir(&self.data_dir).with_source("mcp_tool");
        let sanitized_result = gate.sanitize_json(&result_val);
        let tc = ToolCallRecord {
            call_id: format!("tc_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
            run_id: run_id.to_string(),
            step_id: node.id.clone(),
            tool_id: tool_id.clone(),
            action: action.clone(),
            risk: node.risk.as_str().to_string(),
            mode: "mcp".to_string(),
            status: status.clone(),
            args_summary: gate.sanitize_json(&args),
            result_summary: sanitized_result.clone(),
            duration_ms: Some(dur),
            created_at: utc_now_iso(),
        };

        let mut out = if status == "FAILED" {
            let err_text = sanitized_result
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            NodeExecOutput::failed(format!(
                "MCP tool '{}.{}' failed: {}",
                tool_id,
                action,
                err_text
            ))
        } else {
            NodeExecOutput::ok(json!({
                "summary": format!("Called MCP tool '{}.{}' ({})", tool_id, action, status),
                "tool_id": tool_id,
                "action": action,
                "result": result_val,
            }))
        };
        out.tool_calls.push(tc);
        out
    }

    fn exec_condition(&self, node: &GraphNode, scope: &Value) -> NodeExecOutput {
        let cfg = &node.config;
        if let Some(cases) = cfg.get("cases").and_then(|v| v.as_array()) {
            for case in cases {
                let expr = case
                    .get("when")
                    .or_else(|| case.get("expr"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let handle = case.get("handle").and_then(|v| v.as_str()).unwrap_or("true");
                if !expr.is_empty() && evaluate_condition(expr, scope).unwrap_or(false) {
                    let mut out = NodeExecOutput::ok(json!({
                        "summary": format!("Condition matched case '{}'", handle),
                        "branch": handle,
                        "active_handles": [handle],
                    }));
                    out.active_handles = Some(vec![handle.to_string()]);
                    return out;
                }
            }
            let default_h = cfg
                .get("default_handle")
                .and_then(|v| v.as_str())
                .unwrap_or("false");
            let mut out = NodeExecOutput::ok(json!({
                "summary": format!("Condition defaulted to '{}'", default_h),
                "branch": default_h,
                "active_handles": [default_h],
            }));
            out.active_handles = Some(vec![default_h.to_string()]);
            return out;
        }

        let expr = cfg.get("expression").and_then(|v| v.as_str()).unwrap_or("true");
        let passed = evaluate_condition(expr, scope).unwrap_or_else(|_| {
            is_truthy(&resolve_value(&json!(format!("{{{{{}}}}}", expr)), scope))
        });
        let branch = if passed { "true" } else { "false" };
        let mut out = NodeExecOutput::ok(json!({
            "summary": format!("Condition '{}' -> {}", expr, branch),
            "result": passed,
            "branch": branch,
            "active_handles": [branch],
        }));
        out.active_handles = Some(vec![branch.to_string()]);
        out
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_gate(
        &self,
        run_id: &str,
        workflow_id: &str,
        graph: &GraphIR,
        node: &GraphNode,
        scope: &Value,
        human_approved: bool,
        human_edited_data: &Map<String, Value>,
        ai_view: &Value,
    ) -> NodeExecOutput {
        let editable_fields: Vec<String> = node
            .config
            .get("editable_fields")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();

        if human_approved {
            let mut merged = Map::new();
            if let Some(in_map) = scope.get("inputs").and_then(|v| v.as_object()) {
                for (k, v) in in_map {
                    merged.insert(k.clone(), v.clone());
                }
            }
            let params_map = scope.get("params").and_then(|v| v.as_object());
            let mut coerced_edits = Map::new();
            let mut param_patch = Map::new();
            for (k, v) in human_edited_data {
                let coerced = match (params_map.and_then(|pm| pm.get(k)), v) {
                    (Some(Value::Bool(_)), Value::String(s)) => {
                        match s.trim().to_ascii_lowercase().as_str() {
                            "true" | "1" | "yes" | "on" => Value::Bool(true),
                            "false" | "0" | "no" | "off" => Value::Bool(false),
                            _ => v.clone(),
                        }
                    }
                    (Some(Value::Number(existing_n)), Value::String(s)) => {
                        let trimmed = s.trim();
                        if existing_n.is_i64() {
                            trimmed
                                .parse::<i64>()
                                .map(|n| json!(n))
                                .unwrap_or_else(|_| v.clone())
                        } else {
                            trimmed
                                .parse::<f64>()
                                .ok()
                                .and_then(serde_json::Number::from_f64)
                                .map(Value::Number)
                                .unwrap_or_else(|| v.clone())
                        }
                    }
                    _ => v.clone(),
                };
                merged.insert(k.clone(), coerced.clone());
                coerced_edits.insert(k.clone(), coerced.clone());
                let is_editable = editable_fields.is_empty() || editable_fields.iter().any(|ef| ef == k);
                let in_params = params_map.map(|pm| pm.contains_key(k)).unwrap_or(false);
                if is_editable && (in_params || !editable_fields.is_empty()) {
                    param_patch.insert(k.clone(), coerced);
                }
            }
            let mut out_val = json!({
                "summary": format!("Human L2 gate '{}' approved", node.name),
                "approved": true,
                "edited_data": Value::Object(coerced_edits),
                "outputs": Value::Object(merged.clone()),
            });
            if let Some(omap) = out_val.as_object_mut() {
                for (k, v) in merged {
                    omap.entry(k).or_insert(v);
                }
            }
            let mut out = NodeExecOutput::ok(out_val);
            if !param_patch.is_empty() {
                out.param_patch = Some(param_patch);
            }
            return out;
        }
        let reason = node
            .config
            .get("reason")
            .or_else(|| node.config.get("prompt"))
            .or_else(|| node.config.get("description"))
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(String::from))
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("请人工确认门禁节点「{}」后继续执行。", node.name));
        let max_reworks = node
            .config
            .get("max_reworks")
            .and_then(|v| v.as_u64())
            .unwrap_or(5);
        let preview_keys: Vec<String> = node
            .config
            .get("preview_keys")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut preview = Map::new();
        if let Some(in_map) = scope.get("inputs").and_then(|v| v.as_object()) {
            if preview_keys.is_empty() {
                for (k, v) in in_map {
                    preview.insert(k.clone(), v.clone());
                }
            } else {
                for k in &preview_keys {
                    if let Some(v) = in_map.get(k) {
                        preview.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        // Pre-populate `editable_fields` from current run `params` (or `inputs`) so Gate forms never reset existing params to "".
        for k in &editable_fields {
            if !preview.contains_key(k) {
                if let Some(v) = scope
                    .get("params")
                    .and_then(|p| p.get(k))
                    .or_else(|| scope.get("inputs").and_then(|p| p.get(k)))
                {
                    preview.insert(k.clone(), v.clone());
                }
            }
        }
        let runs_root = self.runs_dir();
        let mut previews = Map::new();
        for (k, v) in &preview {
            let mut file_entry: Option<Value> = None;
            if let Some(raw_path) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                let rel_or_abs = raw_path
                    .strip_prefix("runs/")
                    .or_else(|| raw_path.strip_prefix("runs\\"))
                    .unwrap_or(raw_path);
                if let Ok(resolved) = resolve_confined_under(&runs_root, rel_or_abs) {
                    if resolved.is_file() {
                        let size = fs::metadata(&resolved).map(|m| m.len()).unwrap_or(0);
                        let ext = resolved
                            .extension()
                            .and_then(|s| s.to_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        let is_text = matches!(
                            ext.as_str(),
                            "md" | "markdown"
                                | "html"
                                | "htm"
                                | "json"
                                | "txt"
                                | "log"
                                | "csv"
                                | "tsv"
                                | "svg"
                                | "xml"
                                | "yaml"
                                | "yml"
                                | "toml"
                        );
                        let mut item = json!({
                            "path": raw_path,
                            "size": size,
                        });
                        if is_text {
                            if let Ok(content) = fs::read_to_string(&resolved) {
                                let snippet: String = content.chars().take(2400).collect();
                                item["snippet"] = Value::String(snippet);
                            }
                        }
                        file_entry = Some(item);
                    }
                }
            }
            if let Some(item) = file_entry {
                previews.insert(k.clone(), item);
            } else {
                previews.insert(k.clone(), json!({ "value": v.clone() }));
            }
        }
        let mut payload = json!({
            "gate_step_id": node.id,
            "gate_name": node.name,
            "risk": node.risk.as_str(),
            "reason": reason,
            "prompt": reason,
            "allow_rework": node.config.get("allow_rework").and_then(|v| v.as_bool()).unwrap_or(true),
            "max_reworks": max_reworks,
            "editable_fields": editable_fields,
            "preview": Value::Object(preview),
            "previews": Value::Object(previews),
        });
        let mut merged_field_meta = node
            .config
            .get("field_meta")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if !editable_fields.is_empty() {
            for input_node in graph.nodes.iter().filter(|n| n.kind == NodeKind::Input) {
                if let Some(fields) = input_node.config.get("fields").and_then(|v| v.as_array()) {
                    for f in fields {
                        let Some(key) = f.get("key").and_then(|v| v.as_str()).map(str::trim) else {
                            continue;
                        };
                        if !editable_fields.iter().any(|ef| ef == key)
                            || merged_field_meta.contains_key(key)
                        {
                            continue;
                        }
                        let mut meta = Map::new();
                        if let Some(lbl) = f.get("label").and_then(|v| v.as_str()) {
                            meta.insert("label".to_string(), json!(lbl));
                        }
                        if let Some(desc) = f.get("description").and_then(|v| v.as_str()) {
                            meta.insert("placeholder".to_string(), json!(desc));
                        }
                        let ftype = f.get("type").and_then(|v| v.as_str()).unwrap_or("string");
                        if let Some(opts) = f.get("enum_options").and_then(|v| v.as_array()) {
                            if !opts.is_empty() {
                                meta.insert("kind".to_string(), json!("enum"));
                                meta.insert("options".to_string(), Value::Array(opts.clone()));
                            }
                        } else if ftype == "boolean" {
                            meta.insert("kind".to_string(), json!("boolean"));
                        } else if ftype == "file_path" {
                            meta.insert("kind".to_string(), json!("file_path"));
                        }
                        if let Some(acc) = f.get("accept").and_then(|v| v.as_array()) {
                            meta.insert("accept".to_string(), Value::Array(acc.clone()));
                        }
                        if !meta.is_empty() {
                            merged_field_meta.insert(key.to_string(), Value::Object(meta));
                        }
                    }
                }
                for out_port in &input_node.outputs {
                    let key = out_port.key.trim();
                    if key.is_empty()
                        || !editable_fields.iter().any(|ef| ef == key)
                        || merged_field_meta.contains_key(key)
                    {
                        continue;
                    }
                    let mut meta = Map::new();
                    if !out_port.label.trim().is_empty() {
                        meta.insert("label".to_string(), json!(out_port.label));
                    }
                    if !out_port.enum_options.is_empty() {
                        meta.insert("kind".to_string(), json!("enum"));
                        meta.insert("options".to_string(), json!(out_port.enum_options));
                    } else if out_port.port_type == crate::ir::PortType::Boolean {
                        meta.insert("kind".to_string(), json!("boolean"));
                    } else if out_port.port_type == crate::ir::PortType::FilePath {
                        meta.insert("kind".to_string(), json!("file_path"));
                    }
                    if !meta.is_empty() {
                        merged_field_meta.insert(key.to_string(), Value::Object(meta));
                    }
                }
            }
        }
        if !merged_field_meta.is_empty() {
            payload["field_meta"] = Value::Object(merged_field_meta);
        }
        if let Some(links) = node.config.get("action_links").and_then(|v| v.as_array()) {
            let resolved_links: Vec<Value> = links
                .iter()
                .filter_map(|item| {
                    let resolved = resolve_value(item, scope);
                    let obj = resolved.as_object()?;
                    let label = obj.get("label")?.as_str()?.trim();
                    let url = obj.get("url")?.as_str()?.trim();
                    if label.is_empty() || url.is_empty() {
                        return None;
                    }
                    Some(json!({ "label": label, "url": url }))
                })
                .collect();
            if !resolved_links.is_empty() {
                payload["action_links"] = Value::Array(resolved_links);
            }
        }
        // Optional read-only AI pre-review brief (NEVER approves the gate!)
        if node
            .config
            .get("ai_prereview")
            .and_then(|c| c.get("enabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            let pid_owned = node
                .config
                .get("ai_prereview")
                .and_then(|c| c.as_object())
                .and_then(|m| self.resolve_node_ai_routing(m, scope).0);
            if let Ok(brief) = self
                .supervisor
                .run_gate_prereview(run_id, workflow_id, &node.id, ai_view, pid_owned.as_deref())
                .await
            {
                payload["ai_prereview"] = brief.clone();
                payload["ai_brief"] = brief;
            }
        }
        NodeExecOutput::waiting_human(
            "l2_human_gate",
            payload,
            &format!("Awaiting human L2 approval at gate '{}'.", node.name),
        )
    }

    /// Resolves AI provider, role binding, supervision mode, and model/effort overrides for a graph node.
    /// Priority:
    /// 1) Explicit `config.provider_id` (after template resolution) unless empty or `"auto"`/`"role"`/`"default"`.
    /// 2) `config.role` looked up against `config.orchestrator_profile` (if set), then `default_profile`
    ///    in `registry/orchestrator_profiles.json`, with semantic role aliases (`reviewer -> verifier`,
    ///    `coder -> backend`) and safe fallback to `lead_worker_agy_dsh` / `lead.provider_id`.
    /// 3) `None` (falls back to Supervisor's default provider).
    fn resolve_node_ai_routing(
        &self,
        cfg: &Map<String, Value>,
        scope: &Value,
    ) -> (Option<String>, Option<String>, Option<String>, HashMap<String, String>) {
        let mut overrides: HashMap<String, String> = HashMap::new();
        let role_name = cfg
            .get("role")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());

        let explicit_pid = cfg
            .get("provider_id")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty() && !matches!(s.to_ascii_lowercase().as_str(), "auto" | "role" | "default"));

        let apply_node_overrides = |ov: &mut HashMap<String, String>| {
            if let Some(model) = cfg
                .get("model")
                .map(|v| resolve_value(v, scope))
                .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty() && !matches!(s.to_ascii_lowercase().as_str(), "default" | "auto"))
            {
                ov.insert("model".to_string(), model);
            }
            if let Some(raw_effort) = cfg
                .get("effort")
                .map(|v| resolve_value(v, scope))
                .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty() && !matches!(s.to_ascii_lowercase().as_str(), "default" | "auto"))
            {
                let mapped = match raw_effort.to_ascii_lowercase().as_str() {
                    "standard" | "fast" | "quick" => "medium".to_string(),
                    "deep" | "thorough" | "full" => "high".to_string(),
                    _ => raw_effort,
                };
                ov.insert("effort".to_string(), mapped);
            }
        };

        if let Some(pid) = explicit_pid {
            apply_node_overrides(&mut overrides);
            return (Some(pid), role_name, None, overrides);
        }

        if let Some(ref role) = role_name {
            let explicit_profile = cfg
                .get("orchestrator_profile")
                .map(|v| resolve_value(v, scope))
                .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty());
            let reg_path = self.data_dir.join("registry").join("orchestrator_profiles.json");
            if let Ok(raw) = fs::read_to_string(&reg_path) {
                if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                    let def_id = doc
                        .get("default_profile")
                        .and_then(|v| v.as_str())
                        .unwrap_or("lead_worker_agy_dsh");
                    if let Some(profiles) = doc.get("profiles").and_then(|v| v.as_array()) {
                        let role_low = role.to_ascii_lowercase();
                        let role_candidates: Vec<&str> = match role_low.as_str() {
                            "reviewer" => vec![role.as_str(), "verifier"],
                            "coder" => vec![role.as_str(), "backend", "worker", "builder"],
                            "planner" => vec![role.as_str(), "architect"],
                            "researcher" => vec![role.as_str(), "explorer", "planner"],
                            _ => vec![role.as_str()],
                        };
                        let mut profile_ids: Vec<&str> = Vec::new();
                        if let Some(ref ep) = explicit_profile {
                            profile_ids.push(ep.as_str());
                        }
                        if !profile_ids.contains(&def_id) {
                            profile_ids.push(def_id);
                        }
                        if !profile_ids.contains(&"lead_worker_agy_dsh") {
                            profile_ids.push("lead_worker_agy_dsh");
                        }

                        for pid_key in &profile_ids {
                            let Some(prof) = profiles
                                .iter()
                                .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(*pid_key))
                            else {
                                continue;
                            };
                            let Some(roles_obj) = prof.get("roles").and_then(|r| r.as_object()) else {
                                continue;
                            };
                            let matched_rcfg = role_candidates
                                .iter()
                                .find_map(|rk| roles_obj.get(*rk).and_then(|v| v.as_object()));
                            if let Some(rcfg) = matched_rcfg {
                                let r_pid = rcfg
                                    .get("provider_id")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(String::from);
                                let r_sup = rcfg
                                    .get("supervision_mode")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(String::from);
                                if r_pid.is_some() {
                                    if let Some(model) = rcfg
                                        .get("model")
                                        .and_then(|v| v.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                    {
                                        overrides.insert("model".to_string(), model.to_string());
                                    }
                                    if let Some(effort) = rcfg
                                        .get("effort")
                                        .and_then(|v| v.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
                                    {
                                        overrides.insert("effort".to_string(), effort.to_string());
                                    }
                                }
                                apply_node_overrides(&mut overrides);
                                return (r_pid, role_name, r_sup, overrides);
                            }
                        }

                        // Last-resort fallback to active profile's `lead.provider_id` without forcing dev mode
                        let active = profiles
                            .iter()
                            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(def_id))
                            .or_else(|| profiles.first());
                        if let Some(lead_pid) = active
                            .and_then(|p| p.get("lead"))
                            .and_then(|l| l.get("provider_id"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            apply_node_overrides(&mut overrides);
                            return (Some(lead_pid.to_string()), role_name, None, overrides);
                        }
                    }
                }
            }
        }
        apply_node_overrides(&mut overrides);
        (None, role_name, None, overrides)
    }

    /// Builds a compact Skill & Playbook grounding block from `config.skills` and `config.playbooks`.
    fn build_skill_and_playbook_context(
        &self,
        cfg: &Map<String, Value>,
        scope: &Value,
    ) -> (String, Vec<String>) {
        let mut sections: Vec<String> = Vec::new();
        let mut injected_skills: Vec<String> = Vec::new();
        if let Some(skills) = cfg.get("skills").and_then(|v| v.as_array()) {
            for sk in skills {
                let resolved = resolve_value(sk, scope);
                let Some(name) = resolved.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if let Some(info) = crate::skills::read_skill_content(&self.data_dir, name, 1800) {
                    let fpath = info.get("skill_file").and_then(|v| v.as_str()).unwrap_or("");
                    let content = info.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    injected_skills.push(name.to_string());
                    sections.push(format!(
                        "### 挂载技能: `{}`\n路径: `{}`\n{}\n",
                        name,
                        fpath.replace('\\', "/"),
                        content.trim()
                    ));
                } else {
                    sections.push(format!("### 挂载技能: `{}`（请优先按名称在本地技能库检索并遵循）\n", name));
                }
            }
        }
        if let Some(pbs) = cfg.get("playbooks").and_then(|v| v.as_array()) {
            let mut pb_lines: Vec<String> = Vec::new();
            for pb in pbs {
                let resolved = resolve_value(pb, scope);
                if let Some(p) = resolved.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    let full = if Path::new(p).is_absolute() {
                        PathBuf::from(p)
                    } else {
                        self.data_dir.join(p)
                    };
                    pb_lines.push(format!("- `{}`", full.to_string_lossy().replace('\\', "/")));
                }
            }
            if !pb_lines.is_empty() {
                sections.push(format!("### 必读私有规范/规则文件\n{}\n", pb_lines.join("\n")));
            }
        }
        if sections.is_empty() {
            (String::new(), injected_skills)
        } else {
            (
                format!("\n\n---\n## 节点挂载技能与规范（执行前务必遵循）\n{}\n---\n", sections.join("\n")),
                injected_skills,
            )
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_agent_skill(
        &self,
        run_id: &str,
        workflow_id: &str,
        node: &GraphNode,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
        rework_feedback: Option<&str>,
    ) -> NodeExecOutput {
        let cfg = &node.config;
        let (provider_id_owned, role_name, role_sup_mode, config_overrides) =
            self.resolve_node_ai_routing(cfg, scope);
        let provider_id = provider_id_owned.as_deref();
        let node_writable_cfg = cfg.get("writable").and_then(|v| v.as_bool());
        // `ws.is_bound_workspace_writable()` (GraphIR `writable_paths` ∩ host `writable_roots`) is the
        // hard privilege ceiling; node-level `writable: false` only downgrades a node to strict readonly
        // triage mode and can NEVER escalate past a readonly workspace policy.
        let effective_writable = ws.is_bound_workspace_writable() && node_writable_cfg.unwrap_or(true);
        let mut prompt = cfg
            .get("prompt_template")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| format!("执行节点任务：{}", node.name));
        let (skill_ctx, injected_skills) = self.build_skill_and_playbook_context(cfg, scope);
        if !skill_ctx.is_empty() {
            prompt.push_str(&skill_ctx);
        }
        let step_out_dir = run_dir.join(&node.id);
        let _ = fs::create_dir_all(&step_out_dir);
        let contract = cfg.get("output_contract").cloned().unwrap_or_else(|| json!({}));
        let has_report_ref = contract
            .as_object()
            .map(|m| {
                m.values()
                    .any(|s| s.get("type").and_then(|v| v.as_str()) == Some("report_ref"))
            })
            .unwrap_or(false);
        prompt.push_str(&format!(
            "\n\nOUTPUT_DIR = {}\nOUTPUT_CONTRACT_JSON = {}\n",
            step_out_dir.to_string_lossy().replace('\\', "/"),
            serde_json::to_string(&contract).unwrap_or_else(|_| "{}".to_string()),
        ));
        if let Some(bdir) = ws.bound_workspace_dir() {
            prompt.push_str(&format!(
                "WORKSPACE_DIR = {}\nWORKSPACE_ACCESS = {}\n",
                crate::paths::norm_slash(bdir),
                if effective_writable { "writable" } else { "readonly" },
            ));
        }
        if !effective_writable {
            prompt.push_str("NODE_PERMISSION_GUARD = STRICT_READONLY (严禁调用任何文件写入/编辑工具，连 OUTPUT_DIR 也不要用工具写！请直接把完整报告 Markdown 写在回复正文中，并在 ```wf_node_outputs JSON 里将该 report_ref 字段设为目标文件名如 \"report.md\"，引擎会自动安全落盘到 OUTPUT_DIR)\n");
        } else if has_report_ref {
            prompt.push_str("REPORT_OUTPUT_GUARD = ENGINE_MANAGED_REPORT_REF (严禁在 WORKSPACE_DIR 目标工作区内创建任何报告或摘要 .md 文件！所有 type=\"report_ref\" 的报告请直接把完整 Markdown 写在回复正文中，并在 ```wf_node_outputs JSON 里将该字段设为纯文件名如 \"report.md\"，引擎会自动提取并安全落盘到 OUTPUT_DIR，保持目标工作区零报告污染)\n");
        }
        if let Some(fb) = rework_feedback.filter(|s| !s.trim().is_empty()) {
            prompt.push_str(&format!("REWORK_FEEDBACK: {}\n", fb.trim()));
        }
        prompt.push_str("请返回 ```wf_node_outputs JSON 代码块。");

        let agent_cwd = ws.agent_cwd(&step_out_dir);
        let preexisting_ws_entries: HashSet<String> = if effective_writable && has_report_ref {
            ws.bound_workspace_dir()
                .filter(|b| !crate::workspace::path_has_prefix(&step_out_dir, b) || crate::paths::norm_slash(b) != crate::paths::norm_slash(&step_out_dir))
                .and_then(|b| fs::read_dir(b).ok())
                .map(|rd| {
                    rd.filter_map(|e| e.ok())
                        .filter_map(|e| e.file_name().into_string().ok())
                        .map(|n| if cfg!(windows) { n.to_ascii_lowercase() } else { n })
                        .collect()
                })
                .unwrap_or_default()
        } else {
            HashSet::new()
        };
        let node_packs: Vec<String> = cfg
            .get("tool_packs")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let reuse_pool = cfg
            .get("reuse_pool")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let inject_memory = cfg
            .get("inject_memory")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let project_id_owned = cfg
            .get("project_id")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());
        let perm_policy_override = cfg
            .get("permission_policy")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());
        let timeout_sec = cfg
            .get("timeout_sec")
            .and_then(|v| v.as_u64())
            .unwrap_or(300);
        let verify_cmd_opt = cfg
            .get("verify_cmd")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(String::from))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let verify_timeout_sec = cfg
            .get("verify_timeout_sec")
            .and_then(|v| v.as_u64())
            .unwrap_or(180)
            .clamp(5, 1800);
        let verify_ok_codes: Vec<i32> = cfg
            .get("verify_ok_exit_codes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_i64().map(|n| n as i32))
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec![0]);
        let max_verify_retries = cfg
            .get("max_verify_retries")
            .and_then(|v| v.as_u64())
            .unwrap_or(2)
            .clamp(0, 4) as usize;
        let suspend_on_verify_fail = cfg
            .get("suspend_on_verify_fail")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut retry_feedback: Option<String> = None;
        let max_attempts = 1 + max_verify_retries;
        let mut last_err = String::new();

        for attempt in 1..=max_attempts {
            let attempt_prompt = if let Some(ref fb) = retry_feedback {
                format!(
                    "{}\n\n[AUTO_VERIFY_RETRY {}/{}]\n上一次产出未通过校验，请严格修复后重新返回 ```wf_node_outputs JSON 代码块：\n{}",
                    prompt, attempt, max_attempts, fb
                )
            } else {
                prompt.clone()
            };

            let (mut outputs, reply) = match self
                .supervisor
                .run_graph_node_task_v2(
                    run_id,
                    workflow_id,
                    &node.id,
                    &attempt_prompt,
                    &agent_cwd,
                    GraphNodeTaskOpts {
                        provider_id,
                        node_title: Some(&node.name),
                        tool_packs: &node_packs,
                        writable_workspace: effective_writable,
                        reuse_pool,
                        timeout_sec,
                        inject_memory,
                        project_id: project_id_owned.as_deref(),
                        supervision_mode_override: role_sup_mode.as_deref(),
                        permission_policy_override: perm_policy_override.as_deref(),
                        config_overrides: config_overrides.clone(),
                    },
                )
                .await
            {
                Ok(pair) => pair,
                Err(e) => {
                    last_err = format!("agent_skill failed: {}", e.message);
                    if attempt < max_attempts {
                        retry_feedback = Some(last_err.clone());
                        continue;
                    }
                    let last_sid = store::list_supervisor_sessions_for_run(&self.data_dir, run_id, 30)
                        .ok()
                        .and_then(|rows| {
                            rows.into_iter()
                                .find(|r| r.step_id.as_deref() == Some(node.id.as_str()))
                                .map(|r| r.session_id)
                        });
                    let mut failed_out = NodeExecOutput::failed(last_err);
                    if let Some(sid) = last_sid {
                        failed_out.output = json!({
                            "session_id": sid,
                            "resolved_provider": provider_id_owned,
                            "role": role_name,
                            "writable": effective_writable,
                        });
                    }
                    return failed_out;
                }
            };

            let node_session_id = outputs
                .as_object_mut()
                .and_then(|m| m.remove("__node_session_id"))
                .and_then(|v| v.as_str().map(String::from));

            // 1. Engine-side safe materialization of `report_ref` outputs for BOTH readonly and writable nodes
            // (so neither triage agents nor writable coding agents ever pollute bound target workspaces with report files)
            if let (Some(omap), Some(cmap)) = (outputs.as_object_mut(), contract.as_object()) {
                let clean_md = if let Some(idx) = reply.rfind("```wf_node_outputs") {
                    reply[..idx].trim()
                } else {
                    reply.trim()
                };
                for (k, spec) in cmap {
                    let ktype = spec.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if ktype != "report_ref" {
                        continue;
                    }
                    let raw_val = omap.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    if !raw_val.is_empty() {
                        if let Ok(existing_p) = resolve_confined_under(&step_out_dir, &raw_val) {
                            if existing_p.is_file() {
                                omap.insert(k.clone(), json!(crate::paths::norm_slash(&existing_p)));
                                continue;
                            }
                        }
                    }

                    let fname_candidate = Path::new(&raw_val)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .filter(|s| !s.is_empty() && s.to_ascii_lowercase().ends_with(".md"))
                        .map(String::from)
                        .unwrap_or_else(|| format!("{}.md", k));
                    let safe_name: String = fname_candidate
                        .chars()
                        .map(|c| {
                            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                                c
                            } else {
                                '_'
                            }
                        })
                        .collect();

                    // Stray workspace report rescue: if a writable agent still dropped a brand-new
                    // `.md` report in bound workspace root matching `raw_val`, relocate it into
                    // `step_out_dir` without ever touching pre-existing repository files.
                    let mut rescued_stray: Option<String> = None;
                    if effective_writable {
                        if let Some(bdir) = ws.bound_workspace_dir() {
                            let same_dir = crate::paths::norm_slash(bdir).eq_ignore_ascii_case(
                                &crate::paths::norm_slash(&step_out_dir),
                            );
                            if !same_dir {
                                let mut stray_candidates: Vec<PathBuf> = Vec::new();
                                if !raw_val.is_empty() {
                                    let p = Path::new(&raw_val);
                                    if p.is_absolute() {
                                        if let Some(parent) = p.parent() {
                                            if crate::paths::norm_slash(parent)
                                                .eq_ignore_ascii_case(&crate::paths::norm_slash(bdir))
                                            {
                                                stray_candidates.push(p.to_path_buf());
                                            }
                                        }
                                    } else if p.components().count() == 1 {
                                        stray_candidates.push(bdir.join(p));
                                    }
                                }
                                let by_safe = bdir.join(&safe_name);
                                if !stray_candidates.iter().any(|c| c == &by_safe) {
                                    stray_candidates.push(by_safe);
                                }
                                for cand in stray_candidates {
                                    let Some(fname) = cand.file_name().and_then(|s| s.to_str()) else {
                                        continue;
                                    };
                                    if !fname.to_ascii_lowercase().ends_with(".md") || !cand.is_file() {
                                        continue;
                                    }
                                    let key_norm = if cfg!(windows) {
                                        fname.to_ascii_lowercase()
                                    } else {
                                        fname.to_string()
                                    };
                                    if preexisting_ws_entries.contains(&key_norm) {
                                        continue;
                                    }
                                    if let Ok(text) = fs::read_to_string(&cand) {
                                        let _ = fs::remove_file(&cand);
                                        if !text.trim().is_empty() {
                                            rescued_stray = Some(text);
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    let body = match rescued_stray {
                        Some(ref s) if s.trim().len() >= clean_md.len() => s.trim(),
                        _ if !clean_md.is_empty() => clean_md,
                        Some(ref s) => s.trim(),
                        None => omap
                            .get("summary")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .unwrap_or(""),
                    };
                    if !body.is_empty() {
                        let dest = step_out_dir.join(&safe_name);
                        if fs::write(&dest, body).is_ok() {
                            omap.insert(k.clone(), json!(crate::paths::norm_slash(&dest)));
                        }
                    }
                }
            }

            // 2. Automatic Output Contract schema validation + self-repair feedback
            let mut missing_keys = Vec::new();
            let mut artifacts = Vec::new();
            if let Some(omap) = outputs.as_object() {
                if let Some(cmap) = contract.as_object() {
                    for (k, spec) in cmap {
                        let req = spec.get("required").and_then(|v| v.as_bool()).unwrap_or(false);
                        if req && !omap.contains_key(k) {
                            missing_keys.push(k.clone());
                            continue;
                        }
                        if let Some(val_str) = omap.get(k).and_then(|v| v.as_str()) {
                            let p = PathBuf::from(val_str);
                            if p.is_file() {
                                if let Ok(rel) = p.strip_prefix(self.runs_dir()) {
                                    artifacts.push(ArtifactRecord {
                                        artifact_id: new_artifact_id(),
                                        run_id: run_id.to_string(),
                                        step_id: node.id.clone(),
                                        name: p.file_name().and_then(|s| s.to_str()).unwrap_or(k).to_string(),
                                        kind: spec.get("type").and_then(|v| v.as_str()).unwrap_or("file").to_string(),
                                        path: rel.to_string_lossy().replace('\\', "/"),
                                        cloud_safe: true,
                                        summary: format!("Produced by agent_skill '{}'", node.id),
                                        parent_ids: Vec::new(),
                                        created_at: utc_now_iso(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
            if !missing_keys.is_empty() {
                last_err = format!(
                    "agent_skill '{}' missing required output key(s): {}",
                    node.id,
                    missing_keys.join(", ")
                );
                if attempt < max_attempts {
                    retry_feedback = Some(last_err.clone());
                    continue;
                }
                if suspend_on_verify_fail {
                    return NodeExecOutput::waiting_ai(
                        "schema_validation_failed",
                        json!({ "missing_keys": missing_keys, "attempts": attempt }),
                        &last_err,
                    );
                }
                return NodeExecOutput::failed(last_err);
            }

            // 3. Optional deterministic `verify_cmd` Completion Gate with auto-retry feedback
            let mut verify_passed = None;
            if let Some(ref vcmd) = verify_cmd_opt {
                let has_explicit_cwd = cfg
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let vcwd = if has_explicit_cwd {
                    ws.shell_cwd(cfg, scope).unwrap_or_else(|_| agent_cwd.clone())
                } else if cfg.get("use_workspace_cwd").and_then(|v| v.as_bool()) == Some(false) {
                    self.data_dir.clone()
                } else {
                    agent_cwd.clone()
                };
                let (prog, pargs) = if cfg!(windows) {
                    (
                        "powershell",
                        vec!["-NoProfile".to_string(), "-Command".to_string(), vcmd.clone()],
                    )
                } else {
                    ("sh", vec!["-c".to_string(), vcmd.clone()])
                };
                let extra_env = vec![
                    ("CI", "1".to_string()),
                    ("WF_RUN_ID", run_id.to_string()),
                    ("WF_NODE_ID", node.id.clone()),
                    ("WF_OUTPUT_DIR", crate::paths::norm_slash(run_dir)),
                    ("WF_STEP_DIR", crate::paths::norm_slash(&step_out_dir)),
                    ("WF_WORKSPACE_DIR", crate::paths::norm_slash(&agent_cwd)),
                ];
                let exec_res: Result<(Option<i32>, bool, String, String), String> = if !effective_writable {
                    crate::process_guard::run_sandboxed_command(
                        prog,
                        &pargs,
                        &vcwd,
                        &extra_env,
                        verify_timeout_sec,
                        512,
                    )
                    .await
                    .map(|v| (v.exit_code, v.timed_out, v.stdout, v.stderr))
                } else {
                    let mut cmd = Command::new(prog);
                    cmd.args(&pargs)
                        .current_dir(&vcwd)
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true);
                    #[cfg(target_os = "windows")]
                    {
                        const CREATE_NO_WINDOW: u32 = 0x08000000;
                        cmd.creation_flags(CREATE_NO_WINDOW);
                    }
                    let allow = HashSet::new();
                    crate::process_guard::apply_sandbox_env(&mut cmd, &allow);
                    for (k, v) in &extra_env {
                        cmd.env(k, v);
                    }
                    match tokio::time::timeout(
                        Duration::from_secs(verify_timeout_sec),
                        cmd.output(),
                    )
                    .await
                    {
                        Ok(Ok(out)) => Ok((
                            out.status.code(),
                            false,
                            String::from_utf8_lossy(&out.stdout).to_string(),
                            String::from_utf8_lossy(&out.stderr).to_string(),
                        )),
                        Ok(Err(e)) => Err(e.to_string()),
                        Err(_) => Ok((
                            None,
                            true,
                            String::new(),
                            format!("verify_cmd timed out after {}s", verify_timeout_sec),
                        )),
                    }
                };
                match exec_res {
                    Ok((exit_code, timed_out, _stdout, _stderr))
                        if !timed_out
                            && exit_code.map(|c| verify_ok_codes.contains(&c)).unwrap_or(false) =>
                    {
                        verify_passed = Some(true);
                    }
                    Ok((exit_code, timed_out, stdout, stderr)) => {
                        let combined = format!("{}\n{}", stderr.trim(), stdout.trim())
                            .trim()
                            .to_string();
                        let total_chars = combined.chars().count();
                        let diag: String = if total_chars <= 2400 {
                            combined
                        } else {
                            let head: String = combined.chars().take(400).collect();
                            let tail: String = combined
                                .chars()
                                .skip(total_chars.saturating_sub(2000))
                                .collect();
                            format!("{}\n... (truncated {} chars) ...\n{}", head, total_chars - 2400, tail)
                        };
                        last_err = if timed_out {
                            format!("verify_cmd timed out after {}s: {}", verify_timeout_sec, diag)
                        } else {
                            format!("verify_cmd failed (exit={:?}): {}", exit_code, diag)
                        };
                        if attempt < max_attempts {
                            retry_feedback = Some(last_err.clone());
                            continue;
                        }
                        if suspend_on_verify_fail {
                            return NodeExecOutput::waiting_ai(
                                "verify_cmd_failed",
                                json!({ "verify_cmd": vcmd, "attempts": attempt, "error": last_err }),
                                &last_err,
                            );
                        }
                        return NodeExecOutput::failed(last_err);
                    }
                    Err(e) => {
                        last_err = format!("verify_cmd spawn failed: {}", e);
                        if attempt < max_attempts {
                            retry_feedback = Some(last_err.clone());
                            continue;
                        }
                        return NodeExecOutput::failed(last_err);
                    }
                }
            }

            let mut out = NodeExecOutput::ok(json!({
                "summary": reply.chars().take(180).collect::<String>(),
                "outputs": outputs,
                "session_id": node_session_id,
                "attempts_used": attempt,
                "verify_passed": verify_passed,
                "pooled": reuse_pool,
                "resolved_provider": provider_id_owned,
                "role": role_name,
                "skills_injected": injected_skills,
                "writable": effective_writable,
            }));
            out.artifacts = artifacts;
            return out;
        }
        NodeExecOutput::failed(last_err)
    }

    async fn exec_agent_router(
        &self,
        run_id: &str,
        workflow_id: &str,
        node: &GraphNode,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
    ) -> NodeExecOutput {
        let cfg = &node.config;
        let (provider_id_owned, _role, _sup, _ov) = self.resolve_node_ai_routing(cfg, scope);
        let provider_id = provider_id_owned.as_deref();
        let routes = cfg.get("routes").cloned().unwrap_or_else(|| json!([]));
        let default_h = cfg
            .get("default_handle")
            .and_then(|v| v.as_str())
            .unwrap_or("default")
            .to_string();
        let mut prompt = cfg
            .get("prompt_template")
            .map(|v| resolve_value(v, scope))
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| format!("评估路由：{}", node.name));
        let (skill_ctx, _) = self.build_skill_and_playbook_context(cfg, scope);
        if !skill_ctx.is_empty() {
            prompt.push_str(&skill_ctx);
        }
        let full_prompt = format!(
            "{}\n\nCONTEXT_PARAMS_JSON = {}\nAVAILABLE_ROUTES_JSON = {}\n请返回 ```wf_route_decision JSON 代码块。",
            prompt,
            serde_json::to_string(scope.get("params").unwrap_or(&json!({}))).unwrap_or_default(),
            serde_json::to_string(&routes).unwrap_or_default(),
        );
        let router_cwd = ws.agent_cwd(run_dir);
        match self
            .supervisor
            .run_agent_router_task(run_id, workflow_id, &node.id, &full_prompt, provider_id, &router_cwd)
            .await
        {
            Ok(decision) => {
                let branch = decision
                    .get("branch")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&default_h)
                    .to_string();
                let mut out = NodeExecOutput::ok(json!({
                    "summary": format!("AI router selected branch '{}'", branch),
                    "branch": branch,
                    "active_handles": [branch],
                    "dynamic_tasks": decision.get("dynamic_tasks").cloned().unwrap_or_else(|| json!([])),
                    "rationale": decision.get("rationale").cloned().unwrap_or_else(|| json!("")),
                }));
                out.active_handles = Some(vec![branch]);
                out
            }
            Err(_) => {
                let mut out = NodeExecOutput::ok(json!({
                    "summary": format!("AI router fell back to default '{}'", default_h),
                    "branch": default_h,
                    "active_handles": [default_h],
                    "dynamic_tasks": [],
                }));
                out.active_handles = Some(vec![default_h]);
                out
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_foreach(
        &self,
        run_id: &str,
        workflow_id: &str,
        node: &GraphNode,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
        cancel_flag: &Arc<AtomicBool>,
    ) -> NodeExecOutput {
        let cfg = &node.config;
        let items: Vec<Value> = if let Some(expr) = cfg.get("items_expr").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            resolve_value(&json!(expr), scope)
                .as_array()
                .cloned()
                .unwrap_or_default()
        } else if let Some(arr) = cfg.get("items").and_then(|v| v.as_array()) {
            arr.clone()
        } else {
            // Fall back to any upstream `dynamic_tasks`
            let mut found = Vec::new();
            if let Some(nodes_map) = scope.get("nodes").and_then(|v| v.as_object()) {
                for nval in nodes_map.values() {
                    if let Some(dt) = nval
                        .get("outputs")
                        .and_then(|o| o.get("dynamic_tasks"))
                        .or_else(|| nval.get("output").and_then(|o| o.get("dynamic_tasks")))
                        .and_then(|v| v.as_array())
                    {
                        found = dt.clone();
                        break;
                    }
                }
            }
            found
        };

        let max_conc = cfg
            .get("max_concurrency")
            .and_then(|v| v.as_u64())
            .unwrap_or(3)
            .clamp(1, 16) as usize;
        let worker_kind = cfg
            .get("worker_kind")
            .and_then(|v| v.as_str())
            .unwrap_or("agent_skill");
        let sem = Arc::new(Semaphore::new(max_conc));
        let mut futs = Vec::new();

        for (idx, item) in items.iter().enumerate() {
            let sem_c = Arc::clone(&sem);
            let sup = Arc::clone(&self.supervisor);
            let run_id_c = run_id.to_string();
            let wf_id_c = workflow_id.to_string();
            let node_id_c = node.id.clone();
            let (prov, _role, _sup, _ov) = self.resolve_node_ai_routing(cfg, scope);
            let tpl = cfg
                .get("prompt_template")
                .and_then(|v| v.as_str())
                .unwrap_or("处理子任务 {{item.name}}")
                .to_string();
            let item_c = item.clone();
            let mut item_scope = scope.clone();
            if let Some(obj) = item_scope.as_object_mut() {
                obj.insert("item".to_string(), item_c.clone());
                obj.insert("item_index".to_string(), json!(idx));
            }
            let item_dir = run_dir.join(format!("{}_item_{}", node.id, idx));
            let worker_cwd = ws.agent_cwd(&item_dir);
            let ws_hint = ws.bound_workspace_dir().map(|b| {
                format!(
                    "\nWORKSPACE_DIR = {}\nWORKSPACE_ACCESS = {}",
                    crate::paths::norm_slash(b),
                    if ws.is_bound_workspace_writable() { "writable" } else { "readonly" },
                )
            }).unwrap_or_default();
            let worker_k = worker_kind.to_string();
            let cancel_c = Arc::clone(cancel_flag);
            futs.push(async move {
                let _permit = sem_c.acquire().await.ok();
                if cancel_c.load(Ordering::Relaxed) {
                    return json!({ "index": idx, "ok": false, "error": "cancelled" });
                }
                if worker_k == "script" {
                    let rendered = resolve_value(&json!(tpl), &item_scope);
                    json!({ "index": idx, "item": item_c, "ok": true, "result": rendered })
                } else {
                    let _ = fs::create_dir_all(&item_dir);
                    let prompt = format!(
                        "{}\n\nOUTPUT_DIR = {}{}\nOUTPUT_CONTRACT_JSON = {{\"result\":{{\"type\":\"string\"}}}}\n请返回 ```wf_node_outputs JSON 代码块。",
                        resolve_value(&json!(tpl), &item_scope).as_str().unwrap_or(&tpl),
                        item_dir.to_string_lossy().replace('\\', "/"),
                        ws_hint,
                    );
                    match sup
                        .run_graph_node_task(
                            &run_id_c,
                            &wf_id_c,
                            &format!("{}#{}", node_id_c, idx),
                            &prompt,
                            prov.as_deref(),
                            &worker_cwd,
                        )
                        .await
                    {
                        Ok((outputs, _)) => json!({ "index": idx, "item": item_c, "ok": true, "outputs": outputs }),
                        Err(e) => json!({ "index": idx, "item": item_c, "ok": false, "error": e.message }),
                    }
                }
            });
        }

        let results = futures_util::future::join_all(futs).await;
        let succeeded = results
            .iter()
            .filter(|r| r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false))
            .count();
        let report_name = format!("{}_summary.md", node.id);
        let report_path = run_dir.join(&report_name);
        let report_md = format!(
            "# Foreach Summary: {}\n\n- Total: {}\n- Succeeded: {}\n\n```json\n{}\n```\n",
            node.name,
            results.len(),
            succeeded,
            serde_json::to_string_pretty(&results).unwrap_or_default()
        );
        let _ = fs::write(&report_path, report_md);
        let art = ArtifactRecord {
            artifact_id: new_artifact_id(),
            run_id: run_id.to_string(),
            step_id: node.id.clone(),
            name: report_name.clone(),
            kind: "markdown".to_string(),
            path: format!("{}/{}", run_id, report_name),
            cloud_safe: true,
            summary: format!("Aggregated {}/{} parallel items", succeeded, results.len()),
            parent_ids: Vec::new(),
            created_at: utc_now_iso(),
        };
        let mut out = NodeExecOutput::ok(json!({
            "summary": format!("Foreach finished: {}/{} succeeded", succeeded, results.len()),
            "succeeded_count": succeeded,
            "total_count": results.len(),
            "results": results,
            "aggregated_report": art.path,
        }));
        out.artifacts.push(art);
        out
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_bot_unit(
        &self,
        run_id: &str,
        workflow_id: &str,
        graph: &GraphIR,
        node: &GraphNode,
        scope: &Value,
        run_dir: &Path,
        ws: &EffectiveWorkspace,
    ) -> NodeExecOutput {
        let cfg = &node.config;
        let group = graph
            .groups
            .iter()
            .find(|g| g.member_node_ids.iter().any(|m| m == &node.id));
        let group_packs = group.map(|g| g.shared_tool_packs.clone()).unwrap_or_default();
        let bot_packs: Vec<String> = cfg
            .get("tool_packs")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let resolved_tools = serde_json::to_value(tool_packs::resolve_effective_tools(
            &self.data_dir,
            &ResolveToolPacksInput {
                canvas_pack_ids: graph.default_tool_packs.clone(),
                group_pack_ids: group_packs,
                bot_pack_ids: bot_packs.clone(),
                inheritance_mode: cfg
                    .get("inheritance_mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("narrow_only")
                    .to_string(),
                ..Default::default()
            },
            None,
        ))
        .ok();

        let (ok, reason, rec_opt) = self.swarm.spawn_bot(
            run_id,
            SpawnParams {
                name: node.name.clone(),
                blueprint_id: node.id.clone(),
                bot_type: cfg
                    .get("bot_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("worker")
                    .to_string(),
                mode: "seed".to_string(),
                task: node.description.clone(),
                group_id: group.map(|g| g.id.clone()),
                dedup_key: format!("{}:{}", run_id, node.id),
                effective_tools: resolved_tools.clone(),
                budget_share_ratio: 0.5,
                ..Default::default()
            },
        );
        if !ok {
            return NodeExecOutput::failed(format!("Swarm guard rejected bot_unit '{}': {}", node.id, reason));
        }
        let instance_id = rec_opt
            .as_ref()
            .map(|r| r.envelope.instance_id.clone())
            .unwrap_or_default();

        let step_dir = run_dir.join(&node.id);
        let mut out_artifacts = Vec::new();
        let mut extra_outputs = Map::new();

        let summary = if let Some(cmd_raw) = cfg.get("command").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            let resolved_cmd = resolve_value(&json!(cmd_raw), scope)
                .as_str()
                .unwrap_or(cmd_raw)
                .to_string();
            let timeout_sec = cfg
                .get("timeout_sec")
                .and_then(|v| v.as_u64())
                .unwrap_or(120)
                .clamp(5, 900);
            let cmd_res = self
                .exec_shell_command(run_id, node, &resolved_cmd, scope, run_dir, ws, timeout_sec)
                .await;
            if cmd_res.status != "SUCCEEDED" {
                let err_msg = cmd_res.error.clone().unwrap_or_else(|| "bot command failed".to_string());
                self.swarm.set_instance_result(run_id, &instance_id, "failed", &err_msg);
                return cmd_res;
            }
            if let Some(omap) = cmd_res.output.get("outputs").and_then(|v| v.as_object()) {
                for (k, v) in omap {
                    extra_outputs.insert(k.clone(), v.clone());
                }
            }
            out_artifacts.extend(cmd_res.artifacts);
            cmd_res
                .output
                .get("summary")
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| format!("Bot '{}' command succeeded", node.name))
        } else if let Some(pid) = cfg.get("provider_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            let _ = fs::create_dir_all(&step_dir);
            let resolved_inputs = resolve_value(&Value::Object(node.inputs.clone()), scope);
            let mut inputs_json = serde_json::to_string_pretty(&resolved_inputs)
                .unwrap_or_else(|_| "{}".to_string());
            if inputs_json.len() > 12_000 {
                let mut end = 12_000;
                while end > 0 && !inputs_json.is_char_boundary(end) {
                    end -= 1;
                }
                inputs_json.truncate(end);
                inputs_json.push_str("\n... (truncated)");
            }
            let contract = if let Some(c) = cfg.get("output_contract").filter(|v| v.is_object()) {
                c.clone()
            } else {
                let mut cmap = Map::new();
                cmap.insert("summary".to_string(), json!({ "type": "string" }));
                for o in &node.outputs {
                    if !o.key.is_empty() {
                        cmap.insert(o.key.clone(), json!({ "type": o.port_type }));
                    }
                }
                Value::Object(cmap)
            };
            let prompt = format!(
                "{}\n\nNODE_INPUTS_JSON = {}\nOUTPUT_DIR = {}\nOUTPUT_CONTRACT_JSON = {}\n请严格返回 ```wf_node_outputs JSON 代码块，包含上述契约字段。",
                cfg.get("prompt_template")
                    .map(|v| resolve_value(v, scope))
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_else(|| node.name.clone()),
                inputs_json,
                step_dir.to_string_lossy().replace('\\', "/"),
                serde_json::to_string(&contract).unwrap_or_else(|_| "{}".to_string()),
            );
            let bot_cwd = ws.agent_cwd(&step_dir);
            match self
                .supervisor
                .run_graph_node_task_with_options(
                    run_id,
                    workflow_id,
                    &node.id,
                    &prompt,
                    Some(pid),
                    &bot_cwd,
                    &bot_packs,
                    ws.is_bound_workspace_writable(),
                    true,
                )
                .await
            {
                Ok((outputs_val, reply)) => {
                    if let Some(omap) = outputs_val.as_object() {
                        for (k, v) in omap {
                            extra_outputs.insert(k.clone(), v.clone());
                        }
                    }
                    // If a primary string output key was declared in node.outputs but omitted by the model, preserve reply.
                    if let Some(primary_key) = node
                        .outputs
                        .iter()
                        .find(|o| o.port_type == crate::ir::PortType::String && !extra_outputs.contains_key(&o.key))
                        .map(|o| o.key.clone())
                    {
                        if !reply.trim().is_empty() {
                            extra_outputs.insert(primary_key, json!(reply.trim()));
                        }
                    }
                    if reply.trim().len() >= 120 {
                        let md_path = step_dir.join("output.md");
                        if fs::write(&md_path, &reply).is_ok() {
                            if let Ok(rel) = md_path.strip_prefix(self.runs_dir()) {
                                out_artifacts.push(ArtifactRecord {
                                    artifact_id: new_artifact_id(),
                                    run_id: run_id.to_string(),
                                    step_id: node.id.clone(),
                                    name: "output.md".to_string(),
                                    kind: "markdown".to_string(),
                                    path: rel.to_string_lossy().replace('\\', "/"),
                                    cloud_safe: true,
                                    summary: format!("AI output from '{}'", node.name),
                                    parent_ids: Vec::new(),
                                    created_at: utc_now_iso(),
                                });
                            }
                        }
                    }
                    let runs_root = self.runs_dir();
                    for (k, v) in &extra_outputs {
                        if let Some(s) = v.as_str() {
                            let p = PathBuf::from(s);
                            if p.is_file() {
                                if let Ok(rel) = p.strip_prefix(&runs_root) {
                                    let rel_s = rel.to_string_lossy().replace('\\', "/");
                                    if !out_artifacts.iter().any(|a| a.path == rel_s) {
                                        out_artifacts.push(ArtifactRecord {
                                            artifact_id: new_artifact_id(),
                                            run_id: run_id.to_string(),
                                            step_id: node.id.clone(),
                                            name: p.file_name().and_then(|x| x.to_str()).unwrap_or(k).to_string(),
                                            kind: "file".to_string(),
                                            path: rel_s,
                                            cloud_safe: true,
                                            summary: format!("Produced by '{}'", node.name),
                                            parent_ids: Vec::new(),
                                            created_at: utc_now_iso(),
                                        });
                                    }
                                }
                            }
                        }
                    }
                    extra_outputs
                        .get("summary")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| reply.chars().take(160).collect::<String>())
                }
                Err(e) => {
                    self.swarm.set_instance_result(run_id, &instance_id, "failed", &e.message);
                    return NodeExecOutput::failed(e.message);
                }
            }
        } else {
            format!("Bot '{}' completed deterministically", node.name)
        };

        self.swarm
            .set_instance_result(run_id, &instance_id, "succeeded", &summary);
        self.swarm.update_blackboard(
            run_id,
            &node.id,
            json!({ "instance_id": instance_id, "summary": summary }),
        );
        let mut out = NodeExecOutput::ok(json!({
            "summary": summary,
            "instance_id": instance_id,
            "group_id": group.map(|g| g.id.clone()),
            "effective_tools": resolved_tools.unwrap_or_else(|| json!({})),
            "outputs": Value::Object(extra_outputs),
        }));
        out.artifacts = out_artifacts;
        out
    }
}

/// Checks if a workflow graph declares any LLM/AI node (`agent_skill`/`agent_router`/AI `foreach`).
pub fn graph_has_ai_nodes(graph: &GraphIR) -> bool {
    graph.nodes.iter().any(|n| {
        matches!(n.kind, NodeKind::AgentSkill | NodeKind::AgentRouter)
            || (n.kind == NodeKind::Foreach
                && n.config
                    .get("worker_kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("agent_skill")
                    == "agent_skill")
    })
}

/// Resolves a graph via `ir::discover_graphs_and_workflows` without needing a `RunEngine`.
pub fn find_graph(data_dir: &Path, workflow_id: &str) -> Option<GraphIR> {
    let (graphs, _) = ir::discover_graphs_and_workflows(data_dir);
    graphs.into_iter().find(|g| g.id == workflow_id)
}

/// Extracts a concise, human-readable error message (and optional structured `code`) from a
/// non-2xx HTTP MCP plugin response body, skipping raw HTML error pages and capping length.
fn format_mcp_http_error(status: reqwest::StatusCode, body: &str) -> (String, Option<String>) {
    const MAX_DETAIL_CHARS: usize = 600;
    let trimmed = body.trim();
    let mut code: Option<String> = None;
    let mut detail: Option<String> = None;

    if !trimmed.is_empty() {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            code = val
                .get("code")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            detail = val
                .get("error")
                .and_then(|v| {
                    v.as_str()
                        .or_else(|| v.get("message").and_then(|m| m.as_str()))
                })
                .or_else(|| val.get("detail").and_then(|v| v.as_str()))
                .or_else(|| val.get("message").and_then(|v| v.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
        } else {
            let low = trimmed.to_ascii_lowercase();
            let is_markup = low.starts_with("<!doctype")
                || low.starts_with("<html")
                || low.starts_with("<?xml");
            if !is_markup {
                detail = Some(trimmed.to_string());
            }
        }
    }

    match detail {
        Some(raw) => {
            let truncated = if raw.chars().count() > MAX_DETAIL_CHARS {
                let mut s: String = raw.chars().take(MAX_DETAIL_CHARS).collect();
                s.push('…');
                s
            } else {
                raw
            };
            (format!("HTTP {}: {}", status, truncated), code)
        }
        None => (format!("HTTP {}", status), code),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shell_command_passes_inputs_merges_outputs_and_records_artifacts() {
        let tmp = std::env::temp_dir().join(format!("ade_eng_sh_{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("runs")).unwrap();
        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(tmp.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(tmp.clone(), sup, swarm, tx);

        let run_dir = tmp.join("runs").join("run_sh_test").join("work");
        fs::create_dir_all(&run_dir).unwrap();
        let mut inputs = Map::new();
        inputs.insert("greeting".to_string(), json!("hello-wf"));
        let node = GraphNode {
            id: "step_echo".to_string(),
            kind: NodeKind::Script,
            name: "Echo Test".to_string(),
            description: String::new(),
            risk: crate::ir::RiskLevel::L0,
            inputs,
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: Map::new(),
            extra: Default::default(),
        };
        let scope = json!({ "input": { "mode": "test" }, "nodes": {} });
        let script_path = tmp.join("echo_test.mjs");
        fs::write(
            &script_path,
            "import fs from 'node:fs';\nimport path from 'node:path';\nconst inp = JSON.parse(fs.readFileSync(process.env.WF_INPUTS_FILE, 'utf8'));\nconst outF = path.join(process.env.WF_STEP_DIR, 'out.txt');\nfs.writeFileSync(outF, inp.greeting);\nconsole.log(JSON.stringify({ summary: 'ok:' + inp.greeting, echo: inp.greeting, artifacts: [{ name: 'out.txt', path: outF, kind: 'text' }] }));\n",
        )
        .unwrap();
        let cmd = "node echo_test.mjs";
        let ws = EffectiveWorkspace::resolve(
            &tmp,
            &crate::ir::WorkspacePolicy::default(),
            &scope,
            &run_dir,
            &[],
        );
        let res = engine
            .exec_shell_command("run_sh_test", &node, cmd, &scope, &run_dir, &ws, 45)
            .await;
        assert_eq!(res.status, "SUCCEEDED", "err={:?}", res.error);
        assert_eq!(res.output["summary"].as_str(), Some("ok:hello-wf"));
        assert_eq!(res.output["outputs"]["echo"].as_str(), Some("hello-wf"));
        assert_eq!(res.artifacts.len(), 1);
        assert_eq!(res.artifacts[0].name, "out.txt");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn exec_gate_populates_reason_preview_and_file_snippets() {
        let tmp = std::env::temp_dir().join(format!("ade_eng_gate_{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&tmp);
        let preview_file = tmp.join("runs").join("run_g1").join("deliverable.html");
        fs::create_dir_all(preview_file.parent().unwrap()).unwrap();
        fs::write(&preview_file, "<h1>Preview Deliverable</h1>").unwrap();
        let outside_file = tmp.join("secret.txt");
        fs::write(&outside_file, "should-not-leak").unwrap();

        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(tmp.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(tmp.clone(), sup, swarm, tx);

        let mut cfg = Map::new();
        cfg.insert("reason".to_string(), json!("Check deliverable before publish"));
        cfg.insert("editable_fields".to_string(), json!(["title"]));
        cfg.insert("max_reworks".to_string(), json!(3));
        cfg.insert("preview_keys".to_string(), json!(["title", "html_path", "outside_path"]));
        let node = GraphNode {
            id: "gate_1".to_string(),
            kind: NodeKind::Gate,
            name: "Review Gate".to_string(),
            description: String::new(),
            risk: crate::ir::RiskLevel::L2,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: cfg,
            extra: Default::default(),
        };
        let scope = json!({
            "inputs": {
                "title": "Demo Title",
                "html_path": preview_file.to_string_lossy(),
                "outside_path": outside_file.to_string_lossy(),
                "ignored": "skip-me"
            }
        });
        let empty_graph: GraphIR =
            serde_json::from_value(json!({ "id": "wf_test", "name": "wf_test" })).unwrap();
        let out = engine
            .exec_gate("run_g1", "wf_test", &empty_graph, &node, &scope, false, &Map::new(), &json!({}))
            .await;
        assert_eq!(out.status, "WAITING_HUMAN");
        assert_eq!(out.suspend_payload["reason"].as_str(), Some("Check deliverable before publish"));
        assert_eq!(out.suspend_payload["prompt"].as_str(), Some("Check deliverable before publish"));
        assert_eq!(out.suspend_payload["max_reworks"].as_u64(), Some(3));
        assert_eq!(out.suspend_payload["editable_fields"], json!(["title"]));
        assert!(out.suspend_payload["preview"].get("ignored").is_none());
        assert_eq!(out.suspend_payload["preview"]["title"].as_str(), Some("Demo Title"));
        assert_eq!(out.suspend_payload["previews"]["title"]["value"].as_str(), Some("Demo Title"));
        assert_eq!(
            out.suspend_payload["previews"]["html_path"]["snippet"].as_str(),
            Some("<h1>Preview Deliverable</h1>")
        );
        assert!(out.suspend_payload["previews"]["outside_path"].get("snippet").is_none());
        assert_eq!(
            out.suspend_payload["previews"]["outside_path"]["value"].as_str(),
            Some(outside_file.to_string_lossy().as_ref())
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn exec_gate_forwards_field_meta_and_resolved_action_links() {
        let tmp = std::env::temp_dir().join(format!("ade_eng_gate_meta_{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("runs")).unwrap();
        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(tmp.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(tmp.clone(), sup, swarm, tx);

        let mut cfg = Map::new();
        cfg.insert(
            "field_meta".to_string(),
            json!({
                "clip_path": { "kind": "file_drop", "label": "上传视频", "accept": [".mp4"] }
            }),
        );
        cfg.insert(
            "action_links".to_string(),
            json!([
                { "label": "Open External", "url": "{{inputs.portal_url}}" },
                { "label": "", "url": "https://ignored.example" }
            ]),
        );
        let node = GraphNode {
            id: "gate_meta".to_string(),
            kind: NodeKind::Gate,
            name: "Upload Gate".to_string(),
            description: String::new(),
            risk: crate::ir::RiskLevel::L2,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: cfg,
            extra: Default::default(),
        };
        let scope = json!({
            "inputs": { "portal_url": "https://example.com/tool" }
        });
        let empty_graph: GraphIR =
            serde_json::from_value(json!({ "id": "wf_test", "name": "wf_test" })).unwrap();
        let out = engine
            .exec_gate("run_gm", "wf_test", &empty_graph, &node, &scope, false, &Map::new(), &json!({}))
            .await;
        assert_eq!(out.suspend_payload["field_meta"]["clip_path"]["kind"], "file_drop");
        assert_eq!(
            out.suspend_payload["action_links"],
            json!([{ "label": "Open External", "url": "https://example.com/tool" }])
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn save_run_upload_confines_filename_and_registers_artifact() {
        let tmp = std::env::temp_dir().join(format!("ade_eng_upl_{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("runs")).unwrap();
        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(tmp.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(tmp.clone(), sup, swarm, tx);

        let run = RunRecord {
            run_id: "run_upl_1".to_string(),
            workflow_id: "wf_test".to_string(),
            workflow_version: "1.0.0".to_string(),
            status: "WAITING_HUMAN".to_string(),
            trigger_source: "manual".to_string(),
            params: json!({}),
            current_step_id: Some("gate_1".to_string()),
            created_at: utc_now_iso(),
            started_at: None,
            finished_at: None,
            duration_ms: None,
            summary: String::new(),
            suspend_info: json!({}),
            graph_snapshot: json!({}),
            steps: Vec::new(),
            artifacts: Vec::new(),
            logs: Vec::new(),
        };
        store::save_run(&tmp, &run).unwrap();
        let payload = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2";
        let art = engine
            .save_run_upload("run_upl_1", Some("gate_1"), "../../evil clip.mp4", payload)
            .unwrap();
        assert_eq!(art.kind, "video");
        assert_eq!(art.name, "evil_clip.mp4");
        assert!(art.path.starts_with("run_upl_1/uploads/"), "path={}", art.path);
        assert!(!art.path.contains(".."));
        let saved = store::get_run(&tmp, "run_upl_1").unwrap().unwrap();
        assert_eq!(saved.artifacts.len(), 1);
        assert_eq!(saved.artifacts[0].artifact_id, art.artifact_id);
        let (resolved, _) = engine.resolve_artifact_file("run_upl_1", &art.artifact_id).unwrap();
        assert_eq!(fs::read(resolved).unwrap(), payload);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn agent_skill_pooled_execution_and_verify_cmd_retry_gate() {
        let tmp = std::env::temp_dir().join(format!("ade_eng_ver_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(tmp.join("runs")).unwrap();
        fs::create_dir_all(tmp.join("registry")).unwrap();
        fs::write(
            tmp.join("registry").join("harnesses.json"),
            crate::acp::default_harnesses_registry_json().to_string(),
        )
        .unwrap();
        let (tx, _) = broadcast::channel(32);
        let sup = SupervisorManager::new(tmp.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(tmp.clone(), Arc::clone(&sup), swarm, tx);

        let mut cfg = Map::new();
        cfg.insert("provider_id".to_string(), json!("mock-acp"));
        cfg.insert("prompt_template".to_string(), json!("generate check output"));
        cfg.insert("verify_cmd".to_string(), json!("echo VERIFY_OK"));
        cfg.insert("max_verify_retries".to_string(), json!(1));

        let node = GraphNode {
            id: "ai_verify_step".to_string(),
            kind: NodeKind::AgentSkill,
            name: "Verified AI Step".to_string(),
            description: String::new(),
            risk: crate::ir::RiskLevel::L0,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: cfg,
            extra: Default::default(),
        };
        let run_dir = tmp.join("runs").join("run_v1");
        fs::create_dir_all(&run_dir).unwrap();
        let ws = EffectiveWorkspace::resolve(
            &tmp,
            &crate::ir::WorkspacePolicy::default(),
            &json!({}),
            &run_dir,
            &[],
        );

        let out = engine
            .exec_agent_skill("run_v1", "wf_v", &node, &json!({}), &run_dir, &ws, None)
            .await;
        assert_eq!(out.status, "SUCCEEDED");
        assert_eq!(out.output["pooled"], true);
        assert_eq!(out.output["verify_passed"], true);
        assert_eq!(out.output["attempts_used"], 1);

        // Failing verify_cmd with suspend_on_verify_fail=true retries then suspends into WAITING_AI
        let mut fail_node = node.clone();
        fail_node.config.insert("verify_cmd".to_string(), json!("exit 1"));
        fail_node.config.insert("suspend_on_verify_fail".to_string(), json!(true));
        let fail_out = engine
            .exec_agent_skill("run_v1", "wf_v", &fail_node, &json!({}), &run_dir, &ws, None)
            .await;
        assert_eq!(fail_out.status, "WAITING_AI");
        assert_eq!(fail_out.suspend_payload["attempts"], 2);

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn format_mcp_http_error_extracts_structured_and_plain_details() {
        let (msg, code) = format_mcp_http_error(
            reqwest::StatusCode::BAD_REQUEST,
            r#"{"ok":false,"code":"github_report_error","error":"missing target repos","detail":"ignored fallback"}"#,
        );
        assert_eq!(msg, "HTTP 400 Bad Request: missing target repos");
        assert_eq!(code.as_deref(), Some("github_report_error"));

        let (nested_msg, _) = format_mcp_http_error(
            reqwest::StatusCode::UNPROCESSABLE_ENTITY,
            r#"{"error":{"message":"invalid parameter 'days'"}}"#,
        );
        assert_eq!(nested_msg, "HTTP 422 Unprocessable Entity: invalid parameter 'days'");

        let (detail_msg, _) = format_mcp_http_error(
            reqwest::StatusCode::BAD_REQUEST,
            r#"{"detail":"repository not found"}"#,
        );
        assert_eq!(detail_msg, "HTTP 400 Bad Request: repository not found");

        let (plain_msg, code_none) = format_mcp_http_error(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            "  worker crashed while parsing payload  ",
        );
        assert_eq!(plain_msg, "HTTP 500 Internal Server Error: worker crashed while parsing payload");
        assert!(code_none.is_none());

        let (html_msg, _) = format_mcp_http_error(
            reqwest::StatusCode::BAD_GATEWAY,
            "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>",
        );
        assert_eq!(html_msg, "HTTP 502 Bad Gateway");

        let (empty_msg, _) = format_mcp_http_error(reqwest::StatusCode::BAD_REQUEST, "   ");
        assert_eq!(empty_msg, "HTTP 400 Bad Request");
    }

    #[tokio::test]
    async fn exec_mcp_tool_surfaces_http_error_body_and_redacts_secrets() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let secret = "ghp_1234567890abcdefghijklmnop1234567890";
        let resp_body = json!({
            "ok": false,
            "code": "bad_config",
            "error": format!("missing repo config; token={}", secret),
        })
        .to_string();
        let server = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let http_resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = stream.write_all(http_resp.as_bytes()).await;
            }
        });

        let tmp = std::env::temp_dir().join(format!(
            "ade_eng_mcp_err_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("registry")).unwrap();
        fs::create_dir_all(tmp.join("runs")).unwrap();
        fs::write(
            tmp.join("registry").join("tools.json"),
            json!({
                "tools": {
                    "demo-plugin": {
                        "enabled": true,
                        "endpoint": format!("http://{}/api/mcp_call", addr)
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let (tx, _) = broadcast::channel(16);
        let sup = SupervisorManager::new(tmp.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(tmp.clone(), sup, swarm, tx);

        let mut cfg = Map::new();
        cfg.insert("tool_id".to_string(), json!("demo-plugin"));
        cfg.insert("action".to_string(), json!("collect_activity"));
        cfg.insert("args".to_string(), json!({}));
        let node = GraphNode {
            id: "collect_step".to_string(),
            kind: NodeKind::McpTool,
            name: "Collect Step".to_string(),
            description: String::new(),
            risk: crate::ir::RiskLevel::L0,
            inputs: Map::new(),
            input_ports: Vec::new(),
            outputs: Vec::new(),
            config: cfg,
            extra: Default::default(),
        };

        let out = engine.exec_mcp_tool("run_mcp_err", &node, &json!({})).await;
        let _ = server.await;
        assert_eq!(out.status, "FAILED");
        let err = out.error.unwrap_or_default();
        assert!(err.contains("HTTP 400 Bad Request"), "err={}", err);
        assert!(err.contains("missing repo config"), "err={}", err);
        assert!(!err.contains(secret), "secret must be redacted from node error: {}", err);
        assert_eq!(out.tool_calls.len(), 1);
        assert_eq!(
            out.tool_calls[0].result_summary.get("code").and_then(|v| v.as_str()),
            Some("bad_config")
        );
        let summary_str = out.tool_calls[0].result_summary.to_string();
        assert!(!summary_str.contains(secret), "secret must be redacted from tool call summary");

        let _ = fs::remove_dir_all(&tmp);
    }
}
