//! SQLite persistence and project registry access (100% compatible with `runtime/store.py` & `memory_store.py`).

use crate::settings::{utc_now_iso, utc_now_plus_secs_iso};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const BUSY_TIMEOUT_MS: u64 = 5000;

pub fn list_projects(data_dir: &Path) -> Value {
    json!({ "projects": crate::git::load_projects_registry(data_dir), "_engine": "rust-native" })
}

pub fn list_recent_tool_calls(data_dir: &Path, limit: usize) -> Vec<Value> {
    let db_path = data_dir.join("runs").join("runtime.db");
    let Ok(conn) = open_readonly_db(&db_path) else {
        return Vec::new();
    };
    let mut stmt = match conn.prepare(
        "SELECT r.workflow_id, s.run_id, s.step_id, s.name AS step_name, s.tool_calls_json
         FROM run_steps s
         JOIN runs r ON r.run_id = s.run_id
         WHERE s.tool_calls_json != '[]'
         ORDER BY r.created_at DESC, s.step_order DESC
         LIMIT 100",
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let mut calls: Vec<Value> = Vec::new();
    if let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    }) {
        for (wf_id, step_name, tc_json) in rows.flatten() {
            if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&tc_json) {
                for item in items {
                    if let Some(mut obj) = item.as_object().cloned() {
                        obj.entry("workflow_id".to_string())
                            .or_insert_with(|| json!(wf_id));
                        obj.entry("step_name".to_string())
                            .or_insert_with(|| json!(step_name));
                        calls.push(Value::Object(obj));
                    }
                }
            }
        }
    }
    calls.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        tb.cmp(ta)
    });
    calls.truncate(limit);
    calls
}

pub(crate) fn open_readonly_db(db_path: &Path) -> Result<Connection, String> {
    if !db_path.is_file() {
        return Err(format!("db not found: {}", db_path.display()));
    }
    // On Windows, opening a WAL-mode SQLite DB with SQLITE_OPEN_READ_ONLY can fail
    // with SQLITE_CANTOPEN during prepare when SQLite must open/map `-shm`.
    // Open read-write (without CREATE) and enforce `PRAGMA query_only = ON;` so reads
    // stay strictly non-mutating, falling back to READ_ONLY for OS read-only files.
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .or_else(|_| {
        Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    })
    .map_err(|e| format!("open sqlite failed: {}", e))?;
    let _ = conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS));
    let _ = conn.execute_batch("PRAGMA query_only = ON; PRAGMA cache_size = -1024; PRAGMA temp_store = MEMORY;");
    Ok(conn)
}

pub(crate) fn open_readwrite_db(db_path: &Path) -> Result<Connection, String> {
    if !db_path.is_file() {
        return Err(format!("db not found: {}", db_path.display()));
    }
    let conn = Connection::open(db_path).map_err(|e| format!("open rw sqlite failed: {}", e))?;
    let _ = conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS));
    let _ = conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA cache_size = -1024; PRAGMA temp_store = MEMORY;",
    );
    Ok(conn)
}

/// Reads SQLite `PRAGMA data_version;` from `runs/runtime.db` for cross-process change detection.
pub fn read_runtime_db_data_version(data_dir: &Path) -> Option<i64> {
    let db_path = data_dir.join("runs").join("runtime.db");
    let conn = open_readonly_db(&db_path).ok()?;
    conn.query_row("PRAGMA data_version;", [], |r| r.get::<_, i64>(0))
        .ok()
}

/// Opens a persistent read-only handle suitable for polling `PRAGMA data_version;`
/// (SQLite only bumps `data_version` relative to a connection that remains open).
pub struct DbVersionWatcher {
    db_path: PathBuf,
    conn: Option<Connection>,
    last_version: i64,
}

impl DbVersionWatcher {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            db_path: data_dir.join("runs").join("runtime.db"),
            conn: None,
            last_version: -1,
        }
    }

    /// Returns `Some(new_version)` when an external connection committed to `runtime.db`.
    pub fn poll_changed(&mut self) -> Option<i64> {
        if self.conn.is_none() {
            if !self.db_path.is_file() {
                return None;
            }
            let conn = open_readonly_db(&self.db_path).ok()?;
            // Persistent watcher only queries PRAGMA data_version; keep minimal page cache.
            let _ = conn.execute_batch("PRAGMA cache_size = -128;");
            let ver = conn
                .query_row("PRAGMA data_version;", [], |r| r.get::<_, i64>(0))
                .ok()?;
            self.last_version = ver;
            self.conn = Some(conn);
            return None;
        }
        let ver = self
            .conn
            .as_ref()?
            .query_row("PRAGMA data_version;", [], |r| r.get::<_, i64>(0))
            .ok();
        match ver {
            Some(v) if v != self.last_version => {
                self.last_version = v;
                Some(v)
            }
            Some(_) => None,
            None => {
                self.conn = None;
                None
            }
        }
    }
}

fn parse_json_or(raw: Option<String>, fallback: Value) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or(fallback)
}

pub fn list_threads(data_dir: &Path, scope_kind: &str) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(json!({ "threads": [], "_engine": "rust-native" }));
    }
    let conn = open_readonly_db(&db_path)?;

    let filter_scope = scope_kind.trim();
    let sql = if filter_scope.is_empty() || filter_scope == "all" {
        "SELECT session_id, run_id, step_id, scope_kind, title, project_id, cwd, worktree_path, \
         provider_id, acp_session_id, status, permission_policy, supervision_mode, \
         agent_info_json, config_options_json, usage_json, error, created_at, updated_at, closed_at \
         FROM supervisor_sessions ORDER BY updated_at DESC LIMIT 120"
    } else {
        "SELECT session_id, run_id, step_id, scope_kind, title, project_id, cwd, worktree_path, \
         provider_id, acp_session_id, status, permission_policy, supervision_mode, \
         agent_info_json, config_options_json, usage_json, error, created_at, updated_at, closed_at \
         FROM supervisor_sessions WHERE scope_kind = ?1 ORDER BY updated_at DESC LIMIT 120"
    };

    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("prepare threads failed: {}", e))?;
    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        let session_id: String = row.get(0)?;
        let run_id: Option<String> = row.get(1)?;
        let step_id: Option<String> = row.get(2)?;
        let sk: String = row.get(3)?;
        let title: String = row.get(4)?;
        let project_id: Option<String> = row.get(5)?;
        let cwd: Option<String> = row.get(6)?;
        let worktree_path: Option<String> = row.get(7)?;
        let provider_id: String = row.get(8)?;
        let acp_session_id: Option<String> = row.get(9)?;
        let status: String = row.get(10)?;
        let permission_policy: String = row.get(11)?;
        let supervision_mode: String = row.get(12)?;
        let agent_info_raw: Option<String> = row.get(13)?;
        let config_raw: Option<String> = row.get(14)?;
        let usage_raw: Option<String> = row.get(15)?;
        let error: Option<String> = row.get(16)?;
        let created_at: String = row.get(17)?;
        let updated_at: String = row.get(18)?;
        let closed_at: Option<String> = row.get(19)?;

        Ok(json!({
            "session_id": session_id,
            "run_id": run_id,
            "step_id": step_id,
            "scope_kind": sk,
            "title": title,
            "project_id": project_id,
            "cwd": cwd,
            "worktree_path": worktree_path,
            "provider_id": provider_id,
            "acp_session_id": acp_session_id,
            "status": status,
            "permission_policy": permission_policy,
            "supervision_mode": supervision_mode,
            "agent_info": parse_json_or(agent_info_raw, json!({})),
            "config_options": parse_json_or(config_raw, json!([])),
            "usage": parse_json_or(usage_raw, json!({})),
            "error": error,
            "created_at": created_at,
            "updated_at": updated_at,
            "closed_at": closed_at,
            "is_live": false,
            "live": false,
        }))
    };

    let rows_iter = if filter_scope.is_empty() || filter_scope == "all" {
        stmt.query_map([], mapper)
    } else {
        stmt.query_map([filter_scope], mapper)
    }
    .map_err(|e| format!("query threads failed: {}", e))?;

    let mut threads = Vec::new();
    for item in rows_iter.flatten() {
        threads.push(item);
    }

    Ok(json!({ "threads": threads, "_engine": "rust-native" }))
}

pub fn list_run_summaries(data_dir: &Path, limit: usize) -> Result<Value, String> {
    list_run_summaries_filtered(data_dir, limit, None)
}

