use super::{ensure_runtime_tables, parse_json_or};
use crate::settings::utc_now_iso;
use serde_json::{json, Value};
use std::path::Path;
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
    #[serde(default)]
    pub dismissed: bool,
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


pub fn save_bot_run(data_dir: &Path, rec: &BotRunRecord) -> Result<(), String> {
    let conn = ensure_runtime_tables(data_dir)?;
    conn.execute(
        "INSERT INTO bot_runs (
            bot_run_id, bot_id, trigger_kind, trigger_detail, status,
            target_kind, target_ref_id, summary, error,
            prefilter_matched, prefilter_detail, duration_ms, delivery_mode,
            session_id, run_id, gate_id, is_dry_run, dismissed,
            created_at, finished_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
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
            if rec.dismissed { 1i64 } else { 0i64 },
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
         duration_ms, delivery_mode, session_id, run_id, gate_id, is_dry_run, COALESCE(dismissed, 0), created_at, finished_at \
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
                dismissed: r.get::<_, Option<i64>>(17)?.unwrap_or(0) != 0,
                created_at: r.get(18)?,
                finished_at: r.get(19)?,
            })
        })
        .map_err(|e| format!("query list_bot_runs failed: {}", e))?;
    Ok(rows.flatten().collect())
}

pub fn list_active_failed_bot_runs(
    data_dir: &Path,
    limit: usize,
) -> Result<Vec<BotRunRecord>, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(Vec::new());
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let sql = format!(
        "SELECT bot_run_id, bot_id, trigger_kind, trigger_detail, status, \
         target_kind, target_ref_id, summary, error, prefilter_matched, prefilter_detail, \
         duration_ms, delivery_mode, session_id, run_id, gate_id, is_dry_run, COALESCE(dismissed, 0), created_at, finished_at \
         FROM bot_runs WHERE status = 'FAILED' AND COALESCE(dismissed, 0) = 0 \
         ORDER BY created_at DESC LIMIT {}",
        limit.clamp(1, 300)
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("prepare list_active_failed_bot_runs failed: {}", e))?;
    let rows = stmt
        .query_map([], |r| {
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
                dismissed: r.get::<_, Option<i64>>(17)?.unwrap_or(0) != 0,
                created_at: r.get(18)?,
                finished_at: r.get(19)?,
            })
        })
        .map_err(|e| format!("query list_active_failed_bot_runs failed: {}", e))?;
    Ok(rows.flatten().collect())
}

pub fn dismiss_bot_run_alerts(
    data_dir: &Path,
    bot_run_id: Option<&str>,
) -> Result<usize, String> {
    let db_path = data_dir.join("runs").join("runtime.db");
    if !db_path.is_file() {
        return Ok(0);
    }
    let conn = ensure_runtime_tables(data_dir)?;
    let affected = if let Some(id) = bot_run_id.map(str::trim).filter(|s| !s.is_empty()) {
        conn.execute(
            "UPDATE bot_runs SET dismissed = 1 WHERE bot_run_id = ?1 AND status = 'FAILED' AND COALESCE(dismissed, 0) = 0",
            [id],
        )
        .map_err(|e| format!("dismiss_bot_run_alerts single failed: {}", e))?
    } else {
        conn.execute(
            "UPDATE bot_runs SET dismissed = 1 WHERE status = 'FAILED' AND COALESCE(dismissed, 0) = 0",
            [],
        )
        .map_err(|e| format!("dismiss_bot_run_alerts all failed: {}", e))?
    };
    Ok(affected)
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

