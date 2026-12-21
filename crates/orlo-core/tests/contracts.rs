//! Pure-Rust core contract test suite for Orlo.

use orlo_core::bots::{cron_matches, evaluate_prefilter, BotConfig, BotManager, BotPrefilterConfig};
use orlo_core::engine::RunEngine;
use orlo_core::evolution::EvolutionManager;
use orlo_core::mcp_stdio::handle_rpc_message;
use orlo_core::settings::NotifierManager;
use orlo_core::store;
use orlo_core::supervisor::SupervisorManager;
use orlo_core::swarm::{BotControlEnvelope, SpawnParams, SwarmEngine};
use orlo_core::tool_packs::{resolve_effective_tools, ResolveToolPacksInput};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::broadcast;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn copy_dir(src: &Path, dst: &Path) {
    if !src.is_dir() {
        return;
    }
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap().flatten() {
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        if sp.is_dir() {
            copy_dir(&sp, &dp);
        } else {
            let _ = fs::copy(&sp, &dp);
        }
    }
}

fn make_isolated_repo() -> PathBuf {
    let dst = std::env::temp_dir().join(format!("orlo_contracts_{}", uuid::Uuid::new_v4()));
    let root = repo_root();
    for sub in ["workflows", "knowledge", "registry"] {
        copy_dir(&root.join(sub), &dst.join(sub));
    }
    let _ = fs::remove_file(dst.join("registry").join("local.overrides.json"));
    fs::write(
        dst.join("registry").join("privacy.json"),
        json!({
            "enabled": true,
            "max_string_chars": 1200,
            "max_list_items": 30,
            "redact_keywords": ["SECRET_CLIENT_TOKEN"]
        })
        .to_string(),
    )
    .unwrap();
    dst
}

