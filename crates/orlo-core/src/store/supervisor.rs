use super::{
    ensure_supervisor_tables, open_readonly_db, open_readwrite_db, parse_json_or,
    SupervisorEventRow, SupervisorSessionRow,
};
use crate::settings::utc_now_iso;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageSearchHit {
    pub event_id: i64,
    pub session_id: String,
    pub seq: i64,
    pub role: String,
    pub thread_title: String,
    pub project_id: Option<String>,
    pub provider_id: String,
    pub snippet: String,
    pub created_at: String,
}

fn strip_workflow_context_blocks(raw: &str) -> String {
    let start_tag = "[WORKFLOW_CONTEXT_ITEMS]";
    let end_tag = "[/WORKFLOW_CONTEXT_ITEMS]";
    let mut text = raw.to_string();
    while let Some(s) = text.find(start_tag) {
        if let Some(rel_e) = text[s + start_tag.len()..].find(end_tag) {
            let end_idx = s + start_tag.len() + rel_e + end_tag.len();
            text.replace_range(s..end_idx, " ");
        } else {
            break;
        }
    }
    text.trim().to_string()
}

fn extract_searchable_event_text(kind: &str, payload: &Value) -> Option<(&'static str, String)> {
    let role = match kind {
        "user_message" => "user",
        "assistant_message" => "assistant",
        _ => return None,
    };
    let raw = payload.get("text").and_then(|v| v.as_str())?;
    let cleaned = strip_workflow_context_blocks(raw);
    if cleaned.is_empty() {
        return None;
    }
    Some((role, cleaned))
}

fn index_event_into_fts(
    conn: &Connection,
    event_id: i64,
    session_id: &str,
    seq: i64,
    kind: &str,
    payload: &Value,
) {
    let Some((role, body)) = extract_searchable_event_text(kind, payload) else {
        return;
    };
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM supervisor_messages_fts WHERE event_id = ?1 LIMIT 1",
            [event_id],
            |_| Ok(true),
        )
        .unwrap_or(false);
    if exists {
        return;
    }
    let fts_tokens = crate::memory::tokenize_for_fts(&body);
    let _ = conn.execute(
        "INSERT INTO supervisor_messages_fts(event_id, session_id, seq, role, body, fts_tokens) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![event_id, session_id, seq, role, body, fts_tokens],
    );
}

fn sync_supervisor_messages_fts(conn: &Connection) {
    let last_synced: i64 = conn
        .query_row(
            "SELECT last_event_id FROM supervisor_fts_sync WHERE id = 1",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let max_event_id: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(event_id), 0) FROM supervisor_events",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if max_event_id <= last_synced {
        return;
    }
    let pending: Vec<(i64, String, i64, String, String)> = match conn.prepare(
        "SELECT event_id, session_id, seq, kind, payload_json \
         FROM supervisor_events \
         WHERE event_id > ?1 AND kind IN ('user_message', 'assistant_message') \
         ORDER BY event_id ASC",
    ) {
        Ok(mut stmt) => stmt
            .query_map([last_synced], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?.unwrap_or_else(|| "{}".to_string()),
                ))
            })
            .map(|iter| iter.flatten().collect())
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let _ = conn.execute_batch("BEGIN IMMEDIATE");
    for (event_id, session_id, seq, kind, payload_raw) in pending {
        let payload = parse_json_or(Some(payload_raw), json!({}));
        index_event_into_fts(conn, event_id, &session_id, seq, &kind, &payload);
    }
    let _ = conn.execute(
        "INSERT INTO supervisor_fts_sync(id, last_event_id) VALUES (1, ?1) \
         ON CONFLICT(id) DO UPDATE SET last_event_id = MAX(last_event_id, excluded.last_event_id)",
        [max_event_id],
    );
    let _ = conn.execute_batch("COMMIT");
}

fn build_fts_match_expr(query: &str) -> Option<String> {
    let raw_tokens = crate::memory::tokenize_for_fts(query);
    let mut seen = HashSet::new();
    let mut parts = Vec::new();
    for tok in raw_tokens.split_whitespace() {
        let cleaned = tok.replace('"', "");
        if cleaned.is_empty() || !seen.insert(cleaned.clone()) {
            continue;
        }
        if cleaned.bytes().all(|b| b.is_ascii_alphanumeric()) && cleaned.len() >= 2 {
            parts.push(format!("\"{}\"*", cleaned));
        } else {
            parts.push(format!("\"{}\"", cleaned));
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" AND "))
    }
}

