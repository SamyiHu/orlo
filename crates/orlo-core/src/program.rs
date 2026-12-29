//! Multi-Project Program Orchestration & Executive Board Review Engine (pure Rust).
//!
//! Implements the finalized architecture from `docs/MULTI_PROJECT_PROGRAM_PLAN.md`:
//! - **M1**: 3-tier hierarchy (`Program` -> `ProjectUnit` -> `TaskSlice`) with SQLite persistence,
//!   strict per-unit `EffectiveWorkspace` confinement, `narrow_only` access clamping, read-only
//!   Director (`triage`) fan-out dispatch, and cross-unit consistency reconciliation.
//! - **M2**: Bounded 3-role (`planner` + `coder` + `reviewer`), max 2-round `BoardReview`
//!   deliberation (`60K tokens / 120s` hard fuse), `PrivacyGate` redaction, automatic `decision`
//!   memory archival, and unbypassable `actor == "human"` L2 decision gate.
//! - **M3**: Post-program Harness² evolution closure (`evolve_program`) bridging cross-unit
//!   digests and signed decisions into `harness_evo::evolve_run` & `memory.rs`.

use crate::engine::RunEngine;
use crate::git;
use crate::harness_evo::{self, EvolveOptions, HarnessTree};
use crate::ir::WorkspacePolicy;
use crate::memory::{self, MemoryCreateInput};
use crate::orchestrator::{BoardMemberSpec, BoardSpawnRequest, DelegateRequest, OrchestratorManager};
use crate::paths::norm_slash;
use crate::privacy::PrivacyGate;
use crate::settings::utc_now_iso;
use crate::store;
use crate::workspace::{canonicalize_best_effort, EffectiveWorkspace, TrustedWorkspaceRoots};
use futures_util::future::join_all;
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

pub const DEFAULT_BOARD_ROLES: &[&str] = &["planner", "coder", "reviewer"];
pub const MAX_BOARD_ROUNDS: usize = 2;
pub const DEFAULT_BOARD_MAX_TOKENS: u64 = 60_000;
pub const DEFAULT_BOARD_TIMEOUT_SEC: u64 = 120;
pub const MAX_UNIT_CONCURRENCY: usize = 4;

