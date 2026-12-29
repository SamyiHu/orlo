use super::{ensure_runtime_tables, parse_json_or};
use crate::settings::{utc_now_iso, utc_now_plus_secs_iso};
use serde_json::{json, Value};
use std::path::Path;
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
    let add_secs = ttl_seconds.clamp(30, 86400 * 7);
    let affected = conn
        .execute(
            "UPDATE resource_locks \
             SET expires_at = strftime(\
                 '%Y-%m-%dT%H:%M:%SZ', \
                 MIN(\
                     unixepoch('now') + 604800, \
                     MAX(unixepoch('now'), COALESCE(unixepoch(expires_at), unixepoch('now'))) + ?1\
                 ), \
                 'unixepoch'\
             ) \
             WHERE resource = ?2",
            rusqlite::params![add_secs, resource],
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