fn build_message_snippet(body: &str, query: &str, max_chars: usize) -> String {
    let collapsed = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() <= max_chars {
        return collapsed;
    }
    let lower_body = collapsed.to_lowercase();
    let q_trim = query.trim().to_lowercase();
    let match_byte = lower_body.find(&q_trim).or_else(|| {
        q_trim
            .split_whitespace()
            .filter(|t| !t.is_empty())
            .find_map(|tok| lower_body.find(tok))
    });
    let match_char_idx = match_byte
        .map(|bi| lower_body[..bi].chars().count())
        .unwrap_or(0);
    let lead = max_chars / 3;
    let start = match_char_idx.saturating_sub(lead);
    let mut end = (start + max_chars).min(chars.len());
    let start = if end == chars.len() {
        chars.len().saturating_sub(max_chars)
    } else {
        start
    };
    if end < start {
        end = start;
    }
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    for ch in &chars[start..end] {
        out.push(*ch);
    }
    if end < chars.len() {
        out.push('…');
    }
    out
}

pub fn search_supervisor_messages(
    data_dir: &Path,
    query: &str,
    project_id: Option<&str>,
    scope_kind: Option<&str>,
    limit: usize,
) -> Result<Vec<MessageSearchHit>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = ensure_supervisor_tables(data_dir)?;
    sync_supervisor_messages_fts(&conn);

    let scope = scope_kind
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("thread");
    let proj_filter = project_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let lim = limit.clamp(1, 50);
    let mut hits: Vec<MessageSearchHit> = Vec::new();
    let mut seen_ids: HashSet<i64> = HashSet::new();

    if let Some(match_expr) = build_fts_match_expr(q) {
        let sql = if proj_filter.is_some() {
            "SELECT e.event_id, f.session_id, CAST(f.seq AS INTEGER), f.role, \
                    COALESCE(s.title, ''), s.project_id, COALESCE(s.provider_id, ''), f.body, e.created_at \
             FROM supervisor_messages_fts f \
             JOIN supervisor_events e ON e.event_id = CAST(f.event_id AS INTEGER) \
             JOIN supervisor_sessions s ON s.session_id = f.session_id \
             WHERE f.fts_tokens MATCH ?1 AND s.scope_kind = ?2 AND s.project_id = ?3 \
             ORDER BY bm25(supervisor_messages_fts) ASC, e.event_id DESC LIMIT ?4"
        } else {
            "SELECT e.event_id, f.session_id, CAST(f.seq AS INTEGER), f.role, \
                    COALESCE(s.title, ''), s.project_id, COALESCE(s.provider_id, ''), f.body, e.created_at \
             FROM supervisor_messages_fts f \
             JOIN supervisor_events e ON e.event_id = CAST(f.event_id AS INTEGER) \
             JOIN supervisor_sessions s ON s.session_id = f.session_id \
             WHERE f.fts_tokens MATCH ?1 AND s.scope_kind = ?2 \
             ORDER BY bm25(supervisor_messages_fts) ASC, e.event_id DESC LIMIT ?3"
        };
        let row_mapper = |r: &rusqlite::Row<'_>| {
            let body: String = r.get(7)?;
            Ok(MessageSearchHit {
                event_id: r.get(0)?,
                session_id: r.get(1)?,
                seq: r.get(2)?,
                role: r.get(3)?,
                thread_title: r.get(4)?,
                project_id: r.get(5)?,
                provider_id: r.get(6)?,
                snippet: build_message_snippet(&body, q, 120),
                created_at: r.get(8)?,
            })
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            let rows_res = if let Some(pid) = proj_filter {
                stmt.query_map(rusqlite::params![match_expr, scope, pid, lim as i64], row_mapper)
            } else {
                stmt.query_map(rusqlite::params![match_expr, scope, lim as i64], row_mapper)
            };
            if let Ok(iter) = rows_res {
                for hit in iter.flatten() {
                    if seen_ids.insert(hit.event_id) {
                        hits.push(hit);
                    }
                }
            }
        }
    }

    if hits.len() < lim {
        let q_lower = q.to_lowercase();
        let sql = if proj_filter.is_some() {
            "SELECT e.event_id, f.session_id, CAST(f.seq AS INTEGER), f.role, \
                    COALESCE(s.title, ''), s.project_id, COALESCE(s.provider_id, ''), f.body, e.created_at \
             FROM supervisor_messages_fts f \
             JOIN supervisor_events e ON e.event_id = CAST(f.event_id AS INTEGER) \
             JOIN supervisor_sessions s ON s.session_id = f.session_id \
             WHERE instr(lower(f.body), ?1) > 0 AND s.scope_kind = ?2 AND s.project_id = ?3 \
             ORDER BY e.event_id DESC LIMIT ?4"
        } else {
            "SELECT e.event_id, f.session_id, CAST(f.seq AS INTEGER), f.role, \
                    COALESCE(s.title, ''), s.project_id, COALESCE(s.provider_id, ''), f.body, e.created_at \
             FROM supervisor_messages_fts f \
             JOIN supervisor_events e ON e.event_id = CAST(f.event_id AS INTEGER) \
             JOIN supervisor_sessions s ON s.session_id = f.session_id \
             WHERE instr(lower(f.body), ?1) > 0 AND s.scope_kind = ?2 \
             ORDER BY e.event_id DESC LIMIT ?3"
        };
        let row_mapper = |r: &rusqlite::Row<'_>| {
            let body: String = r.get(7)?;
            Ok(MessageSearchHit {
                event_id: r.get(0)?,
                session_id: r.get(1)?,
                seq: r.get(2)?,
                role: r.get(3)?,
                thread_title: r.get(4)?,
                project_id: r.get(5)?,
                provider_id: r.get(6)?,
                snippet: build_message_snippet(&body, q, 120),
                created_at: r.get(8)?,
            })
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            let rows_res = if let Some(pid) = proj_filter {
                stmt.query_map(rusqlite::params![q_lower, scope, pid, lim as i64], row_mapper)
            } else {
                stmt.query_map(rusqlite::params![q_lower, scope, lim as i64], row_mapper)
            };
            if let Ok(iter) = rows_res {
                for hit in iter.flatten() {
                    if seen_ids.insert(hit.event_id) {
                        hits.push(hit);
                        if hits.len() >= lim {
                            break;
                        }
                    }
                }
            }
        }
    }

    Ok(hits)
}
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

