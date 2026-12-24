use super::{ensure_runtime_tables, parse_json_or};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;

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