fn make_engine(dir: &Path) -> (Arc<RunEngine>, Arc<SupervisorManager>, Arc<SwarmEngine>, Arc<BotManager>) {
    let (tx, _) = broadcast::channel(64);
    let sup = SupervisorManager::new(dir.to_path_buf(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let notifier = Arc::new(NotifierManager::new(dir.to_path_buf()));
    let engine = RunEngine::new(dir.to_path_buf(), Arc::clone(&sup), Arc::clone(&swarm), tx.clone());
    let bots = BotManager::new(dir.to_path_buf(), Arc::clone(&engine), Arc::clone(&sup), notifier, tx);
    (engine, sup, swarm, bots)
}

#[tokio::test]
async fn contract_01_quickstart_demo_l2_gate_and_rework() {
    let dir = make_isolated_repo();
    let (engine, _, _, _) = make_engine(&dir);

    let run = engine
        .start_and_execute(
            "quickstart_demo",
            Some(json!({ "task_title": "Release Readiness Check", "focus_note": "Verify L2 gate" })),
            "test",
        )
        .await
        .unwrap();
    assert_eq!(run.status, "WAITING_HUMAN", "logs: {:?}", run.logs);

    // Non-human actor MUST be forbidden from approving L2 gate
    let ai_attempt = engine
        .approve_human_gate(&run.run_id, true, Some("approve"), "auto", None, "ai")
        .await;
    assert!(ai_attempt.is_err());
    assert_eq!(ai_attempt.unwrap_err().status_code, 403);

    // retry MUST also refuse WAITING_HUMAN
    let retry_attempt = engine
        .resume_retry(&run.run_id, None, "try bypass", "mcp_ai")
        .await;
    assert!(retry_attempt.is_err());
    assert_eq!(retry_attempt.unwrap_err().status_code, 403);

    // Human approval with edited field completes run and generates final artifact
    let done = engine
        .approve_human_gate(
            &run.run_id,
            true,
            Some("approve"),
            "LGTM",
            Some(json!({ "task_title": "Approved Release Check" })),
            "human",
        )
        .await
        .unwrap();
    assert_eq!(done.status, "SUCCEEDED", "logs: {:?}", done.logs);
    assert!(
        done.artifacts.iter().any(|a| a.name == "quickstart_final_report.md"),
        "artifacts: {:?}",
        done.artifacts
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn contract_02_pr_code_audit_parallel_dag_and_privacy_view() {
    let dir = make_isolated_repo();
    let (engine, _, _, _) = make_engine(&dir);

    let run = engine
        .start_and_execute(
            "pr_code_audit",
            Some(json!({
                "target_dir": "workflows",
                "release_tag": "v1.0.0-SECRET_CLIENT_TOKEN"
            })),
            "test",
        )
        .await
        .unwrap();
    assert_eq!(run.status, "WAITING_HUMAN", "logs: {:?}", run.logs);

    // Both parallel branches succeeded before converging at ai_auditor
    assert_eq!(
        run.steps.iter().find(|s| s.step_id == "encoding_audit").unwrap().status,
        "SUCCEEDED"
    );
    assert_eq!(
        run.steps.iter().find(|s| s.step_id == "checklist_gen").unwrap().status,
        "SUCCEEDED"
    );

    // Privacy gate redacts configured keywords from AI view
    let ai_view = engine.build_ai_view(&run);
    let dumped = serde_json::to_string(&ai_view).unwrap();
    assert!(!dumped.contains("SECRET_CLIENT_TOKEN"), "leaked secret in ai_view: {}", dumped);

    let done = engine
        .approve_human_gate(&run.run_id, true, Some("approve"), "ship it", None, "human")
        .await
        .unwrap();
    assert_eq!(done.status, "SUCCEEDED", "logs: {:?}", done.logs);
    assert!(done.artifacts.iter().any(|a| a.name == "release_audit_report.md"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn contract_03_research_swarm_foreach_fanout_and_l2_gate() {
    let dir = make_isolated_repo();
    let (engine, _, _, _) = make_engine(&dir);

    let run = engine
        .start_and_execute(
            "research_swarm_report",
            Some(json!({ "topic": "Local-First Orchestration", "audience": "Developers" })),
            "test",
        )
        .await
        .unwrap();
    assert_eq!(run.status, "WAITING_HUMAN", "logs: {:?}", run.logs);
    assert_eq!(
        run.steps.iter().find(|s| s.step_id == "swarm_workers").unwrap().status,
        "SUCCEEDED"
    );

    let done = engine
        .approve_human_gate(&run.run_id, true, Some("approve"), "approved", None, "human")
        .await
        .unwrap();
    assert_eq!(done.status, "SUCCEEDED", "logs: {:?}", done.logs);
    assert!(done.artifacts.iter().any(|a| a.name == "research_swarm_report.md"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn contract_04_bot_scheduler_prefilter_dry_run_and_webhook_fail_closed() {
    let dir = make_isolated_repo();
    let (_, _, _, bots) = make_engine(&dir);

    assert!(cron_matches("*/5 * * * *", 1_700_000_100));
    let pf = BotPrefilterConfig {
        enabled: true,
        filename_glob: Some("*.log".into()),
        keywords: vec!["FAIL".into()],
        min_matches: 1,
        ..Default::default()
    };
    assert_eq!(evaluate_prefilter(&pf, Some(Path::new("clean.log")), Some("PASS\n"))["matched"], false);

    let cfg: BotConfig = serde_json::from_value(json!({
        "id": "c4_bot",
        "name": "C4 Bot",
        "trigger": { "kind": "webhook" },
        "prefilter": { "enabled": true, "keywords": ["ERROR"], "min_matches": 1 },
        "target": { "kind": "workflow", "workflow_id": "pr_code_audit" }
    }))
    .unwrap();
    assert!(!bots.verify_webhook_secret(&cfg, None));
    assert!(!bots.verify_webhook_secret(&cfg, Some("any")));
    bots.save_bot_config(cfg).unwrap();

    let filtered = bots.dry_run_bot("c4_bot", None, Some("all good"), false).await.unwrap();
    assert_eq!(filtered["bot_run"]["status"], "FILTERED");
    let matched = bots.dry_run_bot("c4_bot", None, Some("ERROR boom"), false).await.unwrap();
    assert_eq!(matched["bot_run"]["status"], "SUCCEEDED");
    let triggered = bots.trigger_bot("c4_bot", "manual", "test", None, true, false, false, None).await.unwrap();
    assert_eq!(triggered.status, "WAITING_HUMAN");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn contract_05_swarm_guards_narrow_only_and_evolution() {
    let dir = make_isolated_repo();
    let (_, _, swarm, _) = make_engine(&dir);

    let parent_eff = resolve_effective_tools(
        &dir,
        &ResolveToolPacksInput {
            canvas_pack_ids: vec!["pack_readonly_scout".into()],
            inheritance_mode: "narrow_only".into(),
            ..Default::default()
        },
        None,
    );
    let child_eff = resolve_effective_tools(
        &dir,
        &ResolveToolPacksInput {
            add_pack_ids: vec!["pack_worker_core".into()],
            inheritance_mode: "narrow_only".into(),
            ..Default::default()
        },
        Some(&parent_eff),
    );
    assert_eq!(child_eff.max_risk, "L0");
    assert!(!child_eff.blocked_escalations.is_empty());

    swarm.ensure_run(
        "s_test",
        "bot_swarm",
        Some(BotControlEnvelope { max_depth: 1, max_fanout: 1, run_max_instances: 2, ..Default::default() }),
    );
    let (ok0, _, r0) = swarm.spawn_bot("s_test", SpawnParams { name: "Root".into(), blueprint_id: "b".into(), mode: "seed".into(), dedup_key: "d1".into(), ..Default::default() });
    assert!(ok0);
    let rid = r0.unwrap().envelope.instance_id;
    assert!(!swarm.spawn_bot("s_test", SpawnParams { name: "Dup".into(), blueprint_id: "b".into(), mode: "spawn".into(), dedup_key: "d1".into(), ..Default::default() }).0);
    assert!(swarm.spawn_bot("s_test", SpawnParams { name: "C1".into(), blueprint_id: "b".into(), mode: "spawn".into(), parent_instance_id: Some(rid.clone()), ..Default::default() }).0);
    assert!(!swarm.spawn_bot("s_test", SpawnParams { name: "C2".into(), blueprint_id: "b".into(), mode: "spawn".into(), parent_instance_id: Some(rid), ..Default::default() }).0);

    let evo = EvolutionManager::new(&dir);
    let prop = evo
        .create_proposal(
            "playbook_note",
            "Document UTF-8 check",
            "Always verify UTF-8 before release",
            "knowledge/playbooks/release_notes.md",
            json!({ "note": "Check BOM and EOL consistency." }),
            Some("run_demo"),
        )
        .unwrap();
    assert_eq!(prop.status, "PENDING");
    let accepted = evo
        .review_proposal(&prop.proposal_id, true, "human ok", "human")
        .unwrap();
    assert_eq!(accepted.status, "ACCEPTED");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn contract_06_legacy_sqlite_migration_preserves_user_version_zero() {
    let dir = std::env::temp_dir().join(format!("orlo_legacy_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("runs")).unwrap();
    let db = dir.join("runs").join("runtime.db");
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE runs (
                run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_version TEXT NOT NULL,
                status TEXT NOT NULL, trigger_source TEXT NOT NULL, params_json TEXT NOT NULL,
                current_step_id TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
                duration_ms INTEGER, summary TEXT NOT NULL DEFAULT '', suspend_info_json TEXT NOT NULL DEFAULT '{}',
                logs_json TEXT NOT NULL DEFAULT '[]'
             );
             CREATE TABLE supervisor_sessions (
                session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_id TEXT,
                provider_id TEXT NOT NULL, acp_session_id TEXT, status TEXT NOT NULL,
                permission_policy TEXT NOT NULL DEFAULT 'ask_all',
                agent_info_json TEXT NOT NULL DEFAULT '{}', config_options_json TEXT NOT NULL DEFAULT '[]',
                usage_json TEXT NOT NULL DEFAULT '{}', error TEXT, created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL, closed_at TEXT
             );
             INSERT INTO supervisor_sessions (session_id, run_id, provider_id, status, created_at, updated_at)
             VALUES ('s_old', 'r_old', 'mock-acp', 'CLOSED', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
        )
        .unwrap();
    }
    let conn = store::ensure_runtime_tables(&dir).unwrap();
    let uv: i64 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0)).unwrap();
    assert_eq!(uv, 0);
    conn.execute(
        "INSERT INTO supervisor_sessions (session_id, run_id, provider_id, status, created_at, updated_at) \
         VALUES ('s_null', NULL, 'mock-acp', 'READY', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')",
        [],
    )
    .unwrap();
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM supervisor_sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 2);

    drop(conn);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn contract_07_mcp_stdio_all_19_tools_privacy_and_l2_guard() {
    let dir = make_isolated_repo();
    let (engine, _, _, _) = make_engine(&dir);

    let init = handle_rpc_message(&engine, &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
        .await
        .unwrap();
    assert_eq!(init["result"]["serverInfo"]["name"], "orlo-runtime");

    let list_res = handle_rpc_message(&engine, &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }))
        .await
        .unwrap();
    let tools = list_res["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 19, "tools: {:?}", tools);
    for req_batch in ["orlo_batch_search", "orlo_batch_read", "orlo_batch_edit", "orlo_run_checks"] {
        assert!(
            tools.iter().any(|t| t["name"].as_str() == Some(req_batch)),
            "missing batch tool: {}",
            req_batch
        );
    }
    assert!(!tools.iter().any(|t| t["name"].as_str().unwrap_or("").contains("approve")));

    // orlo_list strips sensitive tool keys
    let orlo_list_resp = handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "orlo_list", "arguments": {} } }),
    )
    .await
    .unwrap();
    let orlo_list_json: Value = serde_json::from_str(orlo_list_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    for (_tid, tcfg) in orlo_list_json["tools"].as_object().unwrap() {
        for secret_key in ["uartd_bin", "bridge_script", "mcp", "env", "command", "args"] {
            assert!(tcfg.get(secret_key).is_none(), "leaked tool key: {}", secret_key);
        }
    }

    // orlo_start -> WAITING_HUMAN, orlo_resume_retry MUST refuse WAITING_HUMAN
    let start_resp = handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "orlo_start", "arguments": { "workflow_id": "quickstart_demo", "params": { "task_title": "MCP Test" } } } }),
    )
    .await
    .unwrap();
    let started: Value = serde_json::from_str(start_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(started["status"], "WAITING_HUMAN");
    let rid = started["run_id"].as_str().unwrap().to_string();

    let retry_resp = handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "orlo_resume_retry", "arguments": { "run_id": rid } } }),
    )
    .await
    .unwrap();
    let retry_json: Value = serde_json::from_str(retry_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert!(retry_json["error"].as_str().unwrap().contains("WAITING_HUMAN"));

    // Memory roundtrip via MCP
    let save_resp = handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": { "name": "orlo_memory_save", "arguments": { "title": "Build Convention", "content": "Always run cargo test --workspace before tagging." } } }),
    )
    .await
    .unwrap();
    let saved: Value = serde_json::from_str(save_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let mid = saved["id"].as_str().unwrap().to_string();

    let srch_resp = handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": "orlo_memory_search", "arguments": { "query": "workspace" } } }),
    )
    .await
    .unwrap();
    let srch: Value = serde_json::from_str(srch_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert!(!srch["hits"].as_array().unwrap().is_empty());

    let _ = handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": { "name": "orlo_memory_invalidate", "arguments": { "memory_id": mid } } }),
    )
    .await
    .unwrap();

    let _ = fs::remove_dir_all(&dir);
}