pub fn list_run_summaries_filtered(
    data_dir: &Path,
    limit: usize,
    search: Option<&str>,
) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(json!({ "items": [], "total": 0, "_engine": "rust-native" }));
    }
    let conn = open_readonly_db(&db_path)?;
    let lim = (limit.clamp(1, 200)) as i64;
    let q = search.map(str::trim).filter(|s| !s.is_empty());

    let (sql, like_param) = if let Some(s) = q {
        (
            "SELECT r.run_id, r.workflow_id, r.workflow_version, r.status, r.trigger_source, \
             r.current_step_id, r.created_at, r.started_at, r.finished_at, r.duration_ms, \
             r.summary, r.suspend_info_json, \
             (SELECT COUNT(*) FROM run_steps s WHERE s.run_id = r.run_id) AS total_steps, \
             (SELECT COUNT(*) FROM run_steps s WHERE s.run_id = r.run_id AND s.status IN ('SUCCEEDED', 'SKIPPED')) AS completed_steps \
             FROM runs r \
             WHERE r.run_id LIKE ?1 OR r.workflow_id LIKE ?1 OR r.summary LIKE ?1 OR r.status LIKE ?1 \
             ORDER BY r.created_at DESC LIMIT ?2",
            Some(format!("%{}%", s)),
        )
    } else {
        (
            "SELECT r.run_id, r.workflow_id, r.workflow_version, r.status, r.trigger_source, \
             r.current_step_id, r.created_at, r.started_at, r.finished_at, r.duration_ms, \
             r.summary, r.suspend_info_json, \
             (SELECT COUNT(*) FROM run_steps s WHERE s.run_id = r.run_id) AS total_steps, \
             (SELECT COUNT(*) FROM run_steps s WHERE s.run_id = r.run_id AND s.status IN ('SUCCEEDED', 'SKIPPED')) AS completed_steps \
             FROM runs r ORDER BY r.created_at DESC LIMIT ?1",
            None,
        )
    };

    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| format!("prepare runs failed: {}", e))?;

    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
        let suspend_raw: Option<String> = row.get(11)?;
        Ok(json!({
            "run_id": row.get::<_, String>(0)?,
            "workflow_id": row.get::<_, String>(1)?,
            "workflow_version": row.get::<_, String>(2)?,
            "status": row.get::<_, String>(3)?,
            "trigger_source": row.get::<_, String>(4)?,
            "current_step_id": row.get::<_, Option<String>>(5)?,
            "created_at": row.get::<_, String>(6)?,
            "started_at": row.get::<_, Option<String>>(7)?,
            "finished_at": row.get::<_, Option<String>>(8)?,
            "duration_ms": row.get::<_, Option<i64>>(9)?,
            "summary": row.get::<_, String>(10)?,
            "suspend_info": parse_json_or(suspend_raw, json!({})),
            "total_steps": row.get::<_, i64>(12)?,
            "completed_steps": row.get::<_, i64>(13)?,
        }))
    };

    let rows = if let Some(ref lp) = like_param {
        stmt.query_map(rusqlite::params![lp, lim], mapper)
    } else {
        stmt.query_map(rusqlite::params![lim], mapper)
    }
    .map_err(|e| format!("query runs failed: {}", e))?;

    let mut out = Vec::new();
    for r in rows.flatten() {
        out.push(r);
    }
    let total: i64 = if let Some(ref lp) = like_param {
        conn.query_row(
            "SELECT COUNT(*) FROM runs WHERE run_id LIKE ?1 OR workflow_id LIKE ?1 OR summary LIKE ?1 OR status LIKE ?1",
            [lp],
            |r| r.get(0),
        )
        .unwrap_or(out.len() as i64)
    } else {
        conn.query_row("SELECT COUNT(*) FROM runs", [], |r| r.get(0))
            .unwrap_or(out.len() as i64)
    };
    Ok(json!({ "items": out, "total": total, "_engine": "rust-native" }))
}

pub fn count_waiting_human_runs(data_dir: &Path) -> i64 {
    let db_path = data_dir.join("runs").join("runtime.db");
    let Ok(conn) = open_readonly_db(&db_path) else {
        return 0;
    };
    conn.query_row(
        "SELECT COUNT(*) FROM runs WHERE status = 'WAITING_HUMAN'",
        [],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
}

pub fn count_pending_proposals(data_dir: &Path) -> i64 {
    let db_path = data_dir.join("runs").join("runtime.db");
    let Ok(conn) = open_readonly_db(&db_path) else {
        return 0;
    };
    conn.query_row(
        "SELECT COUNT(*) FROM evolution_proposals WHERE status = 'PENDING'",
        [],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
}

pub fn count_programs(data_dir: &Path) -> i64 {
    let db_path = data_dir.join("runs").join("runtime.db");
    let Ok(conn) = open_readonly_db(&db_path) else {
        return 0;
    };
    conn.query_row("SELECT COUNT(*) FROM programs", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
}

pub fn count_pending_board_reviews(data_dir: &Path) -> i64 {
    let db_path = data_dir.join("runs").join("runtime.db");
    let Ok(conn) = open_readonly_db(&db_path) else {
        return 0;
    };
    conn.query_row(
        "SELECT COUNT(*) FROM program_board_reviews WHERE status = 'PENDING_HUMAN'",
        [],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
}

pub fn list_memories(
    data_dir: &Path,
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    include_invalidated: bool,
    limit: usize,
) -> Result<Value, String> {
    crate::memory::list_memories(
        data_dir,
        scope.as_deref(),
        project_id.as_deref(),
        kind.as_deref(),
        include_invalidated,
        limit,
    )
}

pub fn list_proposals(data_dir: &Path) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Value::Array(Vec::new()));
    }
    let conn = open_readonly_db(&db_path)?;

    let mut stmt = conn
        .prepare(
            "SELECT proposal_id, run_id, kind, title, rationale, target_file, payload_json, \
             status, created_at, reviewed_at, review_note \
             FROM evolution_proposals ORDER BY created_at DESC LIMIT 100",
        )
        .map_err(|e| format!("prepare proposals failed: {}", e))?;

    let rows = stmt
        .query_map([], |row| {
            let payload_raw: Option<String> = row.get(6)?;
            Ok(json!({
                "proposal_id": row.get::<_, String>(0)?,
                "run_id": row.get::<_, Option<String>>(1)?,
                "kind": row.get::<_, String>(2)?,
                "title": row.get::<_, String>(3)?,
                "rationale": row.get::<_, String>(4)?,
                "target_file": row.get::<_, String>(5)?,
                "payload": parse_json_or(payload_raw, json!({})),
                "status": row.get::<_, String>(7)?,
                "created_at": row.get::<_, String>(8)?,
                "reviewed_at": row.get::<_, Option<String>>(9)?,
                "review_note": row.get::<_, String>(10)?,
            }))
        })
        .map_err(|e| format!("query proposals failed: {}", e))?;

    let mut out = Vec::new();
    for r in rows.flatten() {
        out.push(r);
    }
    Ok(Value::Array(out))
}

pub fn rename_thread(data_dir: &Path, session_id: &str, title: &str) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    let conn = open_readwrite_db(&db_path)?;
    let affected = conn
        .execute(
            "UPDATE supervisor_sessions SET title = ?1 WHERE session_id = ?2",
            rusqlite::params![title.trim(), session_id],
        )
        .map_err(|e| format!("rename thread failed: {}", e))?;
    if affected == 0 {
        return Err(format!("session not found: {}", session_id));
    }
    Ok(json!({
        "session": {
            "session_id": session_id,
            "title": title.trim(),
        },
        "_engine": "rust-native",
    }))
}

pub fn delete_thread(data_dir: &Path, session_id: &str) -> Result<Value, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(json!({ "ok": true, "session_id": session_id, "_engine": "rust-native" }));
    }
    let conn = open_readwrite_db(&db_path)?;
    let _ = conn.execute(
        "DELETE FROM supervisor_events WHERE session_id = ?1",
        [session_id],
    );
    conn.execute(
        "DELETE FROM supervisor_sessions WHERE session_id = ?1",
        [session_id],
    )
    .map_err(|e| format!("delete thread failed: {}", e))?;
    Ok(json!({
        "ok": true,
        "session_id": session_id,
        "_engine": "rust-native",
    }))
}