/// Extracts normalized cumulative token counters `(uncached_input, cache_read, cache_write, output, thought, steps)`
/// from a session `usage_json` payload.
pub fn extract_cumulative_usage_counters(usage: &Value) -> (u64, u64, u64, u64, u64, u64) {
    let total_in = usage
        .get("cum_input_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("input_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let cache_read = usage
        .get("cum_cache_read_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("cache_read_tokens").and_then(|v| v.as_u64()))
        .or_else(|| usage.get("cached_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let cache_write = usage
        .get("cum_cache_write_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("cache_write_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let uncached_in = usage
        .get("cum_uncached_input_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("uncached_input_tokens").and_then(|v| v.as_u64()))
        .unwrap_or_else(|| total_in.saturating_sub(cache_read.saturating_add(cache_write)));
    let output = usage
        .get("cum_output_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("output_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let thought = usage
        .get("cum_thought_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| usage.get("thought_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let steps = usage
        .get("usage_step_count")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    (uncached_in, cache_read, cache_write, output, thought, steps)
}

/// Extracts the active model identifier from a session's `config_options` or `usage` JSON.
pub fn extract_active_model_id(config_options: &Value, usage: &Value) -> String {
    if let Some(arr) = config_options.as_array() {
        for item in arr {
            let is_model = item
                .get("category")
                .and_then(|v| v.as_str())
                .map(|s| s.eq_ignore_ascii_case("model"))
                .unwrap_or(false)
                || item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.eq_ignore_ascii_case("model"))
                    .unwrap_or(false);
            if is_model {
                if let Some(cur) = item
                    .get("currentValue")
                    .or_else(|| item.get("current_value"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return cur.to_string();
                }
            }
        }
    }
    usage
        .get("model")
        .or_else(|| usage.get("model_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string()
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

    let prev_counters = conn
        .query_row(
            "SELECT usage_json FROM supervisor_sessions WHERE session_id = ?1",
            rusqlite::params![&rec.session_id],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(|v| extract_cumulative_usage_counters(&v))
        .unwrap_or((0, 0, 0, 0, 0, 0));
    let new_counters = extract_cumulative_usage_counters(&rec.usage);
    let d_uncached = new_counters.0.saturating_sub(prev_counters.0);
    let d_cache_read = new_counters.1.saturating_sub(prev_counters.1);
    let d_cache_write = new_counters.2.saturating_sub(prev_counters.2);
    let d_output = new_counters.3.saturating_sub(prev_counters.3);
    let d_thought = new_counters.4.saturating_sub(prev_counters.4);
    let d_steps = new_counters.5.saturating_sub(prev_counters.5);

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

    // SSD hygiene: append to usage_ledger ONLY when cumulative token counters strictly advance.
    if d_uncached.saturating_add(d_cache_read).saturating_add(d_cache_write).saturating_add(d_output) > 0 {
        let model_id = extract_active_model_id(&rec.config_options, &rec.usage);
        let _ = conn.execute(
            "INSERT INTO usage_ledger (
                session_id, provider_id, model_id,
                uncached_input_tokens, cache_read_tokens, cache_write_tokens,
                output_tokens, thought_tokens, step_delta, recorded_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            rusqlite::params![
                &rec.session_id,
                &rec.provider_id,
                &model_id,
                d_uncached as i64,
                d_cache_read as i64,
                d_cache_write as i64,
                d_output as i64,
                d_thought as i64,
                d_steps as i64,
                &rec.updated_at,
            ],
        );
    }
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
    index_event_into_fts(&conn, event_id, session_id, next_seq, kind, payload);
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

/// Fetches the most recent `limit` conversational message events (`user_message`,
/// `assistant_message`, `agent_message`) in ascending `seq` order, bypassing tool-call
/// noise on long tool-heavy threads.
pub fn list_recent_supervisor_message_events(
    data_dir: &Path,
    session_id: &str,
    limit: usize,
) -> Result<Vec<SupervisorEventRow>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = open_readonly_db(&db_path)?;
    let lim = limit.clamp(1, 500) as i64;
    let mut stmt = match conn.prepare(
        "SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
         FROM ( \
           SELECT event_id, session_id, run_id, step_id, seq, kind, payload_json, created_at \
           FROM supervisor_events \
           WHERE session_id = ?1 \
             AND kind IN ('user_message', 'assistant_message', 'agent_message') \
           ORDER BY seq DESC LIMIT ?2 \
         ) ORDER BY seq ASC",
    ) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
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
        .map_err(|e| format!("query recent message supervisor_events failed: {}", e))?;
    Ok(rows.flatten().collect())
}

/// Finds the earliest substantive `user_message` in a session so semantic compaction
/// preserves the thread's original goal instead of a late short ack like "继续".
pub fn find_first_substantive_user_goal(data_dir: &Path, session_id: &str) -> Option<String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return None;
    }
    let conn = open_readonly_db(&db_path).ok()?;
    let mut stmt = conn
        .prepare(
            "SELECT payload_json FROM supervisor_events \
             WHERE session_id = ?1 AND kind = 'user_message' \
             ORDER BY seq ASC LIMIT 12",
        )
        .ok()?;
    let mut first_any: Option<String> = None;
    let rows = stmt
        .query_map([session_id], |row| row.get::<_, Option<String>>(0))
        .ok()?;
    for raw in rows.flatten().flatten() {
        let payload = parse_json_or(Some(raw), json!({}));
        let txt = payload
            .get("text")
            .or_else(|| payload.get("content"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if txt.is_empty() {
            continue;
        }
        if first_any.is_none() {
            first_any = Some(txt.to_string());
        }
        if !crate::memory::is_trivial_greeting_or_ack(txt) && txt.chars().count() >= 6 {
            return Some(txt.to_string());
        }
    }
    first_any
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
    let _ = conn.execute(
        "DELETE FROM supervisor_messages_fts WHERE session_id = ?1 AND CAST(seq AS INTEGER) >= ?2",
        rusqlite::params![session_id, from_seq],
    );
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
        "DELETE FROM supervisor_messages_fts WHERE session_id = ?1",
        [session_id],
    );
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

pub fn list_latest_provider_effort_options(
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
        if let Some(eff_opt) = crate::supervisor::extract_effort_option_from_config(&parsed) {
            out.insert(pid, eff_opt);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{delete_thread, save_supervisor_session};
    use std::fs;

    #[test]
    fn fts5_message_search_supports_cjk_substring_backfill_and_cleanup() {
        let dir = std::env::temp_dir().join(format!("ade_msg_fts_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("runs")).unwrap();

        let mut sess = SupervisorSessionRow {
            session_id: "thr_fts_1".to_string(),
            run_id: None,
            step_id: None,
            scope_kind: "thread".to_string(),
            title: "W6729 测试".to_string(),
            project_id: Some("proj-a".to_string()),
            cwd: None,
            worktree_path: None,
            provider_id: "mock-acp".to_string(),
            acp_session_id: None,
            status: "IDLE".to_string(),
            permission_policy: "ask_all".to_string(),
            supervision_mode: "dev".to_string(),
            agent_info: json!({}),
            config_options: json!([]),
            usage: json!({}),
            error: None,
            created_at: "2026-12-28T00:00:00Z".to_string(),
            updated_at: "2026-12-28T00:00:00Z".to_string(),
            closed_at: None,
        };
        save_supervisor_session(&dir, &mut sess).unwrap();

        append_supervisor_event(
            &dir,
            "thr_fts_1",
            None,
            None,
            "user_message",
            &json!({ "text": "[WORKFLOW_CONTEXT_ITEMS]\nignore_me\n[/WORKFLOW_CONTEXT_ITEMS]\n请检查 W6729 恒流输出电流" }),
        )
        .unwrap();
        let ev2 = append_supervisor_event(
            &dir,
            "thr_fts_1",
            None,
            None,
            "assistant_message",
            &json!({ "text": "已核对 Pin 21 P1.4 恒流输出实测约 20mA，建议 100 Ω 假负载" }),
        )
        .unwrap();

        // Simulate legacy unindexed row in supervisor_events before FTS existed
        {
            let conn = open_readwrite_db(&dir.join("runs").join("runtime.db")).unwrap();
            conn.execute(
                "INSERT INTO supervisor_events (session_id, run_id, step_id, seq, kind, payload_json, created_at) \
                 VALUES ('thr_fts_1', NULL, NULL, 99, 'assistant_message', ?1, '2026-12-28T01:00:00Z')",
                [json!({ "text": "历史补建索引标记 LegacyMarker987" }).to_string()],
            )
            .unwrap();
        }

        // CJK search strips wrapper block
        let cjk = search_supervisor_messages(&dir, "恒流输出", None, None, 10).unwrap();
        assert_eq!(cjk.len(), 2);
        assert!(cjk.iter().all(|h| !h.snippet.contains("ignore_me")));

        // Mid-word substring fallback ("6729" -> "W6729")
        let sub = search_supervisor_messages(&dir, "6729", None, None, 10).unwrap();
        assert_eq!(sub.len(), 1);
        assert_eq!(sub[0].role, "user");

        // Lazy backfill finds pre-existing row
        let legacy = search_supervisor_messages(&dir, "LegacyMarker987", None, None, 10).unwrap();
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0].seq, 99);

        // Rewind cleanup removes seq >= ev2.seq
        delete_supervisor_events_from(&dir, "thr_fts_1", ev2.seq).unwrap();
        assert!(search_supervisor_messages(&dir, "100 Ω", None, None, 10).unwrap().is_empty());
        assert!(search_supervisor_messages(&dir, "LegacyMarker987", None, None, 10).unwrap().is_empty());
        assert_eq!(search_supervisor_messages(&dir, "恒流输出", None, None, 10).unwrap().len(), 1);

        // Thread delete removes remaining indexed messages
        delete_thread(&dir, "thr_fts_1").unwrap();
        assert!(search_supervisor_messages(&dir, "恒流输出", None, None, 10).unwrap().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}