// ============================================================================
// Core Data Models
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DiffStats {
    pub added: u64,
    pub deleted: u64,
    pub files: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GateChecksSummary {
    pub status: String,
    pub passed: usize,
    pub total: usize,
    pub rule_hits: usize,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrossUnitAlert {
    pub alert_id: String,
    pub severity: String, // "P0" | "P1" | "P2" | "INFO"
    pub title: String,
    pub detail: String,
    pub unit_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgramRecord {
    pub program_id: String,
    pub title: String,
    pub goal: String,
    pub status: String,
    pub director_provider_id: String,
    pub orchestrator_profile_id: String,
    pub shared_invariants: Vec<String>,
    pub cross_interface_change: bool,
    pub budget_max_tokens: u64,
    pub budget_timeout_sec: u64,
    pub summary: String,
    pub alerts: Vec<CrossUnitAlert>,
    pub created_at: String,
    pub updated_at: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectUnitRecord {
    pub unit_id: String,
    pub program_id: String,
    pub project_id: String,
    pub project_name: String,
    pub workspace_path: String,
    pub access_mode: String, // "readonly" | "worktree" | "writable"
    pub worktree_path: Option<String>,
    pub status: String, // "PENDING" | "RUNNING" | "BLOCKED_L2" | "SUCCEEDED" | "FAILED"
    pub gate_checks: GateChecksSummary,
    pub diff_stats: DiffStats,
    pub pending_gates: i64,
    pub digest_summary: String,
    pub findings: Vec<Value>,
    pub last_run_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskSliceRecord {
    pub slice_id: String,
    pub program_id: String,
    pub unit_id: String,
    pub slice_order: i64,
    pub title: String,
    pub kind: String, // "readonly_audit" | "workflow" | "swarm_board"
    pub workflow_id: Option<String>,
    pub prompt: String,
    pub role: String,
    pub depends_on: Vec<String>,
    pub status: String, // "QUEUED" | "RUNNING" | "WAITING_HUMAN" | "SUCCEEDED" | "FAILED"
    pub run_id: Option<String>,
    pub session_id: Option<String>,
    pub summary: String,
    pub output: Value,
    pub duration_ms: Option<i64>,
    pub created_at: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardPosition {
    pub role: String,
    pub provider_id: String,
    pub stance: String,   // "PROPOSAL" | "AGREE" | "CONCERN" | "COUNTER_PROPOSAL"
    pub severity: String, // "INFO" | "P2" | "P1" | "P0"
    pub option_title: String,
    pub summary: String,
    pub risk_level: String,
    pub rollback_cost: String,
    pub token_estimate: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardRoundEntry {
    pub round: usize,
    pub positions: Vec<BoardPosition>,
    pub fuse_triggered: bool,
    pub fuse_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardOption {
    pub option_id: String,
    pub title: String,
    pub summary: String,
    pub supported_by: Vec<String>,
    pub affected_units: usize,
    pub risk_level: String,
    pub rollback_cost: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoardReviewRecord {
    pub review_id: String,
    pub program_id: String,
    pub topic: String,
    pub trigger_reason: String,
    pub cross_project_interface: bool,
    pub status: String, // "PENDING_HUMAN" | "AUTO_CONSENSUS" | "APPROVED" | "REJECTED"
    pub rounds_run: usize,
    pub token_cost: u64,
    pub duration_ms: u64,
    pub has_p0_conflict: bool,
    pub rounds: Vec<BoardRoundEntry>,
    pub options: Vec<BoardOption>,
    pub recommended_option_id: Option<String>,
    pub selected_option_id: Option<String>,
    pub decision_summary: String,
    pub decided_by: Option<String>,
    pub review_note: String,
    pub memory_id: Option<String>,
    pub created_at: String,
    pub decided_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgramL0Row {
    pub unit_id: String,
    pub project_id: String,
    pub project_name: String,
    pub workspace_path: String,
    pub access_mode: String,
    pub status: String,
    pub slice_progress: String,
    pub succeeded_slices: usize,
    pub total_slices: usize,
    pub gate_checks: GateChecksSummary,
    pub diff_stats: DiffStats,
    pub pending_gates: i64,
    pub digest_summary: String,
    pub collapsed_green: bool,
    pub last_run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgramDetail {
    pub program: ProgramRecord,
    pub units: Vec<ProjectUnitRecord>,
    pub slices: Vec<TaskSliceRecord>,
    pub board_reviews: Vec<BoardReviewRecord>,
    pub l0_matrix: Vec<ProgramL0Row>,
}

// ============================================================================
// Request Inputs
// ============================================================================

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProgramSliceInput {
    pub title: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProgramCreateInput {
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub project_ids: Vec<String>,
    #[serde(default)]
    pub director_provider_id: Option<String>,
    #[serde(default)]
    pub orchestrator_profile_id: Option<String>,
    #[serde(default)]
    pub shared_invariants: Vec<String>,
    #[serde(default)]
    pub cross_interface_change: bool,
    #[serde(default)]
    pub access_mode: Option<String>,
    #[serde(default)]
    pub workflow_id: Option<String>,
    #[serde(default)]
    pub workflow_params: Option<Value>,
    #[serde(default)]
    pub slices: Vec<ProgramSliceInput>,
    #[serde(default)]
    pub budget_max_tokens: Option<u64>,
    #[serde(default)]
    pub budget_timeout_sec: Option<u64>,
    #[serde(skip)]
    pub extra_readonly_roots: Vec<PathBuf>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct DispatchProgramOpts {
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub unit_ids: Vec<String>,
    #[serde(default)]
    pub extra_instruction: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConveneBoardInput {
    pub topic: String,
    #[serde(default)]
    pub context_note: String,
    #[serde(default)]
    pub trigger_reason: Option<String>,
    #[serde(default)]
    pub cross_project_interface: bool,
    #[serde(default)]
    pub force_human_gate: bool,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
}

// ============================================================================
// Helpers: JSON Parsing, Fenced Block Extraction & Token Estimates
// ============================================================================

fn parse_json_or<T: serde::de::DeserializeOwned>(raw: Option<String>, fallback: T) -> T {
    raw.and_then(|s| serde_json::from_str::<T>(&s).ok())
        .unwrap_or(fallback)
}

fn estimate_tokens(text: &str) -> u64 {
    ((text.chars().count() as u64) / 3).max(24)
}

fn extract_fenced_json(reply: &str, tag: &str) -> Option<Value> {
    let pat = format!(r"(?s)```{}\s*\r?\n(.*?)\r?\n```", regex::escape(tag));
    let re = Regex::new(&pat).ok()?;
    let cap = re.captures(reply)?;
    serde_json::from_str::<Value>(cap[1].trim()).ok()
}

fn program_dir(data_dir: &Path, program_id: &str) -> PathBuf {
    data_dir.join("runs").join("programs").join(program_id)
}

fn write_program_json(data_dir: &Path, program_id: &str, filename: &str, val: &Value) {
    let dir = program_dir(data_dir, program_id);
    let _ = fs::create_dir_all(&dir);
    if let Ok(text) = serde_json::to_string_pretty(val) {
        let _ = fs::write(dir.join(filename), text);
    }
}

fn read_program_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProgramRecord> {
    let inv_raw: Option<String> = row.get(6)?;
    let alerts_raw: Option<String> = row.get(11)?;
    Ok(ProgramRecord {
        program_id: row.get(0)?,
        title: row.get(1)?,
        goal: row.get(2)?,
        status: row.get(3)?,
        director_provider_id: row.get(4)?,
        orchestrator_profile_id: row.get(5)?,
        shared_invariants: parse_json_or(inv_raw, Vec::new()),
        cross_interface_change: row.get::<_, i64>(7)? != 0,
        budget_max_tokens: row.get::<_, i64>(8)?.max(1) as u64,
        budget_timeout_sec: row.get::<_, i64>(9)?.max(5) as u64,
        summary: row.get(10)?,
        alerts: parse_json_or(alerts_raw, Vec::new()),
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
        finished_at: row.get(14)?,
    })
}

fn read_unit_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectUnitRecord> {
    let gate_raw: Option<String> = row.get(8)?;
    let diff_raw: Option<String> = row.get(9)?;
    let find_raw: Option<String> = row.get(12)?;
    Ok(ProjectUnitRecord {
        unit_id: row.get(0)?,
        program_id: row.get(1)?,
        project_id: row.get(2)?,
        project_name: row.get(3)?,
        workspace_path: row.get(4)?,
        access_mode: row.get(5)?,
        worktree_path: row.get(6)?,
        status: row.get(7)?,
        gate_checks: parse_json_or(gate_raw, GateChecksSummary::default()),
        diff_stats: parse_json_or(diff_raw, DiffStats::default()),
        pending_gates: row.get(10)?,
        digest_summary: row.get(11)?,
        findings: parse_json_or(find_raw, Vec::new()),
        last_run_id: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

fn read_slice_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskSliceRecord> {
    let deps_raw: Option<String> = row.get(9)?;
    let out_raw: Option<String> = row.get(14)?;
    Ok(TaskSliceRecord {
        slice_id: row.get(0)?,
        program_id: row.get(1)?,
        unit_id: row.get(2)?,
        slice_order: row.get(3)?,
        title: row.get(4)?,
        kind: row.get(5)?,
        workflow_id: row.get(6)?,
        prompt: row.get(7)?,
        role: row.get(8)?,
        depends_on: parse_json_or(deps_raw, Vec::new()),
        status: row.get(10)?,
        run_id: row.get(11)?,
        session_id: row.get(12)?,
        summary: row.get(13)?,
        output: parse_json_or(out_raw, json!({})),
        duration_ms: row.get(15)?,
        created_at: row.get(16)?,
        finished_at: row.get(17)?,
    })
}

fn read_board_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BoardReviewRecord> {
    let rounds_raw: Option<String> = row.get(10)?;
    let opts_raw: Option<String> = row.get(11)?;
    Ok(BoardReviewRecord {
        review_id: row.get(0)?,
        program_id: row.get(1)?,
        topic: row.get(2)?,
        trigger_reason: row.get(3)?,
        cross_project_interface: row.get::<_, i64>(4)? != 0,
        status: row.get(5)?,
        rounds_run: row.get::<_, i64>(6)?.max(0) as usize,
        token_cost: row.get::<_, i64>(7)?.max(0) as u64,
        duration_ms: row.get::<_, i64>(8)?.max(0) as u64,
        has_p0_conflict: row.get::<_, i64>(9)? != 0,
        rounds: parse_json_or(rounds_raw, Vec::new()),
        options: parse_json_or(opts_raw, Vec::new()),
        recommended_option_id: row.get(12)?,
        selected_option_id: row.get(13)?,
        decision_summary: row.get(14)?,
        decided_by: row.get(15)?,
        review_note: row.get(16)?,
        memory_id: row.get(17)?,
        created_at: row.get(18)?,
        decided_at: row.get(19)?,
    })
}

// ============================================================================
// M1: Program CRUD, Per-Unit Workspace Confinement & Narrow-Only Access Clamping
// ============================================================================

pub fn create_program(data_dir: &Path, input: ProgramCreateInput) -> Result<ProgramDetail, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("Program title is required".to_string());
    }
    if input.project_ids.is_empty() {
        return Err("At least one registered project_id is required".to_string());
    }

    let registered = git::load_projects_registry(data_dir);
    let trusted = TrustedWorkspaceRoots::load(data_dir, &input.extra_readonly_roots);

    let mut seen_pids = BTreeSet::new();
    let mut resolved_units: Vec<(String, String, PathBuf, String)> = Vec::new();
    let requested_mode = input
        .access_mode
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "readonly".to_string());

    let now = utc_now_iso();
    let program_id = format!(
        "prog_{}",
        &uuid::Uuid::new_v4().simple().to_string()[..10]
    );
    let pdir = program_dir(data_dir, &program_id);

    for raw_pid in &input.project_ids {
        let pid = raw_pid.trim();
        if pid.is_empty() || !seen_pids.insert(pid.to_string()) {
            continue;
        }
        let proj = registered
            .iter()
            .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(pid))
            .ok_or_else(|| {
                format!(
                    "UNTRUSTED_PROJECT: Project '{}' is not registered in registry/projects.json or local.overrides.json",
                    pid
                )
            })?;
        let raw_path = proj
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("Project '{}' has no valid path", pid))?;
        let path_buf = PathBuf::from(raw_path);
        if !path_buf.is_dir() {
            return Err(format!(
                "Project '{}' directory does not exist: {}",
                pid, raw_path
            ));
        }

        // Strict per-unit EffectiveWorkspace verification (external_bound)
        let canon = canonicalize_best_effort(&path_buf);
        let unit_policy = WorkspacePolicy {
            mode: "external_bound".to_string(),
            workspace_dir_expr: norm_slash(&canon),
            readonly_paths: Vec::new(),
            writable_paths: if requested_mode == "writable" || requested_mode == "worktree" {
                vec![norm_slash(&canon)]
            } else {
                Vec::new()
            },
            deny_paths: vec![
                "runs/".to_string(),
                "runtime.db".to_string(),
                "local.overrides.json".to_string(),
            ],
        };
        let eff_ws = EffectiveWorkspace::resolve(
            data_dir,
            &unit_policy,
            &json!({}),
            &pdir,
            &input.extra_readonly_roots,
        );
        eff_ws.resolve_read(&norm_slash(&canon), false).map_err(|e| {
            format!(
                "UNTRUSTED_WORKSPACE: Project '{}' failed EffectiveWorkspace read confinement: {}",
                pid, e
            )
        })?;

        // Monotonic narrow_only access clamping: external roots remain readonly unless host explicitly trusts writes
        let effective_mode = if (requested_mode == "writable" || requested_mode == "worktree")
            && trusted.is_trusted_write(&canon)
        {
            requested_mode.clone()
        } else {
            "readonly".to_string()
        };

        let pname = proj
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(pid)
            .to_string();
        resolved_units.push((pid.to_string(), pname, canon, effective_mode));
    }

    if resolved_units.is_empty() {
        return Err("No valid project units resolved for program".to_string());
    }

    let director_provider = input
        .director_provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("mock-acp")
        .to_string();
    let orch_profile = input
        .orchestrator_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("single")
        .to_string();
    let max_tokens = input
        .budget_max_tokens
        .unwrap_or(DEFAULT_BOARD_MAX_TOKENS)
        .clamp(10, DEFAULT_BOARD_MAX_TOKENS);
    let timeout_sec = input
        .budget_timeout_sec
        .unwrap_or(DEFAULT_BOARD_TIMEOUT_SEC)
        .clamp(5, DEFAULT_BOARD_TIMEOUT_SEC);

    let conn = store::ensure_runtime_tables(data_dir)?;
    conn.execute(
        "INSERT INTO programs (program_id, title, goal, status, director_provider_id, orchestrator_profile_id, \
         shared_invariants_json, cross_interface_change, budget_max_tokens, budget_timeout_sec, summary, alerts_json, \
         created_at, updated_at, finished_at) \
         VALUES (?1, ?2, ?3, 'PLANNING', ?4, ?5, ?6, ?7, ?8, ?9, '', '[]', ?10, ?10, NULL)",
        rusqlite::params![
            program_id,
            title,
            input.goal.trim(),
            director_provider,
            orch_profile,
            serde_json::to_string(&input.shared_invariants).unwrap_or_else(|_| "[]".to_string()),
            if input.cross_interface_change { 1i64 } else { 0i64 },
            max_tokens as i64,
            timeout_sec as i64,
            now,
        ],
    )
    .map_err(|e| format!("insert program failed: {}", e))?;

    let default_wf_id = input
        .workflow_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    for (pid, pname, canon, eff_mode) in &resolved_units {
        let unit_id = format!(
            "unit_{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        );
        conn.execute(
            "INSERT INTO program_units (unit_id, program_id, project_id, project_name, workspace_path, \
             access_mode, worktree_path, status, gate_checks_json, diff_stats_json, pending_gates, \
             digest_summary, findings_json, last_run_id, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, 'PENDING', '{}', '{\"added\":0,\"deleted\":0,\"files\":0}', 0, '', '[]', NULL, ?7, ?7)",
            rusqlite::params![
                unit_id,
                program_id,
                pid,
                pname,
                norm_slash(canon),
                eff_mode,
                now,
            ],
        )
        .map_err(|e| format!("insert program_unit failed: {}", e))?;

        let slices_to_seed: Vec<ProgramSliceInput> = if !input.slices.is_empty() {
            input.slices.clone()
        } else if let Some(ref wfid) = default_wf_id {
            vec![ProgramSliceInput {
                title: format!("执行工作流 · {}", wfid),
                kind: Some("workflow".to_string()),
                workflow_id: Some(wfid.clone()),
                prompt: Some(input.goal.clone()),
                role: Some("researcher".to_string()),
                params: input.workflow_params.clone(),
            }]
        } else {
            vec![ProgramSliceInput {
                title: format!("只读工程基线勘察 · {}", pname),
                kind: Some("readonly_audit".to_string()),
                workflow_id: None,
                prompt: Some(if input.goal.trim().is_empty() {
                    format!("对子项目 {} 执行只读目录与基线约定勘察。", pname)
                } else {
                    input.goal.trim().to_string()
                }),
                role: Some("researcher".to_string()),
                params: None,
            }]
        };

        for (idx, sl) in slices_to_seed.iter().enumerate() {
            let slice_id = format!(
                "slc_{}",
                &uuid::Uuid::new_v4().simple().to_string()[..8]
            );
            let kind = sl
                .kind
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(if sl.workflow_id.is_some() {
                    "workflow"
                } else {
                    "readonly_audit"
                });
            let init_out = sl
                .params
                .as_ref()
                .map(|p| json!({ "workflow_params": p }))
                .unwrap_or_else(|| json!({}));
            conn.execute(
                "INSERT INTO program_slices (slice_id, program_id, unit_id, slice_order, title, kind, \
                 workflow_id, prompt, role, depends_on_json, status, run_id, session_id, summary, \
                 output_json, duration_ms, created_at, finished_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '[]', 'QUEUED', NULL, NULL, '', ?10, NULL, ?11, NULL)",
                rusqlite::params![
                    slice_id,
                    program_id,
                    unit_id,
                    idx as i64,
                    sl.title.trim(),
                    kind,
                    sl.workflow_id,
                    sl.prompt.as_deref().unwrap_or(""),
                    sl.role.as_deref().unwrap_or("researcher"),
                    serde_json::to_string(&init_out).unwrap_or_else(|_| "{}".to_string()),
                    now,
                ],
            )
            .map_err(|e| format!("insert program_slice failed: {}", e))?;
        }
    }

    let detail = get_program_detail(data_dir, &program_id)?
        .ok_or_else(|| "Failed to load newly created program".to_string())?;
    write_program_json(
        data_dir,
        &program_id,
        "manifest.json",
        &serde_json::to_value(&detail).unwrap_or_else(|_| json!({})),
    );
    Ok(detail)
}

pub fn list_programs(data_dir: &Path, limit: usize) -> Result<Vec<Value>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = store::open_readonly_db(&db_path)?;
    let lim = limit.clamp(1, 200) as i64;
    let mut stmt = match conn.prepare(
        "SELECT p.program_id, p.title, p.goal, p.status, p.director_provider_id, p.orchestrator_profile_id, \
         p.shared_invariants_json, p.cross_interface_change, p.budget_max_tokens, p.budget_timeout_sec, \
         p.summary, p.alerts_json, p.created_at, p.updated_at, p.finished_at, \
         (SELECT COUNT(*) FROM program_units u WHERE u.program_id = p.program_id) AS total_units, \
         (SELECT COUNT(*) FROM program_units u WHERE u.program_id = p.program_id AND u.status = 'SUCCEEDED') AS succeeded_units, \
         (SELECT COUNT(*) FROM program_units u WHERE u.program_id = p.program_id AND u.status = 'BLOCKED_L2') AS blocked_units, \
         (SELECT COUNT(*) FROM program_units u WHERE u.program_id = p.program_id AND u.status = 'FAILED') AS failed_units, \
         (SELECT COUNT(*) FROM program_board_reviews b WHERE b.program_id = p.program_id AND b.status = 'PENDING_HUMAN') AS pending_boards \
         FROM programs p ORDER BY p.updated_at DESC LIMIT ?1",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };

    let rows = stmt
        .query_map([lim], |row| {
            let prog = read_program_row(row)?;
            let total_units: i64 = row.get(15)?;
            let succeeded_units: i64 = row.get(16)?;
            let blocked_units: i64 = row.get(17)?;
            let failed_units: i64 = row.get(18)?;
            let pending_boards: i64 = row.get(19)?;
            Ok(json!({
                "program_id": prog.program_id,
                "title": prog.title,
                "goal": prog.goal,
                "status": prog.status,
                "director_provider_id": prog.director_provider_id,
                "orchestrator_profile_id": prog.orchestrator_profile_id,
                "cross_interface_change": prog.cross_interface_change,
                "summary": prog.summary,
                "alert_count": prog.alerts.len(),
                "total_units": total_units,
                "succeeded_units": succeeded_units,
                "blocked_units": blocked_units,
                "failed_units": failed_units,
                "pending_board_reviews": pending_boards,
                "created_at": prog.created_at,
                "updated_at": prog.updated_at,
                "finished_at": prog.finished_at,
            }))
        })
        .map_err(|e| format!("query programs failed: {}", e))?;

    Ok(rows.flatten().collect())
}

pub fn get_program_detail(data_dir: &Path, program_id: &str) -> Result<Option<ProgramDetail>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = store::open_readonly_db(&db_path)?;
    let Some(program) = conn
        .query_row(
            "SELECT program_id, title, goal, status, director_provider_id, orchestrator_profile_id, \
             shared_invariants_json, cross_interface_change, budget_max_tokens, budget_timeout_sec, \
             summary, alerts_json, created_at, updated_at, finished_at \
             FROM programs WHERE program_id = ?1",
            [program_id],
            read_program_row,
        )
        .optional()
        .map_err(|e| format!("query program failed: {}", e))?
    else {
        return Ok(None);
    };

    let units: Vec<ProjectUnitRecord> = conn
        .prepare(
            "SELECT unit_id, program_id, project_id, project_name, workspace_path, access_mode, \
             worktree_path, status, gate_checks_json, diff_stats_json, pending_gates, digest_summary, \
             findings_json, last_run_id, created_at, updated_at \
             FROM program_units WHERE program_id = ?1 ORDER BY created_at ASC",
        )
        .map_err(|e| format!("prepare units failed: {}", e))?
        .query_map([program_id], read_unit_row)
        .map_err(|e| format!("query units failed: {}", e))?
        .flatten()
        .collect();

    let slices: Vec<TaskSliceRecord> = conn
        .prepare(
            "SELECT slice_id, program_id, unit_id, slice_order, title, kind, workflow_id, prompt, role, \
             depends_on_json, status, run_id, session_id, summary, output_json, duration_ms, created_at, finished_at \
             FROM program_slices WHERE program_id = ?1 ORDER BY unit_id ASC, slice_order ASC",
        )
        .map_err(|e| format!("prepare slices failed: {}", e))?
        .query_map([program_id], read_slice_row)
        .map_err(|e| format!("query slices failed: {}", e))?
        .flatten()
        .collect();

    let board_reviews: Vec<BoardReviewRecord> = conn
        .prepare(
            "SELECT review_id, program_id, topic, trigger_reason, cross_project_interface, status, \
             rounds_run, token_cost, duration_ms, has_p0_conflict, rounds_json, options_json, \
             recommended_option_id, selected_option_id, decision_summary, decided_by, review_note, \
             memory_id, created_at, decided_at \
             FROM program_board_reviews WHERE program_id = ?1 ORDER BY created_at DESC",
        )
        .map_err(|e| format!("prepare board reviews failed: {}", e))?
        .query_map([program_id], read_board_row)
        .map_err(|e| format!("query board reviews failed: {}", e))?
        .flatten()
        .collect();

    let alert_unit_ids: BTreeSet<String> = program
        .alerts
        .iter()
        .flat_map(|a| a.unit_ids.iter().cloned())
        .collect();

    let l0_matrix: Vec<ProgramL0Row> = units
        .iter()
        .map(|u| {
            let u_slices: Vec<&TaskSliceRecord> =
                slices.iter().filter(|s| s.unit_id == u.unit_id).collect();
            let total = u_slices.len();
            let succeeded = u_slices
                .iter()
                .filter(|s| s.status == "SUCCEEDED")
                .count();
            let has_warn_finding = u.findings.iter().any(|f| {
                let sev = f
                    .get("severity")
                    .and_then(|v| v.as_str())
                    .unwrap_or("INFO")
                    .to_ascii_uppercase();
                sev == "P0" || sev == "P1"
            });
            let collapsed_green = u.status == "SUCCEEDED"
                && total > 0
                && succeeded == total
                && u.pending_gates == 0
                && !alert_unit_ids.contains(&u.unit_id)
                && !has_warn_finding;
            ProgramL0Row {
                unit_id: u.unit_id.clone(),
                project_id: u.project_id.clone(),
                project_name: u.project_name.clone(),
                workspace_path: u.workspace_path.clone(),
                access_mode: u.access_mode.clone(),
                status: u.status.clone(),
                slice_progress: format!("{}/{}", succeeded, total),
                succeeded_slices: succeeded,
                total_slices: total,
                gate_checks: u.gate_checks.clone(),
                diff_stats: u.diff_stats.clone(),
                pending_gates: u.pending_gates,
                digest_summary: u.digest_summary.clone(),
                collapsed_green,
                last_run_id: u.last_run_id.clone(),
            }
        })
        .collect();

    Ok(Some(ProgramDetail {
        program,
        units,
        slices,
        board_reviews,
        l0_matrix,
    }))
}

pub fn delete_program(data_dir: &Path, program_id: &str) -> Result<bool, String> {
    let conn = store::ensure_runtime_tables(data_dir)?;
    let affected = conn
        .execute("DELETE FROM programs WHERE program_id = ?1", [program_id])
        .map_err(|e| format!("delete program failed: {}", e))?;
    if affected > 0 {
        let _ = fs::remove_dir_all(program_dir(data_dir, program_id));
    }
    Ok(affected > 0)
}

// ============================================================================
// M1: Director Bounded Fan-Out Dispatch & Cross-Unit Consistency Reconciliation
// ============================================================================

fn scan_readonly_workspace_baseline(dir: &Path) -> (usize, Vec<String>) {
    let mut file_count = 0usize;
    let mut top_entries = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten().take(40) {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') && name != ".gitignore" {
                continue;
            }
            if top_entries.len() < 12 {
                top_entries.push(name);
            }
            if entry.path().is_file() {
                file_count += 1;
            } else if entry.path().is_dir() {
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    file_count += sub.flatten().take(40).count();
                }
            }
        }
    }
    top_entries.sort();
    (file_count, top_entries)
}

fn recall_sanitized_decision_memories(data_dir: &Path, privacy: &PrivacyGate) -> String {
    let Ok(val) = memory::list_memories(data_dir, None, None, Some("decision"), false, 6) else {
        return String::new();
    };
    let Some(arr) = val.get("memories").and_then(|v| v.as_array()) else {
        return String::new();
    };
    let lines: Vec<String> = arr
        .iter()
        .filter_map(|m| {
            let t = m.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let c = m.get("content").and_then(|v| v.as_str()).unwrap_or("");
            if t.is_empty() && c.is_empty() {
                None
            } else {
                Some(format!("- {}: {}", t, c.chars().take(160).collect::<String>()))
            }
        })
        .collect();
    if lines.is_empty() {
        String::new()
    } else {
        privacy.sanitize_text(&lines.join("\n"))
    }
}

pub async fn dispatch_program(
    engine: &Arc<RunEngine>,
    orchestrator: &Arc<OrchestratorManager>,
    program_id: &str,
    opts: DispatchProgramOpts,
) -> Result<ProgramDetail, String> {
    let data_dir = engine.data_dir.clone();
    let detail = get_program_detail(&data_dir, program_id)?
        .ok_or_else(|| format!("NOT_FOUND: Program '{}' not found", program_id))?;

    // Hard L2 guard: block dispatch while an unsigned Board Review is pending human approval
    if detail
        .board_reviews
        .iter()
        .any(|b| b.status == "PENDING_HUMAN")
    {
        return Err(
            "WAITING_HUMAN: Program has pending L2 Board Review awaiting human sign-off before dispatching"
                .to_string(),
        );
    }

    let now = utc_now_iso();
    {
        let conn = store::ensure_runtime_tables(&data_dir)?;
        let _ = conn.execute(
            "UPDATE programs SET status = 'EXECUTING', updated_at = ?1 WHERE program_id = ?2",
            rusqlite::params![now, program_id],
        );
    }

    let privacy = PrivacyGate::from_data_dir(&data_dir);
    let prior_decisions = recall_sanitized_decision_memories(&data_dir, &privacy);
    let target_unit_filter: BTreeSet<String> = opts.unit_ids.into_iter().collect();
    let default_provider = opts
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&detail.program.director_provider_id)
        .to_string();
    let shared_invariants_text = privacy.sanitize_text(&detail.program.shared_invariants.join("; "));
    let sanitized_goal = privacy.sanitize_text(&detail.program.goal);
    let sanitized_extra = opts
        .extra_instruction
        .as_deref()
        .map(|s| privacy.sanitize_text(s))
        .unwrap_or_default();

    let sem = Arc::new(Semaphore::new(MAX_UNIT_CONCURRENCY));
    let unit_futs = detail.units.iter().map(|unit| {
        let unit = unit.clone();
        let unit_slices: Vec<TaskSliceRecord> = detail
            .slices
            .iter()
            .filter(|s| s.unit_id == unit.unit_id)
            .cloned()
            .collect();
        let should_run = target_unit_filter.is_empty() || target_unit_filter.contains(&unit.unit_id);
        let sem = Arc::clone(&sem);
        let engine = Arc::clone(engine);
        let orchestrator = Arc::clone(orchestrator);
        let data_dir = data_dir.clone();
        let default_provider = default_provider.clone();
        let orch_profile_id = detail.program.orchestrator_profile_id.clone();
        let program_id_owned = program_id.to_string();
        let shared_invariants_text = shared_invariants_text.clone();
        let sanitized_goal = sanitized_goal.clone();
        let sanitized_extra = sanitized_extra.clone();
        let prior_decisions = prior_decisions.clone();

        async move {
            if !should_run {
                return;
            }
            let _permit = sem.acquire_owned().await.ok();
            let u_start = utc_now_iso();
            if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                let _ = conn.execute(
                    "UPDATE program_units SET status = 'RUNNING', updated_at = ?1 WHERE unit_id = ?2",
                    rusqlite::params![u_start, unit.unit_id],
                );
            }

            // Collect read-only git diff stats without modifying the external project
            let mut diff_stats = match git::list_diff_files(&data_dir, &unit.project_id, unit.worktree_path.as_deref()).await {
                Ok(val) => {
                    let files = val
                        .get("files")
                        .and_then(|v| v.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    let added = val.get("total_added").and_then(|v| v.as_u64()).unwrap_or(0);
                    let deleted = val.get("total_deleted").and_then(|v| v.as_u64()).unwrap_or(0);
                    DiffStats { added, deleted, files }
                }
                Err(_) => DiffStats::default(),
            };
            let mut effective_unit_wt = unit.worktree_path.clone();

            let ws_path = PathBuf::from(&unit.workspace_path);
            let (scanned_files, top_entries) = scan_readonly_workspace_baseline(&ws_path);

            let mut unit_findings: Vec<Value> = Vec::new();
            let mut digest_parts: Vec<String> = Vec::new();
            let mut pending_gates: i64 = 0;
            let mut any_failed = false;
            let mut last_run_id = unit.last_run_id.clone();
            let mut gate_checks = GateChecksSummary {
                status: "PASSED".to_string(),
                passed: 0,
                total: unit_slices.len(),
                rule_hits: 0,
                detail: format!("基线扫描 {} 项", scanned_files),
            };

            for slice in unit_slices {
                let st0 = Instant::now();
                if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                    let _ = conn.execute(
                        "UPDATE program_slices SET status = 'RUNNING' WHERE slice_id = ?1",
                        [&slice.slice_id],
                    );
                }

                if slice.kind == "workflow" {
                    if let Some(ref wf_id) = slice.workflow_id {
                        let mut params = slice
                            .output
                            .get("workflow_params")
                            .and_then(|v| v.as_object())
                            .cloned()
                            .unwrap_or_default();
                        params
                            .entry("workspace_dir".to_string())
                            .or_insert_with(|| json!(unit.workspace_path));
                        params
                            .entry("project_dir".to_string())
                            .or_insert_with(|| json!(unit.workspace_path));

                        match engine
                            .start_and_execute(wf_id, Some(Value::Object(params)), "program_director")
                            .await
                        {
                            Ok(run) => {
                                let dur = st0.elapsed().as_millis() as i64;
                                let ai_view = engine.build_ai_view(&run);
                                last_run_id = Some(run.run_id.clone());
                                let s_status = match run.status.as_str() {
                                    "SUCCEEDED" => {
                                        gate_checks.passed += 1;
                                        "SUCCEEDED"
                                    }
                                    "WAITING_HUMAN" => {
                                        pending_gates += 1;
                                        "WAITING_HUMAN"
                                    }
                                    _ => {
                                        any_failed = true;
                                        "FAILED"
                                    }
                                };
                                let sum = if run.summary.trim().is_empty() {
                                    format!("工作流 {} 执行状态：{}", wf_id, run.status)
                                } else {
                                    run.summary.clone()
                                };
                                digest_parts.push(sum.clone());
                                if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                                    let _ = conn.execute(
                                        "UPDATE program_slices SET status = ?1, run_id = ?2, summary = ?3, \
                                         output_json = ?4, duration_ms = ?5, finished_at = ?6 WHERE slice_id = ?7",
                                        rusqlite::params![
                                            s_status,
                                            run.run_id,
                                            sum,
                                            serde_json::to_string(&ai_view).unwrap_or_else(|_| "{}".to_string()),
                                            dur,
                                            utc_now_iso(),
                                            slice.slice_id,
                                        ],
                                    );
                                }
                            }
                            Err(err) => {
                                any_failed = true;
                                let dur = st0.elapsed().as_millis() as i64;
                                let msg = format!("工作流执行失败：{}", err.message);
                                digest_parts.push(msg.clone());
                                unit_findings.push(json!({
                                    "severity": "P1",
                                    "item": format!("切片失败 · {}", slice.title),
                                    "detail": msg,
                                }));
                                if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                                    let _ = conn.execute(
                                        "UPDATE program_slices SET status = 'FAILED', summary = ?1, \
                                         duration_ms = ?2, finished_at = ?3 WHERE slice_id = ?4",
                                        rusqlite::params![msg, dur, utc_now_iso(), slice.slice_id],
                                    );
                                }
                            }
                        }
                        continue;
                    }
                }

                if slice.kind == "swarm_board" {
                    // Hard boundary (§5): intra-unit swarm_board execution requires worktree/writable authorization
                    if !matches!(unit.access_mode.as_str(), "worktree" | "writable") {
                        any_failed = true;
                        let dur = st0.elapsed().as_millis() as i64;
                        let msg = format!(
                            "PERMISSION_DENIED: swarm_board 施工切片仅允许在已获隔离工作树授权 (worktree/writable) 的子项目中执行，当前子项目权限为 {}。",
                            unit.access_mode
                        );
                        digest_parts.push(msg.clone());
                        unit_findings.push(json!({
                            "severity": "P1",
                            "item": format!("切片拦截 · {}", slice.title),
                            "detail": msg,
                        }));
                        if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                            let _ = conn.execute(
                                "UPDATE program_slices SET status = 'FAILED', summary = ?1, \
                                 duration_ms = ?2, finished_at = ?3 WHERE slice_id = ?4",
                                rusqlite::params![msg, dur, utc_now_iso(), slice.slice_id],
                            );
                        }
                        continue;
                    }

                    // Ensure unit-scoped isolated worktree when access_mode == "worktree"
                    let mut unit_exec_cwd = effective_unit_wt
                        .clone()
                        .unwrap_or_else(|| unit.workspace_path.clone());
                    if unit.access_mode == "worktree" && effective_unit_wt.is_none() {
                        let wt_tag = format!(
                            "prog-{}-{}",
                            &program_id_owned[program_id_owned.len().saturating_sub(6)..],
                            &unit.unit_id[unit.unit_id.len().saturating_sub(6)..]
                        );
                        match git::create_worktree(&data_dir, &unit.project_id, &wt_tag, None).await {
                            Ok(wt_res) => {
                                if let Some(p) = wt_res.get("path").and_then(|v| v.as_str()) {
                                    effective_unit_wt = Some(p.to_string());
                                    unit_exec_cwd = p.to_string();
                                    if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                                        let _ = conn.execute(
                                            "UPDATE program_units SET worktree_path = ?1, updated_at = ?2 WHERE unit_id = ?3",
                                            rusqlite::params![p, utc_now_iso(), unit.unit_id],
                                        );
                                    }
                                }
                            }
                            Err(err) => {
                                any_failed = true;
                                let dur = st0.elapsed().as_millis() as i64;
                                let msg = format!(
                                    "WORKTREE_REQUIRED: 子项目 {} 处于 worktree 模式但创建隔离工作树失败，已拒绝回落写主目录：{}",
                                    unit.project_name, err.message
                                );
                                digest_parts.push(msg.clone());
                                unit_findings.push(json!({
                                    "severity": "P1",
                                    "item": format!("工作树隔离失败 · {}", slice.title),
                                    "detail": msg,
                                }));
                                if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                                    let _ = conn.execute(
                                        "UPDATE program_slices SET status = 'FAILED', summary = ?1, \
                                         duration_ms = ?2, finished_at = ?3 WHERE slice_id = ?4",
                                        rusqlite::params![msg, dur, utc_now_iso(), slice.slice_id],
                                    );
                                }
                                continue;
                            }
                        }
                    }

                    let p_gate = PrivacyGate::from_data_dir(&data_dir);
                    let scope_id = format!("prog:{}:{}", program_id_owned, slice.slice_id);
                    let raw_brief = format!(
                        "【多工程专项子项目蜂群施工】严格限定在当前子项目目录内完成任务，严禁越界读写其他工程目录。\n\
                         PROJECT_ID = {}\n\
                         PROJECT_NAME = {}\n\
                         ACCESS_MODE = {}\n\
                         PROGRAM_GOAL = {}\n\
                         SHARED_INVARIANTS = {}\n\
                         PRIOR_DECISIONS = {}\n\
                         SLICE_TASK = {}\n\
                         EXTRA_INSTRUCTION = {}",
                        unit.project_id,
                        unit.project_name,
                        unit.access_mode,
                        sanitized_goal,
                        shared_invariants_text,
                        prior_decisions,
                        slice.prompt,
                        sanitized_extra,
                    );
                    let safe_brief = p_gate.redact_with_limit(&raw_brief, 4800);

                    let custom_members: Vec<BoardMemberSpec> = slice
                        .output
                        .get("workflow_params")
                        .and_then(|v| v.get("members"))
                        .and_then(|v| serde_json::from_value::<Vec<BoardMemberSpec>>(v.clone()).ok())
                        .unwrap_or_default();
                    let members = if !custom_members.is_empty() {
                        custom_members
                    } else {
                        vec![
                            BoardMemberSpec {
                                name: Some("worker".to_string()),
                                role: Some("coder".to_string()),
                                provider_id: Some(default_provider.clone()),
                                supervision_mode: Some("dev".to_string()),
                                permission_policy: Some("auto_workspace_edit".to_string()),
                                isolate_worktree: Some(false),
                                ..Default::default()
                            },
                            BoardMemberSpec {
                                name: Some("verifier".to_string()),
                                role: Some("verifier".to_string()),
                                provider_id: Some(default_provider.clone()),
                                supervision_mode: Some("triage".to_string()),
                                permission_policy: Some("auto_wf_read".to_string()),
                                isolate_worktree: Some(false),
                                ..Default::default()
                            },
                        ]
                    };

                    let spawn_res = orchestrator
                        .spawn_swarm_board(BoardSpawnRequest {
                            scope_id: Some(scope_id.clone()),
                            title: Some(format!("{} · {}", unit.project_name, slice.title)),
                            brief: safe_brief,
                            parent_session_id: None,
                            profile_id: Some(orch_profile_id.clone()),
                            cwd: Some(unit_exec_cwd.clone()),
                            project_id: Some(unit.project_id.clone()),
                            members,
                            policy: None,
                            pre_approved: true,
                            wait_for_idle_sec: Some(45.0),
                            force_supervision_mode: Some("dev".to_string()),
                            force_permission_policy: Some("auto_workspace_edit".to_string()),
                        })
                        .await;

                    let dur = st0.elapsed().as_millis() as i64;
                    match spawn_res {
                        Ok(val) => {
                            let _ = orchestrator
                                .control_swarm_board(&scope_id, None, "close_board")
                                .await;
                            let board = orchestrator.read_swarm_board(&scope_id, 0, 200, None);
                            let msg_count = board
                                .get("total_messages")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            let wakeups = board
                                .get("wakeups_used")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            let member_cnt = board
                                .get("members")
                                .and_then(|v| v.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                            let last_verdict = board
                                .get("messages")
                                .and_then(|v| v.as_array())
                                .and_then(|arr| {
                                    arr.iter()
                                        .rev()
                                        .find(|m| {
                                            matches!(
                                                m.get("kind").and_then(|s| s.as_str()),
                                                Some("verdict") | Some("update")
                                            )
                                        })
                                        .and_then(|m| m.get("body").and_then(|b| b.as_str()))
                                })
                                .unwrap_or("")
                                .chars()
                                .take(220)
                                .collect::<String>();

                            // Refresh unit git diff stats after worktree swarm execution
                            if let Ok(dval) = git::list_diff_files(
                                &data_dir,
                                &unit.project_id,
                                effective_unit_wt.as_deref(),
                            )
                            .await
                            {
                                diff_stats = DiffStats {
                                    files: dval.get("files").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                                    added: dval.get("total_added").and_then(|v| v.as_u64()).unwrap_or(0),
                                    deleted: dval.get("total_deleted").and_then(|v| v.as_u64()).unwrap_or(0),
                                };
                            }

                            let sum = if last_verdict.is_empty() {
                                format!(
                                    "异构蜂群施工完成（{} 成员 · {} 条留言 · {} 次唤醒）",
                                    member_cnt, msg_count, wakeups
                                )
                            } else {
                                format!(
                                    "异构蜂群施工完成（{} 成员 / {} 唤醒）：{}",
                                    member_cnt, wakeups, last_verdict
                                )
                            };
                            gate_checks.passed += 1;
                            digest_parts.push(sum.clone());
                            let mut out_val = json!({
                                "board_scope_id": scope_id,
                                "member_count": member_cnt,
                                "message_count": msg_count,
                                "wakeups_used": wakeups,
                                "approval_mode": val.get("approval_mode").cloned().unwrap_or(Value::Null),
                                "summary": sum,
                            });
                            if let (Some(out_obj), Some(wf_params)) = (
                                out_val.as_object_mut(),
                                slice.output.get("workflow_params").cloned(),
                            ) {
                                out_obj.insert("workflow_params".to_string(), wf_params);
                            }
                            if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                                let _ = conn.execute(
                                    "UPDATE program_slices SET status = 'SUCCEEDED', summary = ?1, \
                                     output_json = ?2, duration_ms = ?3, finished_at = ?4 WHERE slice_id = ?5",
                                    rusqlite::params![
                                        sum,
                                        serde_json::to_string(&out_val).unwrap_or_else(|_| "{}".to_string()),
                                        dur,
                                        utc_now_iso(),
                                        slice.slice_id,
                                    ],
                                );
                            }
                        }
                        Err(err) => {
                            any_failed = true;
                            let msg = format!("异构蜂群施工失败：{}", err.message);
                            digest_parts.push(msg.clone());
                            unit_findings.push(json!({
                                "severity": "P1",
                                "item": format!("蜂群切片失败 · {}", slice.title),
                                "detail": msg,
                            }));
                            if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                                let _ = conn.execute(
                                    "UPDATE program_slices SET status = 'FAILED', summary = ?1, \
                                     duration_ms = ?2, finished_at = ?3 WHERE slice_id = ?4",
                                    rusqlite::params![msg, dur, utc_now_iso(), slice.slice_id],
                                );
                            }
                        }
                    }
                    continue;
                }

                // Default: strictly read-only (`triage`) ACP scout delegation via Orchestrator
                let p_gate = PrivacyGate::from_data_dir(&data_dir);
                let raw_prompt = format!(
                    "你是多工程专项总办统筹派出的只读子项目勘察员（严禁修改源码，仅输出结构化简报）。\n\
                     PROJECT_ID = {}\n\
                     PROJECT_NAME = {}\n\
                     ACCESS_MODE = {}\n\
                     TOP_ENTRIES = {:?}\n\
                     SCANNED_FILES = {}\n\
                     GIT_DIFF = +{} / -{} ({} files)\n\
                     PROGRAM_GOAL = {}\n\
                     SHARED_INVARIANTS = {}\n\
                     PRIOR_DECISIONS = {}\n\
                     SLICE_TASK = {}\n\
                     EXTRA_INSTRUCTION = {}\n\n\
                     请输出包含 JSON 的 ```wf_unit_digest``` 代码块（字段：summary, findings[], risk）。",
                    unit.project_id,
                    unit.project_name,
                    unit.access_mode,
                    top_entries,
                    scanned_files,
                    diff_stats.added,
                    diff_stats.deleted,
                    diff_stats.files,
                    sanitized_goal,
                    shared_invariants_text,
                    prior_decisions,
                    slice.prompt,
                    sanitized_extra,
                );
                let safe_prompt = p_gate.redact_with_limit(&raw_prompt, 4800);

                // Director always narrows child scout sessions to strictly read-only `triage` + `auto_wf_read`
                let dlg_res = orchestrator
                    .delegate(DelegateRequest {
                        prompt: safe_prompt,
                        parent_session_id: None,
                        role: Some(slice.role.clone()),
                        group_id: None,
                        provider_id: Some(default_provider.clone()),
                        model: None,
                        effort: None,
                        supervision_mode: Some("triage".to_string()),
                        permission_policy: Some("auto_wf_read".to_string()),
                        cwd: Some(unit.workspace_path.clone()),
                        project_id: Some(unit.project_id.clone()),
                        inherit_memory: false,
                        warm_pool: None,
                        timeout_sec: 45.0,
                        ..Default::default()
                    })
                    .await;

                let dur = st0.elapsed().as_millis() as i64;
                match dlg_res {
                    Ok(v) if v.get("ok").and_then(|b| b.as_bool()).unwrap_or(false) => {
                        let reply = v
                            .get("reply_text")
                            .and_then(|s| s.as_str())
                            .unwrap_or("");
                        let sub_sid = v
                            .get("sub_session_id")
                            .and_then(|s| s.as_str())
                            .map(String::from);
                        let parsed = extract_fenced_json(reply, "wf_unit_digest");
                        let sum = parsed
                            .as_ref()
                            .and_then(|d| d.get("summary").and_then(|s| s.as_str()))
                            .map(String::from)
                            .unwrap_or_else(|| {
                                let t = reply.trim();
                                if t.is_empty() {
                                    format!("只读勘察完成（{} 项文件）", scanned_files)
                                } else {
                                    t.chars().take(240).collect()
                                }
                            });
                        if let Some(arr) = parsed
                            .as_ref()
                            .and_then(|d| d.get("findings").and_then(|f| f.as_array()))
                        {
                            for f in arr {
                                unit_findings.push(f.clone());
                            }
                        }
                        gate_checks.passed += 1;
                        digest_parts.push(sum.clone());
                        let out_val = parsed.unwrap_or_else(|| json!({ "reply_preview": sum }));
                        if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                            let _ = conn.execute(
                                "UPDATE program_slices SET status = 'SUCCEEDED', session_id = ?1, summary = ?2, \
                                 output_json = ?3, duration_ms = ?4, finished_at = ?5 WHERE slice_id = ?6",
                                rusqlite::params![
                                    sub_sid,
                                    sum,
                                    serde_json::to_string(&out_val).unwrap_or_else(|_| "{}".to_string()),
                                    dur,
                                    utc_now_iso(),
                                    slice.slice_id,
                                ],
                            );
                        }
                    }
                    Ok(v) => {
                        any_failed = true;
                        let err_msg = v
                            .get("error")
                            .and_then(|s| s.as_str())
                            .unwrap_or("子任务委派失败")
                            .to_string();
                        digest_parts.push(err_msg.clone());
                        unit_findings.push(json!({
                            "severity": "P1",
                            "item": "勘察委派失败",
                            "detail": err_msg,
                        }));
                        if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                            let _ = conn.execute(
                                "UPDATE program_slices SET status = 'FAILED', summary = ?1, \
                                 duration_ms = ?2, finished_at = ?3 WHERE slice_id = ?4",
                                rusqlite::params![err_msg, dur, utc_now_iso(), slice.slice_id],
                            );
                        }
                    }
                    Err(e) => {
                        any_failed = true;
                        digest_parts.push(e.message.clone());
                        if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                            let _ = conn.execute(
                                "UPDATE program_slices SET status = 'FAILED', summary = ?1, \
                                 duration_ms = ?2, finished_at = ?3 WHERE slice_id = ?4",
                                rusqlite::params![e.message, dur, utc_now_iso(), slice.slice_id],
                            );
                        }
                    }
                }
            }

            let final_unit_status = if pending_gates > 0 {
                gate_checks.status = "WAITING_HUMAN".to_string();
                "BLOCKED_L2"
            } else if any_failed {
                gate_checks.status = "FAILED".to_string();
                "FAILED"
            } else {
                gate_checks.status = "PASSED".to_string();
                "SUCCEEDED"
            };
            gate_checks.detail = format!(
                "{}/{} 切片通过 · 扫描 {} 文件",
                gate_checks.passed, gate_checks.total, scanned_files
            );
            let digest_summary = digest_parts.join(" | ");
            if let Ok(conn) = store::ensure_runtime_tables(&data_dir) {
                let _ = conn.execute(
                    "UPDATE program_units SET status = ?1, gate_checks_json = ?2, diff_stats_json = ?3, \
                     pending_gates = ?4, digest_summary = ?5, findings_json = ?6, last_run_id = ?7, \
                     updated_at = ?8 WHERE unit_id = ?9",
                    rusqlite::params![
                        final_unit_status,
                        serde_json::to_string(&gate_checks).unwrap_or_else(|_| "{}".to_string()),
                        serde_json::to_string(&diff_stats).unwrap_or_else(|_| "{}".to_string()),
                        pending_gates,
                        digest_summary,
                        serde_json::to_string(&unit_findings).unwrap_or_else(|_| "[]".to_string()),
                        last_run_id,
                        utc_now_iso(),
                        unit.unit_id,
                    ],
                );
            }
        }
    });

    join_all(unit_futs).await;

    // Cross-unit consistency reconciliation
    let refreshed = get_program_detail(&data_dir, program_id)?
        .ok_or_else(|| format!("NOT_FOUND: Program '{}' not found", program_id))?;
    let alerts = reconcile_cross_unit_consistency(&refreshed.program, &refreshed.units);

    let total_units = refreshed.units.len();
    let ok_units = refreshed
        .units
        .iter()
        .filter(|u| u.status == "SUCCEEDED")
        .count();
    let blocked_units = refreshed
        .units
        .iter()
        .filter(|u| u.status == "BLOCKED_L2")
        .count();
    let failed_units = refreshed
        .units
        .iter()
        .filter(|u| u.status == "FAILED")
        .count();

    let next_status = if blocked_units > 0 {
        "WAITING_HUMAN"
    } else if failed_units > 0 {
        "FAILED"
    } else if !alerts.is_empty() || refreshed.program.cross_interface_change {
        "REVIEW_READY"
    } else {
        "DONE"
    };

    let summary = format!(
        "总办统筹完成：{}/{} 子项目通过{}，对账告警 {} 项。",
        ok_units,
        total_units,
        if blocked_units > 0 {
            format!("，{} 项挂起等待 L2 人工签批", blocked_units)
        } else {
            String::new()
        },
        alerts.len()
    );
    let done_at = if next_status == "DONE" {
        Some(utc_now_iso())
    } else {
        None
    };
    {
        let conn = store::ensure_runtime_tables(&data_dir)?;
        let _ = conn.execute(
            "UPDATE programs SET status = ?1, summary = ?2, alerts_json = ?3, updated_at = ?4, finished_at = ?5 \
             WHERE program_id = ?6",
            rusqlite::params![
                next_status,
                summary,
                serde_json::to_string(&alerts).unwrap_or_else(|_| "[]".to_string()),
                utc_now_iso(),
                done_at,
                program_id,
            ],
        );
    }

    let final_detail = get_program_detail(&data_dir, program_id)?
        .ok_or_else(|| format!("NOT_FOUND: Program '{}' not found", program_id))?;
    write_program_json(
        &data_dir,
        program_id,
        "manifest.json",
        &serde_json::to_value(&final_detail).unwrap_or_else(|_| json!({})),
    );
    Ok(final_detail)
}