pub fn delete_memory(data_dir: &Path, memory_id: &str) -> Result<Value, String> {
    let deleted = crate::memory::delete_memory_checked(data_dir, memory_id)?;
    if !deleted {
        return Err(format!("Memory not found: {}", memory_id));
    }
    Ok(json!({
        "ok": true,
        "memory_id": memory_id,
        "_engine": "rust-native",
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn create_memory(
    data_dir: &Path,
    title: String,
    content: String,
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    tags: Option<Vec<String>>,
    importance: Option<i64>,
    supersede_id: Option<String>,
) -> Result<Value, String> {
    let mem = crate::memory::add_memory(
        data_dir,
        crate::memory::MemoryCreateInput {
            title,
            content,
            scope,
            project_id,
            kind,
            tags,
            importance,
            supersede_id,
            confidence: Some(0.95),
            auto_dedupe: true,
            ..Default::default()
        },
    )?;
    Ok(json!({ "ok": true, "memory": mem, "_engine": "rust-native" }))
}

#[allow(clippy::too_many_arguments)]
pub fn update_memory(
    data_dir: &Path,
    memory_id: &str,
    title: Option<String>,
    content: Option<String>,
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    tags: Option<Vec<String>>,
    importance: Option<i64>,
) -> Result<Value, String> {
    let mem = crate::memory::update_memory(
        data_dir,
        memory_id,
        crate::memory::MemoryUpdateInput {
            title,
            content,
            scope,
            project_id,
            kind,
            tags,
            importance,
            confidence: None,
        },
    )?;
    Ok(json!({ "ok": true, "memory": mem, "_engine": "rust-native" }))
}

pub fn invalidate_memory(data_dir: &Path, memory_id: &str) -> Result<Value, String> {
    let mem = crate::memory::invalidate_memory(data_dir, memory_id)?;
    Ok(json!({ "ok": true, "memory": mem, "_engine": "rust-native" }))
}

pub fn restore_memory(data_dir: &Path, memory_id: &str) -> Result<Value, String> {
    let mem = crate::memory::restore_memory(data_dir, memory_id)?;
    Ok(json!({ "ok": true, "memory": mem, "_engine": "rust-native" }))
}

pub fn extract_session_memory(data_dir: &Path, session_id: &str) -> Result<Value, String> {
    crate::memory::extract_from_session(data_dir, session_id)
}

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

CREATE INDEX IF NOT EXISTS idx_sup_sessions_run ON supervisor_sessions(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sup_events_session ON supervisor_events(session_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_bot_runs_bot ON bot_runs(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prog_units_prog ON program_units(program_id);
CREATE INDEX IF NOT EXISTS idx_prog_slices_unit ON program_slices(program_id, unit_id, slice_order ASC);
CREATE INDEX IF NOT EXISTS idx_prog_board_prog ON program_board_reviews(program_id, created_at DESC);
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

// ---- Runs / Steps / Artifacts / Locks / Proposals / Bots Typed Records ----

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct ToolCallRecord {
    pub call_id: String,
    pub run_id: String,
    pub step_id: String,
    pub tool_id: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub risk: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub args_summary: Value,
    #[serde(default)]
    pub result_summary: Value,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct StepRecord {
    pub step_id: String,
    pub name: String,
    #[serde(default = "default_step_kind")]
    pub kind: String,
    pub risk: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub stage: i64,
    #[serde(default = "default_exec_mode")]
    pub execution_mode: String,
    pub status: String,
    #[serde(default)]
    pub attempt: i64,
    #[serde(default)]
    pub rework_count: i64,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub output: Value,
    pub error: Option<String>,
    pub suspend_reason: Option<String>,
    #[serde(default)]
    pub suspend_payload: Value,
    #[serde(default)]
    pub tool_calls: Vec<ToolCallRecord>,
}

fn default_step_kind() -> String {
    "script".to_string()
}

fn default_exec_mode() -> String {
    "serial".to_string()
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct ArtifactRecord {
    pub artifact_id: String,
    pub run_id: String,
    pub step_id: String,
    pub name: String,
    pub kind: String,
    pub path: String,
    #[serde(default)]
    pub cloud_safe: bool,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub parent_ids: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct RunRecord {
    pub run_id: String,
    pub workflow_id: String,
    pub workflow_version: String,
    pub status: String,
    pub trigger_source: String,
    #[serde(default)]
    pub params: Value,
    pub current_step_id: Option<String>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub suspend_info: Value,
    #[serde(default)]
    pub graph_snapshot: Value,
    #[serde(default)]
    pub steps: Vec<StepRecord>,
    #[serde(default)]
    pub artifacts: Vec<ArtifactRecord>,
    #[serde(default)]
    pub logs: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct LockRecord {
    pub resource: String,
    pub owner_run_id: String,
    pub step_id: String,
    pub acquired_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ProposalRecord {
    pub proposal_id: String,
    pub run_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub rationale: String,
    pub target_file: String,
    #[serde(default)]
    pub payload: Value,
    pub status: String,
    pub created_at: String,
    pub reviewed_at: Option<String>,
    #[serde(default)]
    pub review_note: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
pub struct BotRunRecord {
    pub bot_run_id: String,
    pub bot_id: String,
    pub trigger_kind: String,
    #[serde(default)]
    pub trigger_detail: String,
    pub status: String,
    #[serde(default = "default_target_kind")]
    pub target_kind: String,
    pub target_ref_id: Option<String>,
    #[serde(default)]
    pub summary: String,
    pub error: Option<String>,
    #[serde(default = "default_true")]
    pub prefilter_matched: bool,
    #[serde(default)]
    pub prefilter_detail: String,
    pub duration_ms: Option<i64>,
    #[serde(default = "default_delivery_mode")]
    pub delivery_mode: String,
    pub session_id: Option<String>,
    pub run_id: Option<String>,
    pub gate_id: Option<String>,
    #[serde(default)]
    pub is_dry_run: bool,
    pub created_at: String,
    pub finished_at: Option<String>,
}

fn default_target_kind() -> String {
    "workflow".to_string()
}

fn default_true() -> bool {
    true
}

fn default_delivery_mode() -> String {
    "gate_review".to_string()
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BotStateRecord {
    pub bot_id: String,
    pub enabled_override: Option<bool>,
    pub last_triggered_at: Option<String>,
    pub last_cron_minute: Option<String>,
    pub watch_snapshot: Value,
    pub runtime_status: String,
    pub last_heartbeat_at: Option<String>,
    pub today_hits: i64,
    pub today_date: Option<String>,
    pub last_error: Option<String>,
    pub updated_at: Option<String>,
}

/// Atomically transitions a run's status if it matches `expected_status` (cross-process SQLite CAS).
pub fn compare_and_set_run_status(
    data_dir: &Path,
    run_id: &str,
    expected_status: &str,
    new_status: &str,
) -> Result<bool, String> {
    let conn = ensure_runtime_tables(data_dir)?;
    conn.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| format!("begin immediate failed: {}", e))?;
    let res = conn.execute(
        "UPDATE runs SET status = ?1 WHERE run_id = ?2 AND status = ?3",
        rusqlite::params![new_status, run_id, expected_status],
    );
    match res {
        Ok(affected) => {
            let _ = conn.execute_batch("COMMIT;");
            Ok(affected == 1)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(format!("cas run status failed: {}", e))
        }
    }
}

pub fn save_run(data_dir: &Path, run: &RunRecord) -> Result<(), String> {
    let conn = ensure_runtime_tables(data_dir)?;
    conn.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| format!("begin save_run failed: {}", e))?;
    let res: Result<(), String> = (|| {
        let params_json = serde_json::to_string(&run.params).unwrap_or_else(|_| "{}".to_string());
        let suspend_json =
            serde_json::to_string(&run.suspend_info).unwrap_or_else(|_| "{}".to_string());
        let logs_json = serde_json::to_string(&run.logs).unwrap_or_else(|_| "[]".to_string());
        let snap_json =
            serde_json::to_string(&run.graph_snapshot).unwrap_or_else(|_| "{}".to_string());
        conn.execute(
            "INSERT INTO runs (
                run_id, workflow_id, workflow_version, status, trigger_source,
                params_json, current_step_id, created_at, started_at, finished_at,
                duration_ms, summary, suspend_info_json, logs_json, graph_snapshot_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(run_id) DO UPDATE SET
                status=excluded.status,
                params_json=excluded.params_json,
                current_step_id=excluded.current_step_id,
                started_at=excluded.started_at,
                finished_at=excluded.finished_at,
                duration_ms=excluded.duration_ms,
                summary=excluded.summary,
                suspend_info_json=excluded.suspend_info_json,
                logs_json=excluded.logs_json,
                graph_snapshot_json=excluded.graph_snapshot_json",
            rusqlite::params![
                run.run_id,
                run.workflow_id,
                run.workflow_version,
                run.status,
                run.trigger_source,
                params_json,
                run.current_step_id,
                run.created_at,
                run.started_at,
                run.finished_at,
                run.duration_ms,
                run.summary,
                suspend_json,
                logs_json,
                snap_json,
            ],
        )
        .map_err(|e| format!("upsert run failed: {}", e))?;

        for (idx, step) in run.steps.iter().enumerate() {
            let deps_json =
                serde_json::to_string(&step.depends_on).unwrap_or_else(|_| "[]".to_string());
            let out_json =
                serde_json::to_string(&step.output).unwrap_or_else(|_| "{}".to_string());
            let sp_json =
                serde_json::to_string(&step.suspend_payload).unwrap_or_else(|_| "{}".to_string());
            let tc_json =
                serde_json::to_string(&step.tool_calls).unwrap_or_else(|_| "[]".to_string());
            conn.execute(
                "INSERT INTO run_steps (
                    run_id, step_order, step_id, name, kind, risk, depends_on_json, stage,
                    execution_mode, status, attempt, rework_count, started_at, finished_at, duration_ms,
                    output_json, error, suspend_reason, suspend_payload_json, tool_calls_json
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
                 ON CONFLICT(run_id, step_id) DO UPDATE SET
                    kind=excluded.kind,
                    depends_on_json=excluded.depends_on_json,
                    stage=excluded.stage,
                    execution_mode=excluded.execution_mode,
                    status=excluded.status,
                    attempt=excluded.attempt,
                    rework_count=excluded.rework_count,
                    started_at=excluded.started_at,
                    finished_at=excluded.finished_at,
                    duration_ms=excluded.duration_ms,
                    output_json=excluded.output_json,
                    error=excluded.error,
                    suspend_reason=excluded.suspend_reason,
                    suspend_payload_json=excluded.suspend_payload_json,
                    tool_calls_json=excluded.tool_calls_json",
                rusqlite::params![
                    run.run_id,
                    idx as i64,
                    step.step_id,
                    step.name,
                    step.kind,
                    step.risk,
                    deps_json,
                    step.stage,
                    step.execution_mode,
                    step.status,
                    step.attempt,
                    step.rework_count,
                    step.started_at,
                    step.finished_at,
                    step.duration_ms,
                    out_json,
                    step.error,
                    step.suspend_reason,
                    sp_json,
                    tc_json,
                ],
            )
            .map_err(|e| format!("upsert run_step failed: {}", e))?;
        }

        for art in &run.artifacts {
            let pids_json =
                serde_json::to_string(&art.parent_ids).unwrap_or_else(|_| "[]".to_string());
            conn.execute(
                "INSERT OR REPLACE INTO artifacts (
                    artifact_id, run_id, step_id, name, kind, path,
                    cloud_safe, summary, parent_ids_json, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                rusqlite::params![
                    art.artifact_id,
                    art.run_id,
                    art.step_id,
                    art.name,
                    art.kind,
                    art.path,
                    if art.cloud_safe { 1i64 } else { 0i64 },
                    art.summary,
                    pids_json,
                    art.created_at,
                ],
            )
            .map_err(|e| format!("upsert artifact failed: {}", e))?;
        }
        Ok(())
    })();
    match res {
        Ok(()) => {
            let _ = conn.execute_batch("COMMIT;");
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

fn load_run_with_conn(conn: &Connection, run_id: &str) -> Result<Option<RunRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT run_id, workflow_id, workflow_version, status, trigger_source, params_json, \
             current_step_id, created_at, started_at, finished_at, duration_ms, summary, \
             suspend_info_json, logs_json, graph_snapshot_json \
             FROM runs WHERE run_id = ?1",
        )
        .map_err(|e| format!("prepare get_run failed: {}", e))?;
    let mut rows = stmt
        .query_map([run_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<String>>(9)?,
                r.get::<_, Option<i64>>(10)?,
                r.get::<_, Option<String>>(11)?,
                r.get::<_, Option<String>>(12)?,
                r.get::<_, Option<String>>(13)?,
                r.get::<_, Option<String>>(14)?,
            ))
        })
        .map_err(|e| format!("query get_run failed: {}", e))?;
    let Some(Ok(rr)) = rows.next() else {
        return Ok(None);
    };

    let mut step_stmt = conn
        .prepare(
            "SELECT step_id, name, kind, risk, depends_on_json, stage, execution_mode, \
             status, attempt, rework_count, started_at, finished_at, duration_ms, \
             output_json, error, suspend_reason, suspend_payload_json, tool_calls_json \
             FROM run_steps WHERE run_id = ?1 ORDER BY step_order ASC",
        )
        .map_err(|e| format!("prepare get steps failed: {}", e))?;
    let steps: Vec<StepRecord> = step_stmt
        .query_map([run_id], |s| {
            let deps_raw: Option<String> = s.get(4)?;
            let out_raw: Option<String> = s.get(13)?;
            let sp_raw: Option<String> = s.get(16)?;
            let tc_raw: Option<String> = s.get(17)?;
            let depends_on: Vec<String> = deps_raw
                .and_then(|x| serde_json::from_str(&x).ok())
                .unwrap_or_default();
            let tool_calls: Vec<ToolCallRecord> = tc_raw
                .and_then(|x| serde_json::from_str(&x).ok())
                .unwrap_or_default();
            Ok(StepRecord {
                step_id: s.get(0)?,
                name: s.get(1)?,
                kind: s.get::<_, Option<String>>(2)?.unwrap_or_else(default_step_kind),
                risk: s.get(3)?,
                depends_on,
                stage: s.get::<_, Option<i64>>(5)?.unwrap_or(0),
                execution_mode: s.get::<_, Option<String>>(6)?.unwrap_or_else(default_exec_mode),
                status: s.get(7)?,
                attempt: s.get::<_, Option<i64>>(8)?.unwrap_or(0),
                rework_count: s.get::<_, Option<i64>>(9)?.unwrap_or(0),
                started_at: s.get(10)?,
                finished_at: s.get(11)?,
                duration_ms: s.get(12)?,
                output: parse_json_or(out_raw, json!({})),
                error: s.get(14)?,
                suspend_reason: s.get(15)?,
                suspend_payload: parse_json_or(sp_raw, json!({})),
                tool_calls,
            })
        })
        .map_err(|e| format!("query steps failed: {}", e))?
        .flatten()
        .collect();

    let mut art_stmt = conn
        .prepare(
            "SELECT artifact_id, run_id, step_id, name, kind, path, cloud_safe, summary, parent_ids_json, created_at \
             FROM artifacts WHERE run_id = ?1 ORDER BY created_at ASC",
        )
        .map_err(|e| format!("prepare get artifacts failed: {}", e))?;
    let artifacts: Vec<ArtifactRecord> = art_stmt
        .query_map([run_id], |a| {
            let pids_raw: Option<String> = a.get(8)?;
            let parent_ids: Vec<String> = pids_raw
                .and_then(|x| serde_json::from_str(&x).ok())
                .unwrap_or_default();
            Ok(ArtifactRecord {
                artifact_id: a.get(0)?,
                run_id: a.get(1)?,
                step_id: a.get(2)?,
                name: a.get(3)?,
                kind: a.get(4)?,
                path: a.get(5)?,
                cloud_safe: a.get::<_, i64>(6).unwrap_or(0) != 0,
                summary: a.get::<_, Option<String>>(7)?.unwrap_or_default(),
                parent_ids,
                created_at: a.get(9)?,
            })
        })
        .map_err(|e| format!("query artifacts failed: {}", e))?
        .flatten()
        .collect();

    let logs: Vec<String> = rr
        .13
        .and_then(|x| serde_json::from_str(&x).ok())
        .unwrap_or_default();

    Ok(Some(RunRecord {
        run_id: rr.0,
        workflow_id: rr.1,
        workflow_version: rr.2,
        status: rr.3,
        trigger_source: rr.4,
        params: parse_json_or(rr.5, json!({})),
        current_step_id: rr.6,
        created_at: rr.7,
        started_at: rr.8,
        finished_at: rr.9,
        duration_ms: rr.10,
        summary: rr.11.unwrap_or_default(),
        suspend_info: parse_json_or(rr.12, json!({})),
        graph_snapshot: parse_json_or(rr.14, json!({})),
        steps,
        artifacts,
        logs,
    }))
}

pub fn get_run(data_dir: &Path, run_id: &str) -> Result<Option<RunRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    load_run_with_conn(&conn, run_id)
}

pub fn list_runs(
    data_dir: &Path,
    limit: usize,
    status: Option<&str>,
) -> Result<Vec<RunRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let lim = limit.clamp(1, 200) as i64;
    let ids: Vec<String> = if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn
            .prepare("SELECT run_id FROM runs WHERE status = ?1 ORDER BY created_at DESC LIMIT ?2")
            .map_err(|e| format!("prepare list_runs failed: {}", e))?;
        let rows = stmt
            .query_map(rusqlite::params![st, lim], |r| r.get::<_, String>(0))
            .map_err(|e| format!("query list_runs failed: {}", e))?;
        rows.flatten().collect()
    } else {
        let mut stmt = conn
            .prepare("SELECT run_id FROM runs ORDER BY created_at DESC LIMIT ?1")
            .map_err(|e| format!("prepare list_runs failed: {}", e))?;
        let rows = stmt
            .query_map(rusqlite::params![lim], |r| r.get::<_, String>(0))
            .map_err(|e| format!("query list_runs failed: {}", e))?;
        rows.flatten().collect()
    };
    let mut out = Vec::new();
    for rid in ids {
        if let Ok(Some(rec)) = load_run_with_conn(&conn, &rid) {
            out.push(rec);
        }
    }
    Ok(out)
}

pub fn delete_run_checked(data_dir: &Path, run_id: &str) -> Result<bool, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(false);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let _ = conn.execute("DELETE FROM resource_locks WHERE owner_run_id = ?1", [run_id]);
    let affected = conn
        .execute("DELETE FROM runs WHERE run_id = ?1", [run_id])
        .map_err(|e| format!("delete run failed: {}", e))?;
    Ok(affected > 0)
}

// ---- Resource Locks ----

pub fn acquire_lock(
    data_dir: &Path,
    resource: &str,
    owner_run_id: &str,
    step_id: &str,
    ttl_seconds: i64,
) -> Result<(bool, LockRecord), String> {
    let conn = ensure_runtime_tables(data_dir)?;
    let now_iso = utc_now_iso();
    let expires_iso = utc_now_plus_secs_iso(ttl_seconds.max(1));
    conn.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| format!("begin acquire_lock failed: {}", e))?;
    let res = (|| -> Result<(bool, LockRecord), String> {
        let _ = conn.execute("DELETE FROM resource_locks WHERE expires_at <= ?1", [&now_iso]);
        let existing: Option<LockRecord> = conn
            .query_row(
                "SELECT resource, owner_run_id, step_id, acquired_at, expires_at \
                 FROM resource_locks WHERE resource = ?1",
                [resource],
                |r| {
                    Ok(LockRecord {
                        resource: r.get(0)?,
                        owner_run_id: r.get(1)?,
                        step_id: r.get(2)?,
                        acquired_at: r.get(3)?,
                        expires_at: r.get(4)?,
                    })
                },
            )
            .ok();
        if let Some(holder) = existing {
            if holder.owner_run_id != owner_run_id {
                return Ok((false, holder));
            }
        }
        conn.execute(
            "INSERT INTO resource_locks (resource, owner_run_id, step_id, acquired_at, expires_at) \
             VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT(resource) DO UPDATE SET \
                owner_run_id=excluded.owner_run_id, \
                step_id=excluded.step_id, \
                acquired_at=excluded.acquired_at, \
                expires_at=excluded.expires_at",
            rusqlite::params![resource, owner_run_id, step_id, now_iso, expires_iso],
        )
        .map_err(|e| format!("upsert lock failed: {}", e))?;
        Ok((
            true,
            LockRecord {
                resource: resource.to_string(),
                owner_run_id: owner_run_id.to_string(),
                step_id: step_id.to_string(),
                acquired_at: now_iso,
                expires_at: expires_iso,
            },
        ))
    })();
    match res {
        Ok(pair) => {
            let _ = conn.execute_batch("COMMIT;");
            Ok(pair)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

pub fn release_lock(
    data_dir: &Path,
    resource: &str,
    owner_run_id: Option<&str>,
) -> Result<bool, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(false);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let affected = if let Some(owner) = owner_run_id {
        conn.execute(
            "DELETE FROM resource_locks WHERE resource = ?1 AND owner_run_id = ?2",
            rusqlite::params![resource, owner],
        )
    } else {
        conn.execute("DELETE FROM resource_locks WHERE resource = ?1", [resource])
    }
    .map_err(|e| format!("release lock failed: {}", e))?;
    Ok(affected > 0)
}

pub fn list_locks(data_dir: &Path) -> Result<Vec<LockRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let now_iso = utc_now_iso();
    let _ = conn.execute("DELETE FROM resource_locks WHERE expires_at <= ?1", [&now_iso]);
    let mut stmt = conn
        .prepare(
            "SELECT resource, owner_run_id, step_id, acquired_at, expires_at \
             FROM resource_locks ORDER BY acquired_at ASC",
        )
        .map_err(|e| format!("prepare list_locks failed: {}", e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(LockRecord {
                resource: r.get(0)?,
                owner_run_id: r.get(1)?,
                step_id: r.get(2)?,
                acquired_at: r.get(3)?,
                expires_at: r.get(4)?,
            })
        })
        .map_err(|e| format!("query list_locks failed: {}", e))?;
    Ok(rows.flatten().collect())
}

pub fn renew_lock(
    data_dir: &Path,
    resource: &str,
    ttl_seconds: i64,
) -> Result<Option<LockRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let expires_iso = utc_now_plus_secs_iso(ttl_seconds.clamp(30, 86400 * 7));
    let affected = conn
        .execute(
            "UPDATE resource_locks SET expires_at = ?1 WHERE resource = ?2",
            rusqlite::params![expires_iso, resource],
        )
        .map_err(|e| format!("renew lock failed: {}", e))?;
    if affected == 0 {
        return Ok(None);
    }
    let rec = conn
        .query_row(
            "SELECT resource, owner_run_id, step_id, acquired_at, expires_at \
             FROM resource_locks WHERE resource = ?1",
            [resource],
            |r| {
                Ok(LockRecord {
                    resource: r.get(0)?,
                    owner_run_id: r.get(1)?,
                    step_id: r.get(2)?,
                    acquired_at: r.get(3)?,
                    expires_at: r.get(4)?,
                })
            },
        )
        .ok();
    Ok(rec)
}

pub fn prune_expired_locks(data_dir: &Path) -> Result<usize, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(0);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let now_iso = utc_now_iso();
    let affected = conn
        .execute("DELETE FROM resource_locks WHERE expires_at <= ?1", [&now_iso])
        .map_err(|e| format!("prune locks failed: {}", e))?;
    Ok(affected)
}

// ---- Evolution Proposals ----

pub fn save_proposal(data_dir: &Path, proposal: &ProposalRecord) -> Result<(), String> {
    let conn = ensure_runtime_tables(data_dir)?;
    let payload_json =
        serde_json::to_string(&proposal.payload).unwrap_or_else(|_| "{}".to_string());
    conn.execute(
        "INSERT INTO evolution_proposals (
            proposal_id, run_id, kind, title, rationale, target_file,
            payload_json, status, created_at, reviewed_at, review_note
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(proposal_id) DO UPDATE SET
            status=excluded.status,
            reviewed_at=excluded.reviewed_at,
            review_note=excluded.review_note",
        rusqlite::params![
            proposal.proposal_id,
            proposal.run_id,
            proposal.kind,
            proposal.title,
            proposal.rationale,
            proposal.target_file,
            payload_json,
            proposal.status,
            proposal.created_at,
            proposal.reviewed_at,
            proposal.review_note,
        ],
    )
    .map_err(|e| format!("save_proposal failed: {}", e))?;
    Ok(())
}

pub fn get_proposal(data_dir: &Path, proposal_id: &str) -> Result<Option<ProposalRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let mut stmt = conn
        .prepare(
            "SELECT proposal_id, run_id, kind, title, rationale, target_file, \
             payload_json, status, created_at, reviewed_at, review_note \
             FROM evolution_proposals WHERE proposal_id = ?1",
        )
        .map_err(|e| format!("prepare get_proposal failed: {}", e))?;
    let mut rows = stmt
        .query_map([proposal_id], |row| {
            let payload_raw: Option<String> = row.get(6)?;
            Ok(ProposalRecord {
                proposal_id: row.get(0)?,
                run_id: row.get(1)?,
                kind: row.get(2)?,
                title: row.get(3)?,
                rationale: row.get(4)?,
                target_file: row.get(5)?,
                payload: parse_json_or(payload_raw, json!({})),
                status: row.get(7)?,
                created_at: row.get(8)?,
                reviewed_at: row.get(9)?,
                review_note: row.get::<_, Option<String>>(10)?.unwrap_or_default(),
            })
        })
        .map_err(|e| format!("query get_proposal failed: {}", e))?;
    match rows.next() {
        Some(Ok(p)) => Ok(Some(p)),
        Some(Err(e)) => Err(format!("read proposal failed: {}", e)),
        None => Ok(None),
    }
}

pub fn list_proposals_typed(
    data_dir: &Path,
    status: Option<&str>,
) -> Result<Vec<ProposalRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<ProposalRecord> {
        let payload_raw: Option<String> = row.get(6)?;
        Ok(ProposalRecord {
            proposal_id: row.get(0)?,
            run_id: row.get(1)?,
            kind: row.get(2)?,
            title: row.get(3)?,
            rationale: row.get(4)?,
            target_file: row.get(5)?,
            payload: parse_json_or(payload_raw, json!({})),
            status: row.get(7)?,
            created_at: row.get(8)?,
            reviewed_at: row.get(9)?,
            review_note: row.get::<_, Option<String>>(10)?.unwrap_or_default(),
        })
    };
    if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn
            .prepare(
                "SELECT proposal_id, run_id, kind, title, rationale, target_file, \
                 payload_json, status, created_at, reviewed_at, review_note \
                 FROM evolution_proposals WHERE status = ?1 ORDER BY created_at DESC LIMIT 200",
            )
            .map_err(|e| format!("prepare list_proposals failed: {}", e))?;
        let rows = stmt
            .query_map([st], mapper)
            .map_err(|e| format!("query list_proposals failed: {}", e))?;
        Ok(rows.flatten().collect())
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT proposal_id, run_id, kind, title, rationale, target_file, \
                 payload_json, status, created_at, reviewed_at, review_note \
                 FROM evolution_proposals ORDER BY created_at DESC LIMIT 200",
            )
            .map_err(|e| format!("prepare list_proposals failed: {}", e))?;
        let rows = stmt
            .query_map([], mapper)
            .map_err(|e| format!("query list_proposals failed: {}", e))?;
        Ok(rows.flatten().collect())
    }
}

// ---- Automated Bots State & Runs ----

pub fn save_bot_run(data_dir: &Path, rec: &BotRunRecord) -> Result<(), String> {
    let conn = ensure_runtime_tables(data_dir)?;
    conn.execute(
        "INSERT INTO bot_runs (
            bot_run_id, bot_id, trigger_kind, trigger_detail, status,
            target_kind, target_ref_id, summary, error,
            prefilter_matched, prefilter_detail, duration_ms, delivery_mode,
            session_id, run_id, gate_id, is_dry_run,
            created_at, finished_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
         ON CONFLICT(bot_run_id) DO UPDATE SET
            status=excluded.status,
            target_ref_id=excluded.target_ref_id,
            summary=excluded.summary,
            error=excluded.error,
            prefilter_matched=excluded.prefilter_matched,
            prefilter_detail=excluded.prefilter_detail,
            duration_ms=excluded.duration_ms,
            delivery_mode=excluded.delivery_mode,
            session_id=excluded.session_id,
            run_id=excluded.run_id,
            gate_id=excluded.gate_id,
            is_dry_run=excluded.is_dry_run,
            finished_at=excluded.finished_at",
        rusqlite::params![
            rec.bot_run_id,
            rec.bot_id,
            rec.trigger_kind,
            rec.trigger_detail,
            rec.status,
            rec.target_kind,
            rec.target_ref_id,
            rec.summary,
            rec.error,
            if rec.prefilter_matched { 1i64 } else { 0i64 },
            rec.prefilter_detail,
            rec.duration_ms,
            rec.delivery_mode,
            rec.session_id,
            rec.run_id,
            rec.gate_id,
            if rec.is_dry_run { 1i64 } else { 0i64 },
            rec.created_at,
            rec.finished_at,
        ],
    )
    .map_err(|e| format!("save_bot_run failed: {}", e))?;
    Ok(())
}

pub fn list_bot_runs(
    data_dir: &Path,
    bot_id: Option<&str>,
    status: Option<&str>,
    limit: usize,
) -> Result<Vec<BotRunRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    if let Some(bid) = bot_id.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(bid.to_string());
        clauses.push(format!("bot_id = ?{}", params.len()));
    }
    if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(st.to_string());
        clauses.push(format!("status = ?{}", params.len()));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let sql = format!(
        "SELECT bot_run_id, bot_id, trigger_kind, trigger_detail, status, \
         target_kind, target_ref_id, summary, error, prefilter_matched, prefilter_detail, \
         duration_ms, delivery_mode, session_id, run_id, gate_id, is_dry_run, created_at, finished_at \
         FROM bot_runs {} ORDER BY created_at DESC LIMIT {}",
        where_sql,
        limit.clamp(1, 300)
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("prepare list_bot_runs failed: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params.iter()), |r| {
            Ok(BotRunRecord {
                bot_run_id: r.get(0)?,
                bot_id: r.get(1)?,
                trigger_kind: r.get(2)?,
                trigger_detail: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                status: r.get(4)?,
                target_kind: r.get::<_, Option<String>>(5)?.unwrap_or_else(default_target_kind),
                target_ref_id: r.get(6)?,
                summary: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                error: r.get(8)?,
                prefilter_matched: r.get::<_, Option<i64>>(9)?.unwrap_or(1) != 0,
                prefilter_detail: r.get::<_, Option<String>>(10)?.unwrap_or_default(),
                duration_ms: r.get(11)?,
                delivery_mode: r.get::<_, Option<String>>(12)?.unwrap_or_else(default_delivery_mode),
                session_id: r.get(13)?,
                run_id: r.get(14)?,
                gate_id: r.get(15)?,
                is_dry_run: r.get::<_, Option<i64>>(16)?.unwrap_or(0) != 0,
                created_at: r.get(17)?,
                finished_at: r.get(18)?,
            })
        })
        .map_err(|e| format!("query list_bot_runs failed: {}", e))?;
    Ok(rows.flatten().collect())
}

