use super::BUSY_TIMEOUT_MS;
use crate::settings::utc_now_iso;
use rusqlite::Connection;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::time::Duration;
// ---- Supervisor SQLite Schema & CRUD (exact parity with `runtime/store.py`) ----

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SupervisorSessionRow {
    pub session_id: String,
    pub run_id: Option<String>,
    pub step_id: Option<String>,
    pub scope_kind: String,
    pub title: String,
    pub project_id: Option<String>,
    pub cwd: Option<String>,
    pub worktree_path: Option<String>,
    pub provider_id: String,
    pub acp_session_id: Option<String>,
    pub status: String,
    pub permission_policy: String,
    pub supervision_mode: String,
    pub agent_info: Value,
    pub config_options: Value,
    pub usage: Value,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub closed_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SupervisorEventRow {
    pub event_id: i64,
    pub session_id: String,
    pub run_id: Option<String>,
    pub step_id: Option<String>,
    pub seq: i64,
    pub kind: String,
    pub payload: Value,
    pub created_at: String,
}

pub fn now_iso_utc() -> String {
    utc_now_iso()
}

const RUNTIME_SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    workflow_version TEXT NOT NULL,
    status TEXT NOT NULL,
    trigger_source TEXT NOT NULL,
    params_json TEXT NOT NULL,
    current_step_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    duration_ms INTEGER,
    summary TEXT NOT NULL DEFAULT '',
    suspend_info_json TEXT NOT NULL DEFAULT '{}',
    logs_json TEXT NOT NULL DEFAULT '[]',
    graph_snapshot_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS run_steps (
    run_id TEXT NOT NULL,
    step_order INTEGER NOT NULL,
    step_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'script',
    risk TEXT NOT NULL,
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    stage INTEGER NOT NULL DEFAULT 0,
    execution_mode TEXT NOT NULL DEFAULT 'serial',
    status TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    rework_count INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT,
    duration_ms INTEGER,
    output_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    suspend_reason TEXT,
    suspend_payload_json TEXT NOT NULL DEFAULT '{}',
    tool_calls_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (run_id, step_id),
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS artifacts (
    artifact_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    cloud_safe INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    parent_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS resource_locks (
    resource TEXT PRIMARY KEY,
    owner_run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evolution_proposals (
    proposal_id TEXT PRIMARY KEY,
    run_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    target_file TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reviewed_at TEXT,
    review_note TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS supervisor_sessions (
    session_id TEXT PRIMARY KEY,
    run_id TEXT,
    step_id TEXT,
    scope_kind TEXT NOT NULL DEFAULT 'run_supervisor',
    title TEXT NOT NULL DEFAULT '',
    project_id TEXT,
    cwd TEXT,
    worktree_path TEXT,
    provider_id TEXT NOT NULL,
    acp_session_id TEXT,
    status TEXT NOT NULL,
    permission_policy TEXT NOT NULL DEFAULT 'ask_all',
    supervision_mode TEXT NOT NULL DEFAULT 'triage',
    agent_info_json TEXT NOT NULL DEFAULT '{}',
    config_options_json TEXT NOT NULL DEFAULT '[]',
    usage_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS supervisor_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    run_id TEXT,
    step_id TEXT,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES supervisor_sessions(session_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS bot_runs (
    bot_run_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    trigger_detail TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    target_kind TEXT NOT NULL DEFAULT 'workflow',
    target_ref_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    error TEXT,
    prefilter_matched INTEGER NOT NULL DEFAULT 1,
    prefilter_detail TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER,
    delivery_mode TEXT NOT NULL DEFAULT 'gate_review',
    session_id TEXT,
    run_id TEXT,
    gate_id TEXT,
    is_dry_run INTEGER NOT NULL DEFAULT 0,
    dismissed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    finished_at TEXT
);

CREATE TABLE IF NOT EXISTS bot_state (
    bot_id TEXT PRIMARY KEY,
    enabled_override INTEGER,
    last_triggered_at TEXT,
    last_cron_minute TEXT,
    watch_snapshot_json TEXT NOT NULL DEFAULT '{}',
    runtime_status TEXT NOT NULL DEFAULT 'paused',
    last_heartbeat_at TEXT,
    today_hits INTEGER NOT NULL DEFAULT 0,
    today_date TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS programs (
    program_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'PLANNING',
    director_provider_id TEXT NOT NULL DEFAULT 'mock-acp',
    orchestrator_profile_id TEXT NOT NULL DEFAULT 'single',
    shared_invariants_json TEXT NOT NULL DEFAULT '[]',
    cross_interface_change INTEGER NOT NULL DEFAULT 0,
    budget_max_tokens INTEGER NOT NULL DEFAULT 60000,
    budget_timeout_sec INTEGER NOT NULL DEFAULT 120,
    summary TEXT NOT NULL DEFAULT '',
    alerts_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
);

CREATE TABLE IF NOT EXISTS program_units (
    unit_id TEXT PRIMARY KEY,
    program_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    project_name TEXT NOT NULL DEFAULT '',
    workspace_path TEXT NOT NULL,
    access_mode TEXT NOT NULL DEFAULT 'readonly',
    worktree_path TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    gate_checks_json TEXT NOT NULL DEFAULT '{}',
    diff_stats_json TEXT NOT NULL DEFAULT '{\"added\":0,\"deleted\":0,\"files\":0}',
    pending_gates INTEGER NOT NULL DEFAULT 0,
    digest_summary TEXT NOT NULL DEFAULT '',
    findings_json TEXT NOT NULL DEFAULT '[]',
    last_run_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (program_id) REFERENCES programs(program_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS program_slices (
    slice_id TEXT PRIMARY KEY,
    program_id TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    slice_order INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'readonly_audit',
    workflow_id TEXT,
    prompt TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'researcher',
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'QUEUED',
    run_id TEXT,
    session_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    output_json TEXT NOT NULL DEFAULT '{}',
    duration_ms INTEGER,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    FOREIGN KEY (program_id) REFERENCES programs(program_id) ON DELETE CASCADE,
    FOREIGN KEY (unit_id) REFERENCES program_units(unit_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS program_board_reviews (
    review_id TEXT PRIMARY KEY,
    program_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    trigger_reason TEXT NOT NULL DEFAULT 'manual',
    cross_project_interface INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'PENDING_HUMAN',
    rounds_run INTEGER NOT NULL DEFAULT 0,
    token_cost INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    has_p0_conflict INTEGER NOT NULL DEFAULT 0,
    rounds_json TEXT NOT NULL DEFAULT '[]',
    options_json TEXT NOT NULL DEFAULT '[]',
    recommended_option_id TEXT,
    selected_option_id TEXT,
    decision_summary TEXT NOT NULL DEFAULT '',
    decided_by TEXT,
    review_note TEXT NOT NULL DEFAULT '',
    memory_id TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    FOREIGN KEY (program_id) REFERENCES programs(program_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS supervisor_fts_sync (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_event_id INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS supervisor_messages_fts USING fts5(
    event_id UNINDEXED,
    session_id UNINDEXED,
    seq UNINDEXED,
    role UNINDEXED,
    body,
    fts_tokens
);

CREATE TABLE IF NOT EXISTS usage_ledger (
    ledger_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL DEFAULT '',
    uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    thought_tokens INTEGER NOT NULL DEFAULT 0,
    step_delta INTEGER NOT NULL DEFAULT 0,
    recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sup_sessions_run ON supervisor_sessions(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sup_events_session ON supervisor_events(session_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_bot_runs_bot ON bot_runs(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prog_units_prog ON program_units(program_id);
CREATE INDEX IF NOT EXISTS idx_prog_slices_unit ON program_slices(program_id, unit_id, slice_order ASC);
CREATE INDEX IF NOT EXISTS idx_prog_board_prog ON program_board_reviews(program_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_recorded_at ON usage_ledger(recorded_at);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_session ON usage_ledger(session_id);
";

fn table_columns(conn: &Connection, table: &str) -> Vec<(String, i64)> {
    let sql = format!("PRAGMA table_info({})", table);
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(3).unwrap_or(0))))
        .ok();
    let mut out = Vec::new();
    if let Some(iter) = rows {
        for item in iter.flatten() {
            out.push(item);
        }
    }
    out
}

fn ensure_column(conn: &Connection, table: &str, existing: &[(String, i64)], col: &str, ddl: &str) {
    if !existing.iter().any(|(name, _)| name == col) {
        let _ = conn.execute(&format!("ALTER TABLE {} ADD COLUMN {} {}", table, col, ddl), []);
    }
}

/// Ensures the full 9-table `runs/runtime.db` schema and idempotent column migrations
/// without touching `PRAGMA user_version` (remains `0` for cross-version compatibility).
pub fn ensure_runtime_tables(data_dir: &Path) -> Result<Connection, String> {
    let runs_dir = data_dir.join("runs");
    let _ = fs::create_dir_all(&runs_dir);
    let db_path = runs_dir.join("runtime.db");
    let conn = Connection::open(&db_path).map_err(|e| format!("open runtime.db failed: {}", e))?;
    let _ = conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS));
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;")
        .map_err(|e| format!("pragma runtime.db failed: {}", e))?;
    conn.execute_batch(RUNTIME_SCHEMA_SQL)
        .map_err(|e| format!("init runtime schema failed: {}", e))?;

    let run_cols = table_columns(&conn, "runs");
    ensure_column(&conn, "runs", &run_cols, "graph_snapshot_json", "TEXT NOT NULL DEFAULT '{}'");

    let step_cols = table_columns(&conn, "run_steps");
    for (col, ddl) in [
        ("kind", "TEXT NOT NULL DEFAULT 'script'"),
        ("depends_on_json", "TEXT NOT NULL DEFAULT '[]'"),
        ("stage", "INTEGER NOT NULL DEFAULT 0"),
        ("execution_mode", "TEXT NOT NULL DEFAULT 'serial'"),
        ("rework_count", "INTEGER NOT NULL DEFAULT 0"),
        ("tool_calls_json", "TEXT NOT NULL DEFAULT '[]'"),
    ] {
        ensure_column(&conn, "run_steps", &step_cols, col, ddl);
    }

    let sup_cols = table_columns(&conn, "supervisor_sessions");
    for (col, ddl) in [
        ("supervision_mode", "TEXT NOT NULL DEFAULT 'triage'"),
        ("scope_kind", "TEXT NOT NULL DEFAULT 'run_supervisor'"),
        ("title", "TEXT NOT NULL DEFAULT ''"),
        ("project_id", "TEXT"),
        ("cwd", "TEXT"),
        ("worktree_path", "TEXT"),
    ] {
        ensure_column(&conn, "supervisor_sessions", &sup_cols, col, ddl);
    }
    if sup_cols.iter().any(|(n, nn)| n == "run_id" && *nn == 1) {
        let cur_names: Vec<String> = table_columns(&conn, "supervisor_sessions")
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        let _ = conn.execute_batch(
            "PRAGMA foreign_keys=OFF;
             CREATE TABLE supervisor_sessions_v2 (
                session_id TEXT PRIMARY KEY,
                run_id TEXT,
                step_id TEXT,
                scope_kind TEXT NOT NULL DEFAULT 'run_supervisor',
                title TEXT NOT NULL DEFAULT '',
                project_id TEXT,
                cwd TEXT,
                worktree_path TEXT,
                provider_id TEXT NOT NULL,
                acp_session_id TEXT,
                status TEXT NOT NULL,
                permission_policy TEXT NOT NULL DEFAULT 'ask_all',
                supervision_mode TEXT NOT NULL DEFAULT 'triage',
                agent_info_json TEXT NOT NULL DEFAULT '{}',
                config_options_json TEXT NOT NULL DEFAULT '[]',
                usage_json TEXT NOT NULL DEFAULT '{}',
                error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                closed_at TEXT,
                FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
             );",
        );
        let v2_names: Vec<String> = table_columns(&conn, "supervisor_sessions_v2")
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        let shared: Vec<String> = cur_names
            .into_iter()
            .filter(|c| v2_names.contains(c))
            .collect();
        let csv = shared.join(", ");
        let _ = conn.execute(
            &format!(
                "INSERT INTO supervisor_sessions_v2 ({csv}) SELECT {csv} FROM supervisor_sessions"
            ),
            [],
        );
        let _ = conn.execute_batch(
            "DROP TABLE supervisor_sessions;
             ALTER TABLE supervisor_sessions_v2 RENAME TO supervisor_sessions;
             CREATE INDEX IF NOT EXISTS idx_sup_sessions_run ON supervisor_sessions(run_id, created_at DESC);
             CREATE INDEX IF NOT EXISTS idx_sup_sessions_scope ON supervisor_sessions(scope_kind, updated_at DESC);
             PRAGMA foreign_keys=ON;",
        );
    }
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sup_sessions_scope ON supervisor_sessions(scope_kind, updated_at DESC)",
        [],
    );

    let ev_cols = table_columns(&conn, "supervisor_events");
    if ev_cols.iter().any(|(n, nn)| n == "run_id" && *nn == 1) {
        let cur_names: Vec<String> = ev_cols.into_iter().map(|(n, _)| n).collect();
        let _ = conn.execute_batch(
            "PRAGMA foreign_keys=OFF;
             CREATE TABLE supervisor_events_v2 (
                event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                run_id TEXT,
                step_id TEXT,
                seq INTEGER NOT NULL,
                kind TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                FOREIGN KEY (session_id) REFERENCES supervisor_sessions(session_id) ON DELETE CASCADE
             );",
        );
        let v2_names: Vec<String> = table_columns(&conn, "supervisor_events_v2")
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        let shared: Vec<String> = cur_names
            .into_iter()
            .filter(|c| v2_names.contains(c))
            .collect();
        let csv = shared.join(", ");
        let _ = conn.execute(
            &format!(
                "INSERT INTO supervisor_events_v2 ({csv}) SELECT {csv} FROM supervisor_events"
            ),
            [],
        );
        let _ = conn.execute_batch(
            "DROP TABLE supervisor_events;
             ALTER TABLE supervisor_events_v2 RENAME TO supervisor_events;
             CREATE INDEX IF NOT EXISTS idx_sup_events_session ON supervisor_events(session_id, seq ASC);
             PRAGMA foreign_keys=ON;",
        );
    }

    let bot_run_cols = table_columns(&conn, "bot_runs");
    let _ = conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sup_sessions_scope ON supervisor_sessions(scope_kind, updated_at DESC);",
        [],
    );
    for (col, ddl) in [
        ("prefilter_matched", "INTEGER NOT NULL DEFAULT 1"),
        ("prefilter_detail", "TEXT NOT NULL DEFAULT ''"),
        ("duration_ms", "INTEGER"),
        ("delivery_mode", "TEXT NOT NULL DEFAULT 'gate_review'"),
        ("session_id", "TEXT"),
        ("run_id", "TEXT"),
        ("gate_id", "TEXT"),
        ("is_dry_run", "INTEGER NOT NULL DEFAULT 0"),
        ("dismissed", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        ensure_column(&conn, "bot_runs", &bot_run_cols, col, ddl);
    }

    let bot_state_cols = table_columns(&conn, "bot_state");
    for (col, ddl) in [
        ("runtime_status", "TEXT NOT NULL DEFAULT 'paused'"),
        ("last_heartbeat_at", "TEXT"),
        ("today_hits", "INTEGER NOT NULL DEFAULT 0"),
        ("today_date", "TEXT"),
        ("last_error", "TEXT"),
    ] {
        ensure_column(&conn, "bot_state", &bot_state_cols, col, ddl);
    }

    Ok(conn)
}

/// Ensures `supervisor_sessions` & `supervisor_events` exist in `runs/runtime.db` without changing `PRAGMA user_version`.
pub fn ensure_supervisor_tables(data_dir: &Path) -> Result<Connection, String> {
    ensure_runtime_tables(data_dir)
}