fn reconcile_cross_unit_consistency(
    program: &ProgramRecord,
    units: &[ProjectUnitRecord],
) -> Vec<CrossUnitAlert> {
    let mut alerts: Vec<CrossUnitAlert> = Vec::new();
    let failed: Vec<&ProjectUnitRecord> = units.iter().filter(|u| u.status == "FAILED").collect();
    let blocked: Vec<&ProjectUnitRecord> =
        units.iter().filter(|u| u.status == "BLOCKED_L2").collect();

    if !failed.is_empty() && failed.len() < units.len() {
        alerts.push(CrossUnitAlert {
            alert_id: format!("alt_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
            severity: "P1".to_string(),
            title: "跨子项目执行结果不一致（部分失败）".to_string(),
            detail: format!(
                "共有 {}/{} 个子项目执行失败（{}），建议先定位失败子项目或发起联席评审。",
                failed.len(),
                units.len(),
                failed
                    .iter()
                    .map(|u| u.project_name.as_str())
                    .collect::<Vec<_>>()
                    .join("、")
            ),
            unit_ids: failed.iter().map(|u| u.unit_id.clone()).collect(),
        });
    }

    if !blocked.is_empty() {
        alerts.push(CrossUnitAlert {
            alert_id: format!("alt_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
            severity: "P0".to_string(),
            title: "子项目触发 L2 人工门禁阻塞".to_string(),
            detail: format!(
                "{} 个子项目处于 WAITING_HUMAN，需要前往「待办审批」或工作流画布签批放行。",
                blocked.len()
            ),
            unit_ids: blocked.iter().map(|u| u.unit_id.clone()).collect(),
        });
    }

    let flagged_units: Vec<&ProjectUnitRecord> = units
        .iter()
        .filter(|u| {
            u.findings.iter().any(|f| {
                let sev = f
                    .get("severity")
                    .and_then(|v| v.as_str())
                    .unwrap_or("INFO")
                    .to_ascii_uppercase();
                sev == "P0" || sev == "P1"
            })
        })
        .collect();
    if !flagged_units.is_empty() {
        alerts.push(CrossUnitAlert {
            alert_id: format!("alt_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
            severity: "P1".to_string(),
            title: "子项目勘察发现高优先级分歧/风险".to_string(),
            detail: format!(
                "{} 报告了 P0/P1 级发现项，建议发起多智能体联席评审统一口径。",
                flagged_units
                    .iter()
                    .map(|u| u.project_name.as_str())
                    .collect::<Vec<_>>()
                    .join("、")
            ),
            unit_ids: flagged_units.iter().map(|u| u.unit_id.clone()).collect(),
        });
    }

    if program.cross_interface_change && units.len() >= 2 {
        let dirty: Vec<&ProjectUnitRecord> =
            units.iter().filter(|u| u.diff_stats.files > 0).collect();
        if !dirty.is_empty() && dirty.len() < units.len() {
            alerts.push(CrossUnitAlert {
                alert_id: format!("alt_{}", &uuid::Uuid::new_v4().simple().to_string()[..6]),
                severity: "P1".to_string(),
                title: "共享接口变更未覆盖全部子项目".to_string(),
                detail: format!(
                    "本专项标记为跨工程接口变更，但仅 {}/{} 个子项目存在本地改动，请核对未改动工程是否漏同步。",
                    dirty.len(),
                    units.len()
                ),
                unit_ids: units.iter().map(|u| u.unit_id.clone()).collect(),
            });
        }
    }

    alerts
}

// ============================================================================
// M2: 3-Role 2-Round Board Review (60K/120s Hard Fuse) & Unbypassable L2 Gate
// ============================================================================

fn parse_board_position(
    role: &str,
    provider_id: &str,
    reply: &str,
    round: usize,
    duration_ms: u64,
    prompt_tokens: u64,
) -> BoardPosition {
    let tok_est = prompt_tokens + estimate_tokens(reply);
    if let Some(val) = extract_fenced_json(reply, "wf_board_opinion") {
        let stance = val
            .get("stance")
            .and_then(|v| v.as_str())
            .unwrap_or(if round == 1 { "PROPOSAL" } else { "AGREE" })
            .to_ascii_uppercase();
        let severity = val
            .get("severity")
            .and_then(|v| v.as_str())
            .unwrap_or("INFO")
            .to_ascii_uppercase();
        return BoardPosition {
            role: role.to_string(),
            provider_id: provider_id.to_string(),
            stance,
            severity,
            option_title: val
                .get("option_title")
                .and_then(|v| v.as_str())
                .unwrap_or("联席评审方案")
                .to_string(),
            summary: val
                .get("summary")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            risk_level: val
                .get("risk_level")
                .and_then(|v| v.as_str())
                .unwrap_or("low")
                .to_string(),
            rollback_cost: val
                .get("rollback_cost")
                .and_then(|v| v.as_str())
                .unwrap_or("低")
                .to_string(),
            token_estimate: tok_est,
            duration_ms,
        };
    }

    let trimmed = reply.trim();
    let lower = trimmed.to_ascii_lowercase();
    let is_p0 = lower.contains("p0") || lower.contains("阻断");
    let stance = if round == 1 {
        "PROPOSAL"
    } else if is_p0 || lower.contains("反对") || lower.contains("concern") {
        "CONCERN"
    } else {
        "AGREE"
    };
    BoardPosition {
        role: role.to_string(),
        provider_id: provider_id.to_string(),
        stance: stance.to_string(),
        severity: if is_p0 { "P0" } else { "INFO" }.to_string(),
        option_title: format!("{} 建议方案", role),
        summary: if trimmed.is_empty() {
            format!("{} 完成第 {} 轮联席评审意见。", role, round)
        } else {
            trimmed.chars().take(320).collect()
        },
        risk_level: if is_p0 { "high" } else { "low" }.to_string(),
        rollback_cost: if is_p0 { "中" } else { "低" }.to_string(),
        token_estimate: tok_est,
        duration_ms,
    }
}

pub async fn convene_board_review(
    data_dir: &Path,
    orchestrator: &Arc<OrchestratorManager>,
    program_id: &str,
    input: ConveneBoardInput,
) -> Result<BoardReviewRecord, String> {
    let topic = input.topic.trim();
    if topic.is_empty() {
        return Err("Board review topic is required".to_string());
    }
    let detail = get_program_detail(data_dir, program_id)?
        .ok_or_else(|| format!("NOT_FOUND: Program '{}' not found", program_id))?;

    let privacy = PrivacyGate::from_data_dir(data_dir);
    let safe_topic = privacy.sanitize_text(topic);
    let safe_note = privacy.sanitize_text(&input.context_note);
    let unit_digests_text = privacy.redact_with_limit(
        &detail
            .units
            .iter()
            .map(|u| {
                format!(
                    "- {} ({}, mode={}, status={}): {}",
                    u.project_name,
                    u.project_id,
                    u.access_mode,
                    u.status,
                    if u.digest_summary.is_empty() {
                        "待勘察"
                    } else {
                        &u.digest_summary
                    }
                )
            })
            .collect::<Vec<_>>()
            .join("\n"),
        2400,
    );

    let roles: Vec<String> = if input.roles.is_empty() {
        DEFAULT_BOARD_ROLES.iter().map(|s| s.to_string()).collect()
    } else {
        input
            .roles
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .take(3)
            .collect()
    };

    let prof = orchestrator.get_profile(Some(&detail.program.orchestrator_profile_id));
    let fallback_provider = input
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&detail.program.director_provider_id)
        .to_string();

    let budget_tokens = input
        .max_tokens
        .unwrap_or(detail.program.budget_max_tokens)
        .clamp(10, DEFAULT_BOARD_MAX_TOKENS);
    let budget_timeout = Duration::from_secs(
        input
            .timeout_sec
            .unwrap_or(detail.program.budget_timeout_sec)
            .clamp(5, DEFAULT_BOARD_TIMEOUT_SEC),
    );

    let t0 = Instant::now();
    let mut rounds: Vec<BoardRoundEntry> = Vec::new();
    let mut total_tokens: u64 = 0;

    // Resolve each role -> (role, provider_id, model)
    let role_bindings: Vec<(String, String, Option<String>)> = roles
        .iter()
        .map(|r| {
            let rcfg = prof.get("roles").and_then(|m| m.get(r));
            let pid = input
                .provider_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| {
                    rcfg.and_then(|c| c.get("provider_id"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                })
                .unwrap_or_else(|| fallback_provider.clone());
            let model = rcfg
                .and_then(|c| c.get("model"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            (r.clone(), pid, model)
        })
        .collect();

    // ---- Round 1: Parallel Independent Proposals ----
    let r1_tasks: Vec<Value> = role_bindings
        .iter()
        .map(|(role, pid, model)| {
            let prompt = privacy.redact_with_limit(
                &format!(
                    "【多工程专项联席评审 · Round 1 独立提案】\n\
                     BOARD_ROLE = {}\n\
                     BOARD_ROUND = 1\n\
                     PROGRAM_TITLE = {}\n\
                     CROSS_PROJECT_INTERFACE = {}\n\
                     TOPIC = {}\n\
                     CONTEXT = {}\n\
                     UNITS_SUMMARY:\n{}\n\n\
                     请从 `{}` 视角独立给出方案建议，输出 ```wf_board_opinion``` JSON 代码块\
                     （字段：role, stance, severity, option_title, summary, risk_level, rollback_cost）。",
                    role,
                    detail.program.title,
                    input.cross_project_interface || detail.program.cross_interface_change,
                    safe_topic,
                    safe_note,
                    unit_digests_text,
                    role
                ),
                3200,
            );
            json!({
                "label": role,
                "role": role,
                "provider_id": pid,
                "model": model,
                "supervision_mode": "triage",
                "permission_policy": "auto_wf_read",
                "inherit_memory": false,
                "timeout_sec": budget_timeout.as_secs_f64().min(45.0),
                "prompt": prompt,
            })
        })
        .collect();

    let r1_prompt_tokens: Vec<u64> = r1_tasks
        .iter()
        .map(|t| estimate_tokens(t.get("prompt").and_then(|v| v.as_str()).unwrap_or("")))
        .collect();

    let r1_fanout = tokio::time::timeout(
        budget_timeout,
        orchestrator.fanout(r1_tasks, None, 3),
    )
    .await;

    let mut r1_positions = Vec::new();
    let mut r1_fuse = false;
    let mut r1_fuse_reason = None;
    match r1_fanout {
        Ok(val) => {
            if let Some(arr) = val.get("results").and_then(|v| v.as_array()) {
                for (idx, item) in arr.iter().enumerate() {
                    let (role, pid, _) = &role_bindings[idx.min(role_bindings.len() - 1)];
                    let reply = item.get("reply_text").and_then(|v| v.as_str()).unwrap_or("");
                    let dur = item.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);
                    let pos = parse_board_position(
                        role,
                        pid,
                        reply,
                        1,
                        dur,
                        r1_prompt_tokens.get(idx).copied().unwrap_or(32),
                    );
                    total_tokens += pos.token_estimate;
                    r1_positions.push(pos);
                }
            }
        }
        Err(_) => {
            r1_fuse = true;
            r1_fuse_reason = Some("timeout_fuse_round_1".to_string());
        }
    }
    rounds.push(BoardRoundEntry {
        round: 1,
        positions: r1_positions.clone(),
        fuse_triggered: r1_fuse,
        fuse_reason: r1_fuse_reason,
    });

    // ---- Round 2: Bounded Cross-Critique (skipped if hard token/time fuse tripped) ----
    if MAX_BOARD_ROUNDS >= 2 && !r1_fuse {
        let elapsed = t0.elapsed();
        if total_tokens >= budget_tokens {
            rounds.push(BoardRoundEntry {
                round: 2,
                positions: Vec::new(),
                fuse_triggered: true,
                fuse_reason: Some(format!(
                    "token_budget_fuse ({} >= {} tokens)",
                    total_tokens, budget_tokens
                )),
            });
        } else if elapsed >= budget_timeout {
            rounds.push(BoardRoundEntry {
                round: 2,
                positions: Vec::new(),
                fuse_triggered: true,
                fuse_reason: Some("timeout_budget_fuse".to_string()),
            });
        } else {
            let remaining = budget_timeout.saturating_sub(elapsed);
            let r1_digest = privacy.redact_with_limit(
                &r1_positions
                    .iter()
                    .map(|p| {
                        format!(
                            "- [{} / {} / {}] {}: {}",
                            p.role, p.stance, p.severity, p.option_title, p.summary
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
                2000,
            );
            let r2_tasks: Vec<Value> = role_bindings
                .iter()
                .map(|(role, pid, model)| {
                    let prompt = privacy.redact_with_limit(
                        &format!(
                            "【多工程专项联席评审 · Round 2 结构化互评】\n\
                             BOARD_ROLE = {}\n\
                             BOARD_ROUND = 2\n\
                             TOPIC = {}\n\
                             CONTEXT = {}\n\
                             ROUND_1_DIGEST:\n{}\n\n\
                             请仅针对分歧点表态（AGREE / CONCERN / COUNTER_PROPOSAL，标明 severity=INFO|P2|P1|P0），\
                             输出 ```wf_board_opinion``` JSON 代码块。",
                            role, safe_topic, safe_note, r1_digest
                        ),
                        3200,
                    );
                    json!({
                        "label": role,
                        "role": role,
                        "provider_id": pid,
                        "model": model,
                        "supervision_mode": "triage",
                        "permission_policy": "auto_wf_read",
                        "inherit_memory": false,
                        "timeout_sec": remaining.as_secs_f64().clamp(5.0, 45.0),
                        "prompt": prompt,
                    })
                })
                .collect();

            let r2_prompt_tokens: Vec<u64> = r2_tasks
                .iter()
                .map(|t| estimate_tokens(t.get("prompt").and_then(|v| v.as_str()).unwrap_or("")))
                .collect();

            match tokio::time::timeout(remaining, orchestrator.fanout(r2_tasks, None, 3)).await {
                Ok(val) => {
                    let mut r2_positions = Vec::new();
                    if let Some(arr) = val.get("results").and_then(|v| v.as_array()) {
                        for (idx, item) in arr.iter().enumerate() {
                            let (role, pid, _) = &role_bindings[idx.min(role_bindings.len() - 1)];
                            let reply = item.get("reply_text").and_then(|v| v.as_str()).unwrap_or("");
                            let dur = item.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0);
                            let pos = parse_board_position(
                                role,
                                pid,
                                reply,
                                2,
                                dur,
                                r2_prompt_tokens.get(idx).copied().unwrap_or(32),
                            );
                            total_tokens += pos.token_estimate;
                            r2_positions.push(pos);
                        }
                    }
                    rounds.push(BoardRoundEntry {
                        round: 2,
                        positions: r2_positions,
                        fuse_triggered: false,
                        fuse_reason: None,
                    });
                }
                Err(_) => {
                    rounds.push(BoardRoundEntry {
                        round: 2,
                        positions: Vec::new(),
                        fuse_triggered: true,
                        fuse_reason: Some("timeout_fuse_round_2".to_string()),
                    });
                }
            }
        }
    }

    // ---- Synthesize Decision & Route L2 Human Sign-Off ----
    let final_positions: Vec<&BoardPosition> = rounds
        .iter()
        .rev()
        .find(|r| !r.positions.is_empty())
        .map(|r| r.positions.iter().collect())
        .unwrap_or_default();

    let has_p0_conflict = rounds
        .iter()
        .flat_map(|r| r.positions.iter())
        .any(|p| p.severity == "P0" && (p.stance == "CONCERN" || p.stance == "COUNTER_PROPOSAL"));

    let cross_iface = input.cross_project_interface || detail.program.cross_interface_change;
    let affected_units = detail.units.len();

    let opt_a_supporters: Vec<String> = final_positions
        .iter()
        .filter(|p| p.stance != "CONCERN" || p.severity != "P0")
        .map(|p| p.role.clone())
        .collect();
    let opt_b_supporters: Vec<String> = final_positions
        .iter()
        .filter(|p| p.stance == "CONCERN" || p.stance == "COUNTER_PROPOSAL")
        .map(|p| p.role.clone())
        .collect();

    let primary_proposal = r1_positions
        .iter()
        .find(|p| p.role == "planner")
        .or_else(|| r1_positions.first());
    let counter_proposal = final_positions
        .iter()
        .find(|p| p.severity == "P0" || p.stance == "COUNTER_PROPOSAL")
        .copied()
        .or_else(|| r1_positions.iter().find(|p| p.role == "reviewer"));

    let mut options = vec![
        BoardOption {
            option_id: "option_a".to_string(),
            title: primary_proposal
                .map(|p| p.option_title.clone())
                .unwrap_or_else(|| "方案 A：统一约定并分批受控落地".to_string()),
            summary: primary_proposal
                .map(|p| p.summary.clone())
                .unwrap_or_else(|| "按总办统筹方案在各子项目隔离验证后推进。".to_string()),
            supported_by: if opt_a_supporters.is_empty() {
                vec!["planner".to_string(), "coder".to_string()]
            } else {
                opt_a_supporters
            },
            affected_units,
            risk_level: if has_p0_conflict { "medium" } else { "low" }.to_string(),
            rollback_cost: "低（按子项目 Worktree 独立回退）".to_string(),
        },
        BoardOption {
            option_id: "option_b".to_string(),
            title: counter_proposal
                .map(|p| p.option_title.clone())
                .unwrap_or_else(|| "方案 B：保留双版本兼容层 / 保守只读核验".to_string()),
            summary: counter_proposal
                .map(|p| p.summary.clone())
                .unwrap_or_else(|| "先冻结共享契约与兼容层，降低跨工程回归风险后再切换。".to_string()),
            supported_by: if opt_b_supporters.is_empty() {
                vec!["reviewer".to_string()]
            } else {
                opt_b_supporters
            },
            affected_units,
            risk_level: "low".to_string(),
            rollback_cost: "极低（无破坏性切换）".to_string(),
        },
    ];
    if has_p0_conflict {
        options.push(BoardOption {
            option_id: "option_c".to_string(),
            title: "方案 C：暂缓写入，拆分为独立兼容验证专项".to_string(),
            summary: "针对 P0 阻断分歧暂停下游改动，先补充确定性契约测试与只读基线比对。".to_string(),
            supported_by: vec!["director".to_string()],
            affected_units,
            risk_level: "low".to_string(),
            rollback_cost: "零（不触碰工作区）".to_string(),
        });
    }

    // Hard L2 rule (§4.6 #3): >=2 project interface change OR unresolved P0 conflict OR explicit force_human_gate
    let must_wait_human = (cross_iface && affected_units >= 2)
        || cross_iface
        || has_p0_conflict
        || input.force_human_gate;

    let review_id = format!(
        "brd_{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let now = utc_now_iso();
    let dur_ms = t0.elapsed().as_millis() as u64;
    let rounds_executed = rounds.iter().filter(|r| !r.positions.is_empty()).count();

    let (status, selected_opt, decided_by, decided_at, decision_summary, memory_id) =
        if must_wait_human {
            let reason = if has_p0_conflict {
                "存在未消解 P0 级分歧"
            } else if cross_iface {
                "涉及跨子项目共享接口/协议变更"
            } else {
                "触发强制人工签批门禁"
            };
            (
                "PENDING_HUMAN".to_string(),
                None,
                None,
                None,
                format!(
                    "联席评审已完成（{} 轮 · {} tokens），因「{}」已挂起为 L2 呈批决策卡，待人工签批裁决。",
                    rounds_executed, total_tokens, reason
                ),
                None,
            )
        } else {
            let sum = format!(
                "联席评审达成一致共识（{} 轮 · {} tokens）：自动采纳「{}」。",
                rounds_executed, total_tokens, options[0].title
            );
            let mut tags = vec!["program".to_string(), "board_consensus".to_string(), program_id.to_string()];
            for u in &detail.units {
                tags.push(u.project_id.clone());
            }
            let mem_id = memory::add_memory(
                data_dir,
                MemoryCreateInput {
                    title: format!("联席评审共识 · {}", safe_topic),
                    content: privacy.sanitize_text(&format!("{}\n{}", sum, options[0].summary)),
                    scope: Some("global".to_string()),
                    project_id: None,
                    kind: Some("decision".to_string()),
                    tags: Some(tags),
                    importance: Some(4),
                    confidence: Some(0.9),
                    auto_dedupe: true,
                    ..Default::default()
                },
            )
            .ok()
            .and_then(|v| v.get("id").and_then(|s| s.as_str()).map(String::from));
            (
                "AUTO_CONSENSUS".to_string(),
                Some("option_a".to_string()),
                Some("board_consensus".to_string()),
                Some(now.clone()),
                sum,
                mem_id,
            )
        };

    let conn = store::ensure_runtime_tables(data_dir)?;
    conn.execute(
        "INSERT INTO program_board_reviews (review_id, program_id, topic, trigger_reason, \
         cross_project_interface, status, rounds_run, token_cost, duration_ms, has_p0_conflict, \
         rounds_json, options_json, recommended_option_id, selected_option_id, decision_summary, \
         decided_by, review_note, memory_id, created_at, decided_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'option_a', ?13, ?14, ?15, '', ?16, ?17, ?18)",
        rusqlite::params![
            review_id,
            program_id,
            safe_topic,
            input.trigger_reason.as_deref().unwrap_or("manual"),
            if cross_iface { 1i64 } else { 0i64 },
            status,
            rounds_executed as i64,
            total_tokens as i64,
            dur_ms as i64,
            if has_p0_conflict { 1i64 } else { 0i64 },
            serde_json::to_string(&rounds).unwrap_or_else(|_| "[]".to_string()),
            serde_json::to_string(&options).unwrap_or_else(|_| "[]".to_string()),
            selected_opt,
            decision_summary,
            decided_by,
            memory_id,
            now,
            decided_at,
        ],
    )
    .map_err(|e| format!("insert board review failed: {}", e))?;

    if status == "PENDING_HUMAN" {
        let _ = conn.execute(
            "UPDATE programs SET status = 'WAITING_HUMAN', updated_at = ?1 WHERE program_id = ?2",
            rusqlite::params![now, program_id],
        );
    } else {
        let _ = conn.execute(
            "UPDATE programs SET updated_at = ?1 WHERE program_id = ?2",
            rusqlite::params![now, program_id],
        );
    }

    let record = BoardReviewRecord {
        review_id,
        program_id: program_id.to_string(),
        topic: safe_topic,
        trigger_reason: input
            .trigger_reason
            .unwrap_or_else(|| "manual".to_string()),
        cross_project_interface: cross_iface,
        status,
        rounds_run: rounds_executed,
        token_cost: total_tokens,
        duration_ms: dur_ms,
        has_p0_conflict,
        rounds,
        options,
        recommended_option_id: Some("option_a".to_string()),
        selected_option_id: selected_opt,
        decision_summary,
        decided_by,
        review_note: String::new(),
        memory_id,
        created_at: now,
        decided_at,
    };

    if let Ok(Some(refreshed)) = get_program_detail(data_dir, program_id) {
        write_program_json(
            data_dir,
            program_id,
            "decisions.json",
            &serde_json::to_value(&refreshed.board_reviews).unwrap_or_else(|_| json!([])),
        );
    }

    Ok(record)
}

pub fn list_pending_board_reviews(data_dir: &Path) -> Vec<BoardReviewRecord> {
    let db_path = data_dir.join("runs").join("runtime.db");
    let Ok(conn) = store::open_readonly_db(&db_path) else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT review_id, program_id, topic, trigger_reason, cross_project_interface, status, \
         rounds_run, token_cost, duration_ms, has_p0_conflict, rounds_json, options_json, \
         recommended_option_id, selected_option_id, decision_summary, decided_by, review_note, \
         memory_id, created_at, decided_at \
         FROM program_board_reviews WHERE status = 'PENDING_HUMAN' ORDER BY created_at DESC LIMIT 50",
    ) else {
        return Vec::new();
    };
    stmt.query_map([], read_board_row)
        .ok()
        .map(|iter| iter.flatten().collect())
        .unwrap_or_default()
}

pub fn decide_board_review(
    data_dir: &Path,
    program_id: &str,
    review_id: &str,
    selected_option_id: Option<&str>,
    approve: bool,
    note: &str,
    actor: &str,
) -> Result<BoardReviewRecord, String> {
    // UNBYPASSABLE HARD L2 CHECK (`AGENTS.md` Rule 3)
    if actor != "human" {
        return Err(
            "PERMISSION_DENIED: Board L2 decision gate can ONLY be approved or rejected by actor='human'"
                .to_string(),
        );
    }

    let detail = get_program_detail(data_dir, program_id)?
        .ok_or_else(|| format!("NOT_FOUND: Program '{}' not found", program_id))?;
    let mut rec = detail
        .board_reviews
        .into_iter()
        .find(|b| b.review_id == review_id)
        .ok_or_else(|| format!("NOT_FOUND: Board review '{}' not found", review_id))?;

    if rec.status != "PENDING_HUMAN" {
        return Err(format!(
            "Board review '{}' is already finalized (status={})",
            review_id, rec.status
        ));
    }

    let chosen_id = selected_option_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| rec.recommended_option_id.clone())
        .unwrap_or_else(|| "option_a".to_string());

    let chosen_opt = rec
        .options
        .iter()
        .find(|o| o.option_id == chosen_id)
        .or_else(|| rec.options.first());

    let now = utc_now_iso();
    let privacy = PrivacyGate::from_data_dir(data_dir);

    rec.status = if approve {
        "APPROVED".to_string()
    } else {
        "REJECTED".to_string()
    };
    rec.selected_option_id = if approve { Some(chosen_id.clone()) } else { None };
    rec.decided_by = Some("human".to_string());
    rec.review_note = note.trim().to_string();
    rec.decided_at = Some(now.clone());

    if approve {
        let opt_title = chosen_opt
            .map(|o| o.title.as_str())
            .unwrap_or(chosen_id.as_str());
        let opt_summary = chosen_opt.map(|o| o.summary.as_str()).unwrap_or("");
        rec.decision_summary = format!(
            "人工已签批采纳「{}」{}",
            opt_title,
            if rec.review_note.is_empty() {
                String::new()
            } else {
                format!("（批注：{}）", rec.review_note)
            }
        );
        let mut tags = vec![
            "program".to_string(),
            "board_approved".to_string(),
            program_id.to_string(),
        ];
        for u in &detail.units {
            tags.push(u.project_id.clone());
        }
        rec.memory_id = memory::add_memory(
            data_dir,
            MemoryCreateInput {
                title: format!("人工签批决议 · {}", rec.topic),
                content: privacy.sanitize_text(&format!(
                    "{}\n方案摘要：{}\n专项：{}",
                    rec.decision_summary, opt_summary, detail.program.title
                )),
                scope: Some("global".to_string()),
                project_id: None,
                kind: Some("decision".to_string()),
                tags: Some(tags),
                importance: Some(5),
                confidence: Some(1.0),
                auto_dedupe: true,
                ..Default::default()
            },
        )
        .ok()
        .and_then(|v| v.get("id").and_then(|s| s.as_str()).map(String::from));
    } else {
        rec.decision_summary = format!(
            "人工驳回联席评审呈批{}",
            if rec.review_note.is_empty() {
                String::new()
            } else {
                format!("（批注：{}）", rec.review_note)
            }
        );
    }

    let conn = store::ensure_runtime_tables(data_dir)?;
    conn.execute(
        "UPDATE program_board_reviews SET status = ?1, selected_option_id = ?2, decision_summary = ?3, \
         decided_by = 'human', review_note = ?4, memory_id = ?5, decided_at = ?6 WHERE review_id = ?7",
        rusqlite::params![
            rec.status,
            rec.selected_option_id,
            rec.decision_summary,
            rec.review_note,
            rec.memory_id,
            now,
            review_id,
        ],
    )
    .map_err(|e| format!("update board review failed: {}", e))?;

    let remaining_pending: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM program_board_reviews WHERE program_id = ?1 AND status = 'PENDING_HUMAN'",
            [program_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if remaining_pending == 0 && detail.program.status == "WAITING_HUMAN" {
        let next_prog_status = if approve { "REVIEW_READY" } else { "PLANNING" };
        let _ = conn.execute(
            "UPDATE programs SET status = ?1, updated_at = ?2 WHERE program_id = ?3",
            rusqlite::params![next_prog_status, now, program_id],
        );
    }

    if let Ok(Some(refreshed)) = get_program_detail(data_dir, program_id) {
        write_program_json(
            data_dir,
            program_id,
            "decisions.json",
            &serde_json::to_value(&refreshed.board_reviews).unwrap_or_else(|_| json!([])),
        );
    }

    Ok(rec)
}

// ============================================================================
// M3: Post-Program Harness² Evolution Closure
// ============================================================================

pub async fn evolve_program(
    engine: &Arc<RunEngine>,
    program_id: &str,
    opts: EvolveOptions,
) -> Result<Value, String> {
    let data_dir = engine.data_dir.clone();
    let detail = get_program_detail(&data_dir, program_id)?
        .ok_or_else(|| format!("NOT_FOUND: Program '{}' not found", program_id))?;

    let privacy = PrivacyGate::from_data_dir(&data_dir);
    let reflection_text = privacy.sanitize_text(&format!(
        "专项「{}」复盘（{} 个子项目，{} 次联席评审，{} 条对账告警）：\n{}",
        detail.program.title,
        detail.units.len(),
        detail.board_reviews.len(),
        detail.program.alerts.len(),
        detail
            .units
            .iter()
            .map(|u| format!("- {} ({}): {}", u.project_name, u.status, u.digest_summary))
            .collect::<Vec<_>>()
            .join("\n")
    ));

    let mut tags = vec![
        "program".to_string(),
        "harness2".to_string(),
        program_id.to_string(),
    ];
    for u in &detail.units {
        tags.push(u.project_id.clone());
    }
    let memory_id = memory::add_memory(
        &data_dir,
        MemoryCreateInput {
            title: format!("多工程专项复盘经验 · {}", detail.program.title),
            content: reflection_text.clone(),
            scope: Some("global".to_string()),
            project_id: None,
            kind: Some("lesson".to_string()),
            tags: Some(tags),
            importance: Some(4),
            confidence: Some(0.9),
            auto_dedupe: true,
            ..Default::default()
        },
    )
    .ok()
    .and_then(|v| v.get("id").and_then(|s| s.as_str()).map(String::from));

    // If any slice/unit produced a workflow run_id, run full Harness² Propose-Probe-Compose on it
    let target_run_id = detail
        .slices
        .iter()
        .filter_map(|s| s.run_id.clone())
        .chain(detail.units.iter().filter_map(|u| u.last_run_id.clone()))
        .next();

    if let Some(run_id) = target_run_id {
        let evo_res = harness_evo::evolve_run(engine, &run_id, opts).await?;
        let out = json!({
            "ok": true,
            "program_id": program_id,
            "source_run_id": run_id,
            "memory_id": memory_id,
            "ledger": evo_res.ledger,
            "proposal": evo_res.proposal,
            "diff": evo_res.diff,
            "model_calls": evo_res.model_calls,
            "summary": format!("已基于专项关联运行 {} 完成 Harness² 对比演化并沉淀跨工程经验。", run_id),
        });
        write_program_json(&data_dir, program_id, "evolution.json", &out);
        return Ok(out);
    }

    // Pure recon/ACP program without a GraphIR run: capture HarnessTree snapshot & return reflection
    let tree = HarnessTree::capture(&data_dir, None);
    let out = json!({
        "ok": true,
        "program_id": program_id,
        "source_run_id": Value::Null,
        "memory_id": memory_id,
        "tree_hash": tree.tree_hash,
        "ledger": Value::Null,
        "proposal": Value::Null,
        "summary": "已提炼跨子项目只读复盘经验入双时态记忆库并捕获 HarnessTree 基线（绑定确定性工作流后可触发四列 Probe 演化提案）。",
    });
    write_program_json(&data_dir, program_id, "evolution.json", &out);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::SupervisorManager;
    use crate::swarm::SwarmEngine;
    use tokio::sync::broadcast;

    fn init_git_repo(path: &Path) {
        fs::create_dir_all(path).unwrap();
        let run_g = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(path)
                .status()
                .unwrap()
        };
        assert!(run_g(&["init"]).success());
        let _ = run_g(&["config", "user.email", "test@local"]);
        let _ = run_g(&["config", "user.name", "Test"]);
        fs::write(path.join("README.md"), "# Unit Repo\n").unwrap();
        assert!(run_g(&["add", "."]).success());
        assert!(run_g(&["commit", "-m", "init"]).success());
    }

    #[tokio::test]
    async fn program_swarm_board_blocks_readonly_and_rolls_up_worktree_and_writable_units() {
        let dir = std::env::temp_dir().join(format!("ade_prog_sb_{}", uuid::Uuid::new_v4().simple()));
        let ext_base = std::env::temp_dir().join(format!("ade_prog_sb_ext_{}", uuid::Uuid::new_v4().simple()));
        let ro_repo = ext_base.join("proj_ro");
        let wt_repo = ext_base.join("proj_wt");
        let plain_dir = ext_base.join("proj_plain");
        init_git_repo(&ro_repo);
        init_git_repo(&wt_repo);
        fs::create_dir_all(&plain_dir).unwrap();
        fs::create_dir_all(dir.join("registry")).unwrap();
        fs::create_dir_all(dir.join("runs")).unwrap();
        fs::write(
            dir.join("registry").join("harnesses.json"),
            crate::acp::default_harnesses_registry_json().to_string(),
        )
        .unwrap();
        crate::settings::save_app_settings(
            &dir,
            &json!({ "general": { "multi_agent_approval_enabled": false } }),
        );
        fs::write(
            dir.join("registry").join("projects.json"),
            json!({
                "projects": [
                    { "id": "p_ro", "name": "Readonly Unit", "path": ro_repo.to_string_lossy().to_string() },
                    { "id": "p_wt", "name": "Worktree Unit", "path": wt_repo.to_string_lossy().to_string() },
                    { "id": "p_plain", "name": "Plain Writable Unit", "path": plain_dir.to_string_lossy().to_string() }
                ]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("registry").join("local.overrides.json"),
            json!({
                "writable_roots": [
                    wt_repo.to_string_lossy().to_string(),
                    plain_dir.to_string_lossy().to_string()
                ]
            })
            .to_string(),
        )
        .unwrap();

        let (tx, _) = broadcast::channel(128);
        let sup = SupervisorManager::new(dir.clone(), tx.clone());
        let swarm = Arc::new(SwarmEngine::new());
        let engine = RunEngine::new(dir.clone(), Arc::clone(&sup), Arc::clone(&swarm), tx);
        let orch = OrchestratorManager::new_with_swarm(dir.clone(), Arc::clone(&sup), Arc::clone(&swarm));

        // 1. Readonly unit MUST reject slice.kind == "swarm_board" with PERMISSION_DENIED
        let prog_ro = create_program(
            &dir,
            ProgramCreateInput {
                title: "Readonly Block Test".to_string(),
                goal: "Attempt swarm_board on readonly unit".to_string(),
                project_ids: vec!["p_ro".to_string()],
                director_provider_id: Some("mock-acp".to_string()),
                access_mode: Some("readonly".to_string()),
                slices: vec![ProgramSliceInput {
                    title: "Forbidden Swarm Build".to_string(),
                    kind: Some("swarm_board".to_string()),
                    workflow_id: None,
                    prompt: Some("尝试在只读单元运行蜂群施工".to_string()),
                    role: Some("coder".to_string()),
                    params: None,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(prog_ro.units[0].access_mode, "readonly");
        let ro_res = dispatch_program(
            &engine,
            &orch,
            &prog_ro.program.program_id,
            DispatchProgramOpts::default(),
        )
        .await
        .unwrap();
        assert_eq!(ro_res.slices[0].status, "FAILED");
        assert!(
            ro_res.slices[0].summary.contains("PERMISSION_DENIED"),
            "expected PERMISSION_DENIED on readonly unit, got: {}",
            ro_res.slices[0].summary
        );
        assert!(
            orch.list_swarm_boards(None).is_empty(),
            "blocked readonly unit must not spawn any swarm board"
        );

        // 2. Worktree-authorized git unit succeeds, creates isolated worktree, and rolls up board_scope_id + UnitDigest
        let prog_wt = create_program(
            &dir,
            ProgramCreateInput {
                title: "Worktree Swarm Test".to_string(),
                goal: "Run isolated swarm_board on authorized worktree unit".to_string(),
                project_ids: vec!["p_wt".to_string()],
                director_provider_id: Some("mock-acp".to_string()),
                access_mode: Some("worktree".to_string()),
                slices: vec![ProgramSliceInput {
                    title: "Isolated Swarm Implementation".to_string(),
                    kind: Some("swarm_board".to_string()),
                    workflow_id: None,
                    prompt: Some("实现模块改造并验证".to_string()),
                    role: Some("coder".to_string()),
                    params: None,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(prog_wt.units[0].access_mode, "worktree");
        let wt_res = dispatch_program(
            &engine,
            &orch,
            &prog_wt.program.program_id,
            DispatchProgramOpts::default(),
        )
        .await
        .unwrap();
        assert_eq!(wt_res.slices[0].status, "SUCCEEDED", "slice: {:?}", wt_res.slices[0]);
        assert!(
            wt_res.units[0].worktree_path.is_some(),
            "worktree-authorized unit must record isolated worktree_path"
        );
        let scope_id = wt_res.slices[0]
            .output
            .get("board_scope_id")
            .and_then(|v| v.as_str())
            .expect("board_scope_id must roll up in slice output");
        assert!(scope_id.starts_with("prog:"));
        assert!(
            wt_res.units[0].digest_summary.contains("异构蜂群施工完成"),
            "UnitDigest must roll up swarm_board result: {}",
            wt_res.units[0].digest_summary
        );
        let replayed = orch.read_swarm_board(scope_id, 0, 200, None);
        assert_eq!(replayed["exists"], json!(true));
        assert_eq!(replayed["closed"], json!(true));
        assert_eq!(replayed["members"].as_array().unwrap().len(), 2);

        // 3. Worktree mode on non-git dir fails cleanly with WORKTREE_REQUIRED (no silent main-dir fallback)
        let prog_nogit = create_program(
            &dir,
            ProgramCreateInput {
                title: "Non-Git Worktree Guard".to_string(),
                goal: "Verify worktree mode refuses fallback on non-git folder".to_string(),
                project_ids: vec!["p_plain".to_string()],
                director_provider_id: Some("mock-acp".to_string()),
                access_mode: Some("worktree".to_string()),
                slices: vec![ProgramSliceInput {
                    title: "Needs Git Worktree".to_string(),
                    kind: Some("swarm_board".to_string()),
                    workflow_id: None,
                    prompt: Some("检查工作树隔离".to_string()),
                    role: None,
                    params: None,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        let nogit_res = dispatch_program(
            &engine,
            &orch,
            &prog_nogit.program.program_id,
            DispatchProgramOpts::default(),
        )
        .await
        .unwrap();
        assert_eq!(nogit_res.slices[0].status, "FAILED");
        assert!(
            nogit_res.slices[0].summary.contains("WORKTREE_REQUIRED"),
            "expected WORKTREE_REQUIRED, got: {}",
            nogit_res.slices[0].summary
        );

        // 4. Writable mode on non-git dir succeeds cleanly
        let prog_writable = create_program(
            &dir,
            ProgramCreateInput {
                title: "Writable Swarm Test".to_string(),
                goal: "Run swarm_board on writable unit".to_string(),
                project_ids: vec!["p_plain".to_string()],
                director_provider_id: Some("mock-acp".to_string()),
                access_mode: Some("writable".to_string()),
                slices: vec![ProgramSliceInput {
                    title: "Writable Swarm Build".to_string(),
                    kind: Some("swarm_board".to_string()),
                    workflow_id: None,
                    prompt: Some("在可写单元中执行蜂群施工".to_string()),
                    role: None,
                    params: None,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(prog_writable.units[0].access_mode, "writable");
        let w_res = dispatch_program(
            &engine,
            &orch,
            &prog_writable.program.program_id,
            DispatchProgramOpts::default(),
        )
        .await
        .unwrap();
        assert_eq!(w_res.slices[0].status, "SUCCEEDED", "writable slice: {:?}", w_res.slices[0]);
        assert!(w_res.slices[0].output.get("board_scope_id").and_then(|v| v.as_str()).is_some());

        sup.shutdown_all_blocking();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&ext_base);
    }
}