pub fn get_bot_state(data_dir: &Path, bot_id: &str) -> Result<BotStateRecord, String> {
    let conn = ensure_runtime_tables(data_dir)?;
    let row = conn.query_row(
        "SELECT bot_id, enabled_override, last_triggered_at, last_cron_minute, \
         watch_snapshot_json, runtime_status, last_heartbeat_at, today_hits, today_date, last_error, updated_at \
         FROM bot_state WHERE bot_id = ?1",
        [bot_id],
        |r| {
            let enabled_opt: Option<i64> = r.get(1)?;
            let snap_raw: Option<String> = r.get(4)?;
            Ok(BotStateRecord {
                bot_id: r.get(0)?,
                enabled_override: enabled_opt.map(|v| v != 0),
                last_triggered_at: r.get(2)?,
                last_cron_minute: r.get(3)?,
                watch_snapshot: parse_json_or(snap_raw, json!({})),
                runtime_status: r.get::<_, Option<String>>(5)?.unwrap_or_else(|| "paused".to_string()),
                last_heartbeat_at: r.get(6)?,
                today_hits: r.get::<_, Option<i64>>(7)?.unwrap_or(0),
                today_date: r.get(8)?,
                last_error: r.get(9)?,
                updated_at: r.get(10)?,
            })
        },
    );
    Ok(row.unwrap_or_else(|_| BotStateRecord {
        bot_id: bot_id.to_string(),
        enabled_override: None,
        last_triggered_at: None,
        last_cron_minute: None,
        watch_snapshot: json!({}),
        runtime_status: "paused".to_string(),
        last_heartbeat_at: None,
        today_hits: 0,
        today_date: None,
        last_error: None,
        updated_at: None,
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn save_bot_state(
    data_dir: &Path,
    bot_id: &str,
    enabled_override: Option<bool>,
    last_triggered_at: Option<&str>,
    last_cron_minute: Option<&str>,
    watch_snapshot: Option<&Value>,
    runtime_status: Option<&str>,
    last_heartbeat_at: Option<&str>,
    today_hits: Option<i64>,
    today_date: Option<&str>,
    last_error: Option<&str>,
    clear_last_error: bool,
) -> Result<(), String> {
    let cur = get_bot_state(data_dir, bot_id)?;
    let eff_enabled = enabled_override.or(cur.enabled_override);
    let eff_last_trig = last_triggered_at.map(String::from).or(cur.last_triggered_at);
    let eff_last_cron = last_cron_minute.map(String::from).or(cur.last_cron_minute);
    let eff_snap = watch_snapshot.cloned().unwrap_or(cur.watch_snapshot);
    let eff_rt = runtime_status.map(String::from).unwrap_or(cur.runtime_status);
    let eff_hb = last_heartbeat_at.map(String::from).or(cur.last_heartbeat_at);
    let eff_hits = today_hits.unwrap_or(cur.today_hits);
    let eff_date = today_date.map(String::from).or(cur.today_date);
    let eff_err = if clear_last_error {
        None
    } else {
        last_error.map(String::from).or(cur.last_error)
    };
    let now_iso = utc_now_iso();
    let snap_json = serde_json::to_string(&eff_snap).unwrap_or_else(|_| "{}".to_string());
    let conn = ensure_runtime_tables(data_dir)?;
    conn.execute(
        "INSERT INTO bot_state (
            bot_id, enabled_override, last_triggered_at, last_cron_minute,
            watch_snapshot_json, runtime_status, last_heartbeat_at,
            today_hits, today_date, last_error, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(bot_id) DO UPDATE SET
            enabled_override=excluded.enabled_override,
            last_triggered_at=excluded.last_triggered_at,
            last_cron_minute=excluded.last_cron_minute,
            watch_snapshot_json=excluded.watch_snapshot_json,
            runtime_status=excluded.runtime_status,
            last_heartbeat_at=excluded.last_heartbeat_at,
            today_hits=excluded.today_hits,
            today_date=excluded.today_date,
            last_error=excluded.last_error,
            updated_at=excluded.updated_at",
        rusqlite::params![
            bot_id,
            eff_enabled.map(|b| if b { 1i64 } else { 0i64 }),
            eff_last_trig,
            eff_last_cron,
            snap_json,
            eff_rt,
            eff_hb,
            eff_hits,
            eff_date,
            eff_err,
            now_iso,
        ],
    )
    .map_err(|e| format!("save_bot_state failed: {}", e))?;
    Ok(())
}

/// Ensures `supervisor_sessions` & `supervisor_events` exist (legacy helper retained).
pub fn list_supervisor_sessions_for_run(
    data_dir: &Path,
    run_id: &str,
    limit: usize,
) -> Result<Vec<SupervisorSessionRow>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = open_readonly_db(&db_path)?;
    let lim = limit.clamp(1, 200) as i64;
    let mut stmt = match conn.prepare(
        "SELECT session_id, run_id, step_id, scope_kind, title, project_id, cwd, worktree_path, \
         provider_id, acp_session_id, status, permission_policy, supervision_mode, \
         agent_info_json, config_options_json, usage_json, error, created_at, updated_at, closed_at \
         FROM supervisor_sessions WHERE run_id = ?1 ORDER BY updated_at DESC, created_at DESC LIMIT ?2",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt
        .query_map(rusqlite::params![run_id, lim], row_to_supervisor_session)
        .map_err(|e| format!("query run supervisor sessions failed: {}", e))?;
    Ok(rows.flatten().collect())
}

fn row_to_supervisor_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<SupervisorSessionRow> {
    let agent_info_raw: Option<String> = row.get(13)?;
    let config_raw: Option<String> = row.get(14)?;
    let usage_raw: Option<String> = row.get(15)?;
    Ok(SupervisorSessionRow {
        session_id: row.get(0)?,
        run_id: row.get(1)?,
        step_id: row.get(2)?,
        scope_kind: row
            .get::<_, Option<String>>(3)?
            .unwrap_or_else(|| "run_supervisor".to_string()),
        title: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        project_id: row.get(5)?,
        cwd: row.get(6)?,
        worktree_path: row.get(7)?,
        provider_id: row.get(8)?,
        acp_session_id: row.get(9)?,
        status: row.get(10)?,
        permission_policy: row
            .get::<_, Option<String>>(11)?
            .unwrap_or_else(|| "ask_all".to_string()),
        supervision_mode: row
            .get::<_, Option<String>>(12)?
            .unwrap_or_else(|| "triage".to_string()),
        agent_info: parse_json_or(agent_info_raw, json!({})),
        config_options: parse_json_or(config_raw, json!([])),
        usage: parse_json_or(usage_raw, json!({})),
        error: row.get(16)?,
        created_at: row.get(17)?,
        updated_at: row.get(18)?,
        closed_at: row.get(19)?,
    })
}

pub fn save_supervisor_session(
    data_dir: &Path,
    rec: &mut SupervisorSessionRow,
) -> Result<(), String> {
    let conn = ensure_supervisor_tables(data_dir)?;
    rec.updated_at = utc_now_iso();
    let agent_info_json =
        serde_json::to_string(&rec.agent_info).unwrap_or_else(|_| "{}".to_string());
    let config_json =
        serde_json::to_string(&rec.config_options).unwrap_or_else(|_| "[]".to_string());
    let usage_json = serde_json::to_string(&rec.usage).unwrap_or_else(|_| "{}".to_string());

    conn.execute(
        "INSERT INTO supervisor_sessions (
            session_id, run_id, step_id, scope_kind, title, project_id, cwd, worktree_path,
            provider_id, acp_session_id, status, permission_policy, supervision_mode,
            agent_info_json, config_options_json, usage_json, error, created_at, updated_at, closed_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
         ON CONFLICT(session_id) DO UPDATE SET
            run_id=excluded.run_id,
            step_id=excluded.step_id,
            scope_kind=excluded.scope_kind,
            title=excluded.title,
            project_id=excluded.project_id,
            cwd=excluded.cwd,
            worktree_path=excluded.worktree_path,
            provider_id=excluded.provider_id,
            acp_session_id=excluded.acp_session_id,
            status=excluded.status,
            permission_policy=excluded.permission_policy,
            supervision_mode=excluded.supervision_mode,
            agent_info_json=excluded.agent_info_json,
            config_options_json=excluded.config_options_json,
            usage_json=excluded.usage_json,
            error=excluded.error,
            updated_at=excluded.updated_at,
            closed_at=excluded.closed_at",
        rusqlite::params![
            rec.session_id,
            rec.run_id,
            rec.step_id,
            rec.scope_kind,
            rec.title,
            rec.project_id,
            rec.cwd,
            rec.worktree_path,
            rec.provider_id,
            rec.acp_session_id,
            rec.status,
            rec.permission_policy,
            rec.supervision_mode,
            agent_info_json,
            config_json,
            usage_json,
            rec.error,
            rec.created_at,
            rec.updated_at,
            rec.closed_at,
        ],
    )
    .map_err(|e| format!("save supervisor_session failed: {}", e))?;
    Ok(())
}

/// One-time / idempotent self-healing backfill for sessions created before v2.0.11 fixed
/// `save_supervisor_session` omitting `provider_id` in `ON CONFLICT(session_id) DO UPDATE`.
/// Aligns `supervisor_sessions.provider_id` with the latest `provider_switched` event's
/// `to_provider` without touching messages, `acp_session_id`, or `PRAGMA user_version`.
pub fn repair_switched_session_providers(data_dir: &Path) -> Result<usize, String> {
    let conn = ensure_supervisor_tables(data_dir)?;
    let mut stmt = conn
        .prepare(
            "SELECT s.session_id, s.provider_id,
                    (SELECT e.payload_json FROM supervisor_events e
                     WHERE e.session_id = s.session_id AND e.kind = 'provider_switched'
                     ORDER BY e.event_id DESC LIMIT 1) AS last_sw
             FROM supervisor_sessions s
             WHERE EXISTS (
                 SELECT 1 FROM supervisor_events e
                 WHERE e.session_id = s.session_id AND e.kind = 'provider_switched'
             )",
        )
        .map_err(|e| format!("prepare repair_switched_session_providers failed: {}", e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| format!("query repair_switched_session_providers failed: {}", e))?;

    let mut fixes: Vec<(String, String)> = Vec::new();
    for item in rows.flatten() {
        let (sid, cur_pid, last_sw_opt) = item;
        if let Some(raw) = last_sw_opt {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(to_pid) = v
                    .get("to_provider")
                    .and_then(|x| x.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if to_pid != cur_pid {
                        fixes.push((sid, to_pid.to_string()));
                    }
                }
            }
        }
    }
    drop(stmt);

    let mut repaired = 0usize;
    for (sid, to_pid) in fixes {
        if conn
            .execute(
                "UPDATE supervisor_sessions SET provider_id = ?1 WHERE session_id = ?2",
                rusqlite::params![to_pid, sid],
            )
            .is_ok()
        {
            repaired += 1;
        }
    }
    Ok(repaired)
}

pub fn get_supervisor_session(
    data_dir: &Path,
    session_id: &str,
) -> Result<Option<SupervisorSessionRow>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = open_readonly_db(&db_path)?;
    let mut stmt = match conn.prepare(
        "SELECT session_id, run_id, step_id, scope_kind, title, project_id, cwd, worktree_path, \
         provider_id, acp_session_id, status, permission_policy, supervision_mode, \
         agent_info_json, config_options_json, usage_json, error, created_at, updated_at, closed_at \
         FROM supervisor_sessions WHERE session_id = ?1",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(None),
    };
    let mut rows = stmt
        .query_map([session_id], row_to_supervisor_session)
        .map_err(|e| format!("query supervisor_session failed: {}", e))?;
    match rows.next() {
        Some(Ok(r)) => Ok(Some(r)),
        Some(Err(e)) => Err(format!("read supervisor_session failed: {}", e)),
        None => Ok(None),
    }
}

pub fn list_supervisor_sessions(
    data_dir: &Path,
    scope_kind: Option<&str>,
    project_id: Option<&str>,
    limit: usize,
) -> Result<Vec<SupervisorSessionRow>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = open_readonly_db(&db_path)?;
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    if let Some(sc) = scope_kind.map(str::trim).filter(|s| !s.is_empty() && *s != "all") {
        params.push(sc.to_string());
        clauses.push(format!("scope_kind = ?{}", params.len()));
    }
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(pid.to_string());
        clauses.push(format!("project_id = ?{}", params.len()));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let lim = limit.clamp(1, 200);
    let sql = format!(
        "SELECT session_id, run_id, step_id, scope_kind, title, project_id, cwd, worktree_path, \
         provider_id, acp_session_id, status, permission_policy, supervision_mode, \
         agent_info_json, config_options_json, usage_json, error, created_at, updated_at, closed_at \
         FROM supervisor_sessions {} ORDER BY updated_at DESC, created_at DESC LIMIT {}",
        where_sql, lim
    );
    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt
        .query_map(
            rusqlite::params_from_iter(params.iter()),
            row_to_supervisor_session,
        )
        .map_err(|e| format!("query supervisor_sessions failed: {}", e))?;
    let mut out = Vec::new();
    for item in rows.flatten() {
        out.push(item);
    }
    Ok(out)
}

pub fn append_supervisor_event(
    data_dir: &Path,
    session_id: &str,
    run_id: Option<&str>,
    step_id: Option<&str>,
    kind: &str,
    payload: &Value,
) -> Result<SupervisorEventRow, String> {
    let conn = ensure_supervisor_tables(data_dir)?;
    let now_iso = utc_now_iso();
    let next_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM supervisor_events WHERE session_id = ?1",
            [session_id],
            |r| r.get(0),
        )
        .unwrap_or(1);
    let payload_json = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    conn.execute(
        "INSERT INTO supervisor_events (session_id, run_id, step_id, seq, kind, payload_json, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![session_id, run_id, step_id, next_seq, kind, payload_json, now_iso],
    )
    .map_err(|e| format!("append supervisor_event failed: {}", e))?;
    let event_id = conn.last_insert_rowid();
    Ok(SupervisorEventRow {
        event_id,
        session_id: session_id.to_string(),
        run_id: run_id.map(String::from),
        step_id: step_id.map(String::from),
        seq: next_seq,
        kind: kind.to_string(),
        payload: payload.clone(),
        created_at: now_iso,
    })
}

pub fn list_supervisor_events(
    data_dir: &Path,
    session_id: &str,
    after_seq: i64,
    limit: usize,
) -> Result<Vec<SupervisorEventRow>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = open_readonly_db(&db_path)?;
    let lim = limit.clamp(1, 1000) as i64;
    let mut stmt = match conn.prepare(
        "SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
         FROM supervisor_events WHERE session_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let rows = stmt
        .query_map(rusqlite::params![session_id, after_seq, lim], |row| {
            let payload_raw: Option<String> = row.get(6)?;
            Ok(SupervisorEventRow {
                event_id: row.get(0)?,
                session_id: row.get(1)?,
                run_id: row.get(2)?,
                step_id: row.get(3)?,
                seq: row.get(4)?,
                kind: row.get(5)?,
                payload: parse_json_or(payload_raw, json!({})),
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| format!("query supervisor_events failed: {}", e))?;
    let mut out = Vec::new();
    for item in rows.flatten() {
        out.push(item);
    }
    Ok(out)
}

/// Fetches the latest `limit` events in ascending `seq` order so long conversations
/// never silently truncate newest replies on reload.
/// Returns `(events_asc, total_count, has_more_earlier)`.
pub fn list_latest_supervisor_events(
    data_dir: &Path,
    session_id: &str,
    limit: usize,
) -> Result<(Vec<SupervisorEventRow>, usize, bool), String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok((Vec::new(), 0, false));
    }
    let conn = open_readonly_db(&db_path)?;
    let total: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM supervisor_events WHERE session_id = ?1",
            rusqlite::params![session_id],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0) as usize;
    if total == 0 {
        return Ok((Vec::new(), 0, false));
    }
    let lim = limit.clamp(1, 2000) as i64;
    let mut stmt = match conn.prepare(
        "SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
         FROM ( \
           SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
           FROM supervisor_events WHERE session_id = ?1 ORDER BY seq DESC LIMIT ?2 \
         ) ORDER BY seq ASC",
    ) {
        Ok(s) => s,
        Err(_) => return Ok((Vec::new(), total, false)),
    };
    let rows = stmt
        .query_map(rusqlite::params![session_id, lim], |row| {
            let payload_raw: Option<String> = row.get(6)?;
            Ok(SupervisorEventRow {
                event_id: row.get(0)?,
                session_id: row.get(1)?,
                run_id: row.get(2)?,
                step_id: row.get(3)?,
                seq: row.get(4)?,
                kind: row.get(5)?,
                payload: parse_json_or(payload_raw, json!({})),
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| format!("query latest supervisor_events failed: {}", e))?;
    let mut out = Vec::new();
    for item in rows.flatten() {
        out.push(item);
    }
    let has_more = total > out.len();
    Ok((out, total, has_more))
}

/// Fetches up to `limit` earlier events strictly before `before_seq` (returned ascending).
pub fn list_supervisor_events_before(
    data_dir: &Path,
    session_id: &str,
    before_seq: i64,
    limit: usize,
) -> Result<(Vec<SupervisorEventRow>, bool), String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok((Vec::new(), false));
    }
    let conn = open_readonly_db(&db_path)?;
    let lim = limit.clamp(1, 1000) as i64;
    let mut stmt = match conn.prepare(
        "SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
         FROM ( \
           SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
           FROM supervisor_events WHERE session_id = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3 \
         ) ORDER BY seq ASC",
    ) {
        Ok(s) => s,
        Err(_) => return Ok((Vec::new(), false)),
    };
    let rows = stmt
        .query_map(rusqlite::params![session_id, before_seq, lim + 1], |row| {
            let payload_raw: Option<String> = row.get(6)?;
            Ok(SupervisorEventRow {
                event_id: row.get(0)?,
                session_id: row.get(1)?,
                run_id: row.get(2)?,
                step_id: row.get(3)?,
                seq: row.get(4)?,
                kind: row.get(5)?,
                payload: parse_json_or(payload_raw, json!({})),
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| format!("query earlier supervisor_events failed: {}", e))?;
    let mut out = Vec::new();
    for item in rows.flatten() {
        out.push(item);
    }
    let has_more = out.len() > lim as usize;
    if has_more {
        out.remove(0);
    }
    Ok((out, has_more))
}

pub fn delete_supervisor_events_from(
    data_dir: &Path,
    session_id: &str,
    from_seq: i64,
) -> Result<usize, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(0);
    }
    let conn = open_readwrite_db(&db_path)?;
    let affected = conn
        .execute(
            "DELETE FROM supervisor_events WHERE session_id = ?1 AND seq >= ?2",
            rusqlite::params![session_id, from_seq],
        )
        .map_err(|e| format!("delete supervisor_events failed: {}", e))?;
    Ok(affected)
}

pub fn delete_supervisor_session_checked(
    data_dir: &Path,
    session_id: &str,
) -> Result<bool, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(false);
    }
    let conn = open_readwrite_db(&db_path)?;
    let _ = conn.execute(
        "DELETE FROM supervisor_events WHERE session_id = ?1",
        [session_id],
    );
    let affected = conn
        .execute(
            "DELETE FROM supervisor_sessions WHERE session_id = ?1",
            [session_id],
        )
        .map_err(|e| format!("delete supervisor_session failed: {}", e))?;
    Ok(affected > 0)
}

/// Builds a compact token-budgeted memory block from `runs/memory.db` for ACP session preambles.
pub fn build_memory_preamble(
    data_dir: &Path,
    project_id: Option<&str>,
    max_items: usize,
    max_chars: usize,
) -> String {
    crate::memory::build_memory_preamble(data_dir, project_id, "", max_items, max_chars)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn memory_crud_and_multithreaded_wal_contention_succeeds() {
        let dir = Arc::new(std::env::temp_dir().join(format!("ade_store_{}", uuid::Uuid::new_v4())));
        fs::create_dir_all(dir.join("runs")).unwrap();

        // Seed memory DB and verify CRUD + invalidate + restore
        let c = create_memory(
            &dir,
            "SPI clock rule".to_string(),
            "Always verify SPI prescaler".to_string(),
            Some("project".to_string()),
            Some("p1".to_string()),
            Some("directive".to_string()),
            Some(vec!["spi".to_string()]),
            Some(5),
            None,
        )
        .unwrap();
        let mid = c["memory"]["id"].as_str().unwrap().to_string();

        let _ = invalidate_memory(&dir, &mid).unwrap();
        let active = list_memories(&dir, None, None, None, false, 50).unwrap();
        assert_eq!(active["memories"].as_array().unwrap().len(), 0);
        let _ = restore_memory(&dir, &mid).unwrap();
        let active2 = list_memories(&dir, None, None, None, false, 50).unwrap();
        assert_eq!(active2["memories"].as_array().unwrap().len(), 1);

        // Concurrent WAL writers & readers (verify busy_timeout prevents SQLITE_BUSY)
        let mut handles = Vec::new();
        for t in 0..6 {
            let d = Arc::clone(&dir);
            handles.push(thread::spawn(move || {
                for i in 0..8 {
                    let res = create_memory(
                        &d,
                        format!("t{}-m{}", t, i),
                        format!("content {} {}", t, i),
                        Some("global".to_string()),
                        None,
                        Some("fact".to_string()),
                        None,
                        Some(3),
                        None,
                    );
                    assert!(res.is_ok(), "concurrent write failed: {:?}", res.err());
                    let _ = list_memories(&d, None, None, None, false, 100).unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let all = list_memories(&dir, None, None, None, false, 200).unwrap();
        assert_eq!(all["stats"]["total"].as_i64().unwrap(), 1 + 48);

        let _ = fs::remove_dir_all(&*dir);
    }

    #[test]
    fn db_version_watcher_detects_external_commits() {
        let dir = std::env::temp_dir().join(format!("ade_ver_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let db_path = dir.join("runs").join("runtime.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE runs (run_id TEXT PRIMARY KEY, workflow_id TEXT, status TEXT);",
        )
        .unwrap();

        let mut watcher = DbVersionWatcher::new(&dir);
        assert_eq!(watcher.poll_changed(), None);
        assert_eq!(watcher.poll_changed(), None);

        conn.execute(
            "INSERT INTO runs (run_id, workflow_id, status) VALUES ('r1', 'wf', 'RUNNING')",
            [],
        )
        .unwrap();
        assert!(watcher.poll_changed().is_some());
        assert_eq!(watcher.poll_changed(), None);

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_readonly_db_reads_wal_and_blocks_writes() {
        let dir = std::env::temp_dir().join(format!("ade_wal_ro_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();
        let db_path = dir.join("runs").join("memory.db");
        {
            let writer = Connection::open(&db_path).unwrap();
            writer
                .execute_batch(
                    "PRAGMA journal_mode=WAL;
                     CREATE TABLE memories (
                         id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'global',
                         project_id TEXT, kind TEXT NOT NULL DEFAULT 'fact',
                         title TEXT NOT NULL, content TEXT NOT NULL,
                         entities_json TEXT NOT NULL DEFAULT '[]',
                         tags_json TEXT NOT NULL DEFAULT '[]',
                         confidence REAL NOT NULL DEFAULT 0.85,
                         importance INTEGER NOT NULL DEFAULT 3,
                         source_session_id TEXT, valid_from TEXT NOT NULL,
                         valid_until TEXT, superseded_by TEXT,
                         access_count INTEGER NOT NULL DEFAULT 0,
                         last_accessed_at TEXT, created_at TEXT NOT NULL,
                         updated_at TEXT NOT NULL
                     );
                     INSERT INTO memories (id, title, content, valid_from, created_at, updated_at)
                     VALUES ('m1', 'T', 'C', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
                )
                .unwrap();
        }
        // Read works even after writer closed / WAL checkpointed
        let res = list_memories(&dir, None, None, None, false, 10).unwrap();
        assert_eq!(res["memories"].as_array().unwrap().len(), 1);
        // Query-only guard rejects accidental writes
        let ro = open_readonly_db(&db_path).unwrap();
        assert!(ro.execute("DELETE FROM memories WHERE id = 'm1'", []).is_err());
        drop(ro);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resource_lock_acquire_renew_prune_and_release_works() {
        let dir = std::env::temp_dir().join(format!("ade_locks_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();

        let (ok, rec) = acquire_lock(&dir, "env:staging", "manual", "维护窗口", 600).unwrap();
        assert!(ok);
        assert_eq!(rec.resource, "env:staging");

        // Contested lock by another owner fails without releasing
        let (ok2, holder) = acquire_lock(&dir, "env:staging", "run_other", "step1", 600).unwrap();
        assert!(!ok2);
        assert_eq!(holder.owner_run_id, "manual");

        // Renew extends lease
        let renewed = renew_lock(&dir, "env:staging", 3600).unwrap().unwrap();
        assert_ne!(renewed.expires_at, rec.expires_at);

        // Manually insert an expired lock and verify prune cleans only expired rows
        {
            let conn = ensure_runtime_tables(&dir).unwrap();
            conn.execute(
                "INSERT INTO resource_locks (resource, owner_run_id, step_id, acquired_at, expires_at) \
                 VALUES ('repo:expired', 'manual', 'old', '2020-01-01T00:00:00Z', '2020-01-01T00:10:00Z')",
                [],
            )
            .unwrap();
        }
        let pruned = prune_expired_locks(&dir).unwrap();
        assert_eq!(pruned, 1);
        let active = list_locks(&dir).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].resource, "env:staging");

        // Release
        assert!(release_lock(&dir, "env:staging", None).unwrap());
        assert!(list_locks(&dir).unwrap().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
