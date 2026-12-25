use super::{
    ensure_supervisor_tables, open_readonly_db, open_readwrite_db, parse_json_or,
    SupervisorEventRow, SupervisorSessionRow,
};
use crate::settings::utc_now_iso;
use serde_json::{json, Value};
use std::path::Path;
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
         FROM supervisor_sessions {} ORDER BY updated_at DESC LIMIT {}",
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

pub fn list_recent_delegation_events(
    data_dir: &Path,
    parent_session_id: Option<&str>,
    limit: usize,
) -> Result<Vec<SupervisorEventRow>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = open_readonly_db(&db_path)?;
    let lim = limit.clamp(1, 500) as i64;
    let parent_filter = parent_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sql = if parent_filter.is_some() {
        "SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
         FROM ( \
           SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
           FROM supervisor_events \
           WHERE kind = 'delegation_event' AND session_id = ?1 \
           ORDER BY event_id DESC LIMIT ?2 \
         ) ORDER BY event_id ASC"
    } else {
        "SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
         FROM ( \
           SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
           FROM supervisor_events \
           WHERE kind = 'delegation_event' \
           ORDER BY event_id DESC LIMIT ?1 \
         ) ORDER BY event_id ASC"
    };
    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SupervisorEventRow> {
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
    };
    let mut out = Vec::new();
    if let Some(psid) = parent_filter {
        let rows = stmt
            .query_map(rusqlite::params![psid, lim], map_row)
            .map_err(|e| format!("query delegation_events failed: {}", e))?;
        for item in rows.flatten() {
            out.push(item);
        }
    } else {
        let rows = stmt
            .query_map(rusqlite::params![lim], map_row)
            .map_err(|e| format!("query delegation_events failed: {}", e))?;
        for item in rows.flatten() {
            out.push(item);
        }
    }
    Ok(out)
}

pub fn list_latest_provider_config_options(
    data_dir: &Path,
) -> std::collections::HashMap<String, Value> {
    let mut out = std::collections::HashMap::new();
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return out;
    }
    let Ok(conn) = open_readonly_db(&db_path) else {
        return out;
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT provider_id, config_options_json \
         FROM supervisor_sessions \
         WHERE config_options_json IS NOT NULL AND config_options_json != '' AND config_options_json != '[]' \
         ORDER BY updated_at DESC LIMIT 200",
    ) else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    }) else {
        return out;
    };
    for (pid, cfg_raw) in rows.flatten() {
        if out.contains_key(&pid) {
            continue;
        }
        let parsed = parse_json_or(cfg_raw, json!([]));
        if let Some(opts) = parsed.as_array() {
            if let Some(model_opt) = opts.iter().find(|item| {
                let is_model = item.get("id").and_then(|v| v.as_str()) == Some("model")
                    || item.get("category").and_then(|v| v.as_str()) == Some("model");
                let has_choices = item
                    .get("options")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                is_model && has_choices
            }) {
                out.insert(pid, model_opt.clone());
            }
        }
    }
    out
}

