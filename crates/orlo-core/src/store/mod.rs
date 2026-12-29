//! SQLite persistence and project registry access (100% compatible with `runtime/store.py` & `memory_store.py`).

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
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

pub(crate) fn parse_json_or(raw: Option<String>, fallback: Value) -> Value {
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
        "DELETE FROM supervisor_messages_fts WHERE session_id = ?1",
        [session_id],
    );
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

mod bots;
mod locks_proposals;
mod runs;
mod schema;
mod supervisor;

pub use bots::*;
pub use locks_proposals::*;
pub use runs::*;
pub use schema::*;
pub use supervisor::*;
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
    use std::fs;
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

        // Renew extends lease additively from existing expires_at (never shrinks a longer lock)
        let renewed = renew_lock(&dir, "env:staging", 3600).unwrap().unwrap();
        assert!(
            renewed.expires_at > rec.expires_at,
            "renew should extend past original expiry ({} > {})",
            renewed.expires_at,
            rec.expires_at
        );
        // Renewing a ~70m lock by +1800s (+30m) must extend further (~100m), not reset to 30m
        let renewed_again = renew_lock(&dir, "env:staging", 1800).unwrap().unwrap();
        assert!(
            renewed_again.expires_at > renewed.expires_at,
            "additive +30m renewal must extend beyond previous expiry ({} > {})",
            renewed_again.expires_at,
            renewed.expires_at
        );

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

    #[test]
    fn bot_failed_alerts_dismiss_single_and_all_while_preserving_history() {
        let dir = std::env::temp_dir().join(format!("ade_bot_dismiss_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();

        for (id, ts) in [("brun_1", "2026-12-24T11:51:21Z"), ("brun_2", "2026-12-24T11:51:23Z")] {
            save_bot_run(
                &dir,
                &BotRunRecord {
                    bot_run_id: id.to_string(),
                    bot_id: "github_daily_report_bot".to_string(),
                    trigger_kind: "manual".to_string(),
                    status: "FAILED".to_string(),
                    error: Some("Unknown builtin_op".to_string()),
                    created_at: ts.to_string(),
                    ..Default::default()
                },
            )
            .unwrap();
        }

        assert_eq!(list_active_failed_bot_runs(&dir, 15).unwrap().len(), 2);
        assert_eq!(dismiss_bot_run_alerts(&dir, Some("brun_1")).unwrap(), 1);
        let remaining = list_active_failed_bot_runs(&dir, 15).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].bot_run_id, "brun_2");

        assert_eq!(dismiss_bot_run_alerts(&dir, None).unwrap(), 1);
        assert!(list_active_failed_bot_runs(&dir, 15).unwrap().is_empty());
        // Full history in bot_runs remains intact for audit
        assert_eq!(list_bot_runs(&dir, None, Some("FAILED"), 15).unwrap().len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }
}
