use super::*;
use std::time::Instant;

fn make_test_repo() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ade_sup_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::write(
        dir.join("registry").join("projects.json"),
        json!({
            "projects": [{ "id": "self", "name": "Self", "path": "${ORLO_ROOT}" }]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Mock",
                    "command": "orlo",
                    "args": ["mock-acp"],
                    "multiplex": true,
                    "pass_mcp_servers": false,
                    "startup_timeout_sec": 10
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    dir
}

async fn wait_until<F, Fut>(timeout_ms: u64, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let effective_ms = if std::env::var_os("CI").is_some() {
        timeout_ms.max(20_000)
    } else {
        timeout_ms.max(10_000)
    };
    let deadline = Instant::now() + Duration::from_millis(effective_ms);
    while Instant::now() < deadline {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("condition timed out after {}ms", effective_ms);
}

#[tokio::test]
async fn full_pure_rust_daily_thread_lifecycle_and_permission_boundaries() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // 1. Create thread with auto_safe_all against built-in Rust mock-acp (zero Python)
    let wt_dir = dir.join("wt_demo");
    fs::create_dir_all(&wt_dir).unwrap();
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Batch 5b Rust Thread".to_string()),
            project_id: Some("self".to_string()),
            worktree_path: Some(wt_dir.to_string_lossy().to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    assert_eq!(created["session"]["is_live"], true);
    assert_eq!(created["session"]["agent_info"]["name"], "orlo-mock-acp-rust");

    // 2. Model switch via set_config_option
    let cfg = mgr.set_config_option(&sid, "model", "mock-deep").await.unwrap();
    let cur_model = cfg["config_options"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "model")
        .unwrap()["currentValue"]
        .as_str()
        .unwrap();
    assert_eq!(cur_model, "mock-deep");

    // 3. Safe read auto-approves under auto_safe_all
    mgr.send_prompt(&sid, "please run safe_read", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "turn_end")
    })
    .await;
    let det1 = mgr.get_session_detail(&sid).await.unwrap();
    assert!(det1["events"].as_array().unwrap().iter().any(|e| {
        e["kind"] == "permission_decision" && e["payload"]["actor"] == "policy_auto_safe_all"
    }));

    // 4. Sensitive path (`runs/runtime.db`) MUST block for human approval even under auto_safe_all
    mgr.send_prompt(&sid, "read runs/runtime.db", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "WAITING_PERMISSION"
    })
    .await;
    let det_sens = mgr.get_session_detail(&sid).await.unwrap();
    let perm_sens = &det_sens["session"]["pending_permissions"][0];
    assert!(perm_sens["privacy_warning"].as_str().unwrap().contains("隐私模式"));
    let req_id_1 = perm_sens["request_id"].as_str().unwrap().to_string();
    mgr.resolve_permission(&sid, &req_id_1, None, true)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;

    // 5. Write/edit (`edit main.c`) MUST also block for human approval under auto_safe_all
    mgr.send_prompt(&sid, "please edit main.c", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "WAITING_PERMISSION"
    })
    .await;
    let det_edit = mgr.get_session_detail(&sid).await.unwrap();
    let req_id_2 = det_edit["session"]["pending_permissions"][0]["request_id"]
        .as_str()
        .unwrap()
        .to_string();
    mgr.resolve_permission(&sid, &req_id_2, Some("allow_once"), false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;

    // 6. Slow cancellable turn interrupts cleanly
    mgr.send_prompt(&sid, "slow_cancel task", None, false)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    mgr.cancel_turn(&sid).await.unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "turn_end" && e["payload"]["stop_reason"] == "cancelled")
    })
    .await;

    // 7. Rewind truncates events from seq >= 4
    let rewound = mgr.rewind_session(&sid, 4).await.unwrap();
    assert!(rewound["events"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["seq"].as_i64().unwrap() < 4));

    // 8. Close & offline resume preserves cwd and worktree_path + model
    mgr.close_session(&sid).await.unwrap();
    let resumed = mgr.resume_session(&sid).await.unwrap();
    assert_eq!(resumed["session"]["is_live"], true);
    assert_eq!(
        resumed["session"]["worktree_path"].as_str().unwrap(),
        norm_slash(&fs::canonicalize(&wt_dir).unwrap())
    );

    // 9. Verify PRAGMA user_version == 0 untouched
    let uv: i64 = rusqlite::Connection::open(dir.join("runs").join("runtime.db"))
        .unwrap()
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .unwrap();
    assert_eq!(uv, 0);

    // 10. Rename & delete
    let renamed = mgr.rename_session(&sid, "Renamed Rust Thread").await.unwrap();
    assert_eq!(renamed["session"]["title"], "Renamed Rust Thread");
    let deleted = mgr.delete_session(&sid).await.unwrap();
    assert_eq!(deleted["ok"], true);
    assert!(mgr.get_session_detail(&sid).await.is_err());

    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn chat_attachment_validates_magic_and_confines_paths() {
    let dir = std::env::temp_dir().join(format!("ade_att_{}", uuid::Uuid::new_v4().simple()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let (tx, _) = broadcast::channel(16);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // Minimal valid PNG header
    let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89";
    let att = mgr
        .save_chat_attachment("../../evil shot.png", Some("application/octet-stream"), png)
        .unwrap();
    assert_eq!(att.mime_type, "image/png");
    assert_eq!(att.name, "evil_shot.png");
    assert!(att.url.starts_with("/api/attachments/"));
    let stored = att.url.rsplit('/').next().unwrap();
    let (resolved, mime) = mgr.resolve_chat_attachment(stored).unwrap();
    assert_eq!(mime, "image/png");
    assert_eq!(fs::read(resolved).unwrap(), png);

    // Path traversal rejected
    assert!(mgr.resolve_chat_attachment("../runtime.db").is_err());
    assert!(mgr.resolve_chat_attachment("a/b.png").is_err());
    // Non-image payload rejected
    assert!(mgr.save_chat_attachment("note.txt", Some("text/plain"), b"hello").is_err());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn long_session_pagination_and_mid_session_acp_switch_handoff_context() {
    let dir = make_test_repo();
    // Register a second mock-like CLI provider so we can test genuine cross-provider switch
    let cli_script = dir.join("echo_cli.mjs");
    fs::write(
        &cli_script,
        r#"const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('echo-cli 1.0'); process.exit(0); }
let chunks = '';
process.stdin.on('data', d => chunks += d.toString());
process.stdin.on('end', () => {
  const input = chunks || args.join(' ');
  console.log('CLI_HANDOFF_OK chars=' + input.length + '\n' + input.slice(0, 2200));
});
"#,
    )
    .unwrap();
    fs::write(
        dir.join("registry").join("custom_providers.json"),
        json!({
            "acp_providers": {
                "echo-cli": {
                    "label": "Echo CLI Handoff Target",
                    "transport": "cli",
                    "command": "node",
                    "args": [cli_script.to_string_lossy().to_string()],
                    "prompt_mode": "stdin",
                    "output_format": "text",
                    "enabled": true,
                    "startup_timeout_sec": 10
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Long Session & ACP Switch Test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    // 1. Seed 1,350 historical events (> 1,200 detail window) to stress long-session pagination
    store::append_supervisor_event(
        &dir,
        &sid,
        None,
        None,
        "user_message",
        &json!({ "text": "INITIAL_GOAL_TOKEN_W6855_PHASE1: calibrate LDO trim" }),
    )
    .unwrap();
    for i in 1..=674 {
        store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "user_message",
            &json!({ "text": format!("long-turn-user-{} checking reg 0x{:02X}", i, i % 256) }),
        )
        .unwrap();
        store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "assistant_message",
            &json!({ "text": format!("long-turn-assistant-{} confirmed status ok", i) }),
        )
        .unwrap();
    }
    // Final turn includes both a recent fact and a secret token (must be redacted by PrivacyGate on handoff!)
    store::append_supervisor_event(
        &dir,
        &sid,
        None,
        None,
        "user_message",
        &json!({ "text": "LATEST_FACT_BAUD_921600 with secret api_key=sk-supersecret1234567890" }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        &sid,
        None,
        None,
        "assistant_message",
        &json!({ "text": "Confirmed LATEST_FACT_BAUD_921600 ready for handoff." }),
    )
    .unwrap();

    // 2. Verify get_session_detail returns the LATEST tail (never dropping newest turns!) + has_more_earlier
    let det = mgr.get_session_detail(&sid).await.unwrap();
    let evs = det["events"].as_array().unwrap();
    let total = det["total_events"].as_u64().unwrap();
    assert!(total > 1300, "Expected >1300 total events, got {}", total);
    assert_eq!(det["has_more_earlier"], true);
    assert_eq!(evs.len(), 1200);
    let last_txt = evs.last().unwrap()["payload"]["text"].as_str().unwrap_or("");
    assert!(
        last_txt.contains("LATEST_FACT_BAUD_921600"),
        "Detail tail MUST include newest turn, got: {}",
        last_txt
    );

    // 3. Verify earlier pagination walks all the way back to seq=1 without gaps
    let first_seq_in_tail = evs.first().unwrap()["seq"].as_i64().unwrap();
    let page1 = mgr.list_earlier_events(&sid, first_seq_in_tail, 300).unwrap();
    let p1_evs = page1["events"].as_array().unwrap();
    assert!(!p1_evs.is_empty());
    assert!(p1_evs.last().unwrap()["seq"].as_i64().unwrap() < first_seq_in_tail);
    assert!(p1_evs.iter().any(|e| {
        e["payload"]["text"]
            .as_str()
            .unwrap_or("")
            .contains("INITIAL_GOAL_TOKEN_W6855_PHASE1")
    }));

    // 4. Mid-session IN-PLACE switch: mock-acp -> echo-cli (keeping SAME session_id!)
    let switched = mgr.switch_provider(&sid, "echo-cli").await.unwrap();
    assert_eq!(switched["session"]["session_id"], sid);
    assert_eq!(switched["session"]["provider_id"], "echo-cli");
    assert_eq!(switched["session"]["is_live"], true);
    // Critical persistence check: SQLite row MUST persist updated provider_id across restarts!
    let persisted_after_switch = store::get_supervisor_session(&dir, &sid)
        .unwrap()
        .expect("session row must exist in SQLite");
    assert_eq!(
        persisted_after_switch.provider_id, "echo-cli",
        "save_supervisor_session failed to persist provider_id on conflict update"
    );
    assert!(switched["events"].as_array().unwrap().iter().any(|e| {
        e["kind"] == "provider_switched"
            && e["payload"]["from_provider"] == "mock-acp"
            && e["payload"]["to_provider"] == "echo-cli"
            && e["payload"]["handoff_chars"].as_u64().unwrap_or(0) > 100
    }));

    // Send a prompt to echo-cli and verify what context it ACTUALLY received!
    mgr.send_prompt(&sid, "continue from handoff", None, false)
        .await
        .unwrap();
    wait_until(6000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "assistant_message"
                    && e["payload"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("CLI_HANDOFF_OK")
            })
    })
    .await;
    let det_cli = mgr.get_session_detail(&sid).await.unwrap();
    let cli_reply = det_cli["events"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .unwrap()["payload"]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        cli_reply.contains("由 `mock-acp` 切换至 `echo-cli`"),
        "Expected handoff header in CLI reply, got: {}",
        cli_reply
    );
    // Must contain redacted secret (not raw sk-supersecret...)
    assert!(
        !cli_reply.contains("sk-supersecret1234567890"),
        "PrivacyGate failed to redact API key in handoff transcript!"
    );

    // 5. Switch BACK: echo-cli -> mock-acp and verify echo_context receives recent turns cleanly
    let switched_back = mgr.switch_provider(&sid, "mock-acp").await.unwrap();
    assert_eq!(switched_back["session"]["provider_id"], "mock-acp");
    mgr.send_prompt(&sid, "echo_context verify back", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "assistant_message"
                    && e["payload"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("[CTX_ECHO")
            })
    })
    .await;
    let det_back = mgr.get_session_detail(&sid).await.unwrap();
    let echo_reply = det_back["events"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .unwrap()["payload"]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        echo_reply.contains("由 `echo-cli` 切换至 `mock-acp`"),
        "Missing back-switch header: {}",
        echo_reply
    );
    assert!(
        echo_reply.contains("历史上下文"),
        "Missing handoff transcript block: {}",
        echo_reply
    );

    // 6. Simulate a full desktop app cold restart after switching provider:
    //    switch back to echo-cli, shut down & drop SupervisorManager completely, then
    //    construct a fresh SupervisorManager on the same SQLite DB and verify resume.
    let switched_for_restart = mgr.switch_provider(&sid, "echo-cli").await.unwrap();
    assert_eq!(switched_for_restart["session"]["provider_id"], "echo-cli");
    mgr.shutdown_all_blocking();
    drop(mgr);

    let (tx2, _rx2) = broadcast::channel(64);
    let mgr2 = SupervisorManager::new(dir.clone(), tx2);
    let cold_detail = mgr2.get_session_detail(&sid).await.unwrap();
    assert_eq!(
        cold_detail["session"]["provider_id"],
        json!("echo-cli"),
        "Provider switched before restart must persist after cold SQLite reload"
    );
    assert_eq!(cold_detail["session"]["live"], json!(false));

    let cold_resumed = mgr2.resume_session(&sid).await.unwrap();
    assert_eq!(cold_resumed["session"]["provider_id"], json!("echo-cli"));
    assert_eq!(cold_resumed["session"]["live"], json!(true));
    mgr2.send_prompt(&sid, "after cold restart verify", None, false)
        .await
        .unwrap();
    wait_until(6000, || async {
        let d = mgr2.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["kind"] == "assistant_message")
                .count()
                >= 3
    })
    .await;
    let post_restart_det = mgr2.get_session_detail(&sid).await.unwrap();
    assert!(
        !post_restart_det["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "error"),
        "Cold restart resume must not emit any ACP error"
    );

    mgr2.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn permission_policy_matrix_and_anti_storm_circuit_breaker() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // 1. Create thread under `auto_safe_all` (read-only auto approve)
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Permission & Anti-Storm Test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    // 1a. Generic kind="other" with read_file title MUST infer kind="read" and auto-approve (prevents false spam!)
    mgr.send_prompt(&sid, "run other_read", None, false).await.unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "permission_decision"
                    && e["payload"]["tool_title"] == "read_file Cargo.toml"
                    && e["payload"]["actor"] == "policy_auto_safe_all"
            })
    })
    .await;

    // 2. Switch policy to `auto_workspace_edit`:
    //    - workspace `edit main.c` MUST auto-approve
    //    - `exec_cmd` (terminal command) MUST STILL intercept for human approval
    //    - sensitive `runs/runtime.db` MUST STILL intercept with privacy_warning
    mgr.update_permission_policy(&sid, "auto_workspace_edit").await.unwrap();
    mgr.send_prompt(&sid, "please edit main.c", None, false).await.unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "permission_decision"
                    && e["payload"]["tool_title"] == "edit main.c"
                    && e["payload"]["actor"] == "policy_auto_workspace_edit"
            })
    })
    .await;

    // `exec_cmd` MUST block even under auto_workspace_edit
    mgr.send_prompt(&sid, "run exec_cmd", None, false).await.unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "WAITING_PERMISSION"
    })
    .await;
    let det_exec = mgr.get_session_detail(&sid).await.unwrap();
    let exec_req_id = det_exec["session"]["pending_permissions"][0]["request_id"]
        .as_str()
        .unwrap()
        .to_string();
    mgr.resolve_permission(&sid, &exec_req_id, Some("reject_once"), false)
        .await
        .unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "READY"
    })
    .await;

    // 3. Anti-Storm Test A (Rejection Circuit Breaker):
    //    5 consecutive `run_build_cmd` execute calls in one turn (`perm_storm`).
    //    Human rejects attempts #1, #2, #3 -> attempts #4 and #5 MUST auto-reject via `storm_circuit_breaker`!
    mgr.send_prompt(&sid, "trigger perm_storm rejection test", None, false)
        .await
        .unwrap();
    for _ in 0..3 {
        wait_until(4000, || async {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            d["session"]["status"] == "WAITING_PERMISSION"
                && !d["session"]["pending_permissions"].as_array().unwrap().is_empty()
        })
        .await;
        let d = mgr.get_session_detail(&sid).await.unwrap();
        let rid = d["session"]["pending_permissions"][0]["request_id"]
            .as_str()
            .unwrap()
            .to_string();
        mgr.resolve_permission(&sid, &rid, Some("reject_once"), false)
            .await
            .unwrap();
    }
    // Turn MUST finish READY on its own without blocking for attempts #4 and #5!
    wait_until(4000, || async {
        mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "READY"
    })
    .await;
    let det_storm_a = mgr.get_session_detail(&sid).await.unwrap();
    let breaker_hits = det_storm_a["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| {
            e["kind"] == "permission_decision"
                && e["payload"]["actor"] == "storm_circuit_breaker"
        })
        .count();
    assert_eq!(
        breaker_hits, 2,
        "Expected attempts #4 and #5 to trip storm_circuit_breaker, got {}",
        breaker_hits
    );

    // 4. Anti-Storm Test B (`allow_always` session cache):
    //    5 consecutive `run_build_cmd` execute calls (`perm_storm`).
    //    Human clicks `allow_always` ONCE on attempt #1 -> attempts #2..#5 auto-approve with ZERO popups!
    mgr.send_prompt(&sid, "trigger perm_storm allow_always test", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "WAITING_PERMISSION"
            && !d["session"]["pending_permissions"].as_array().unwrap().is_empty()
    })
    .await;
    let d_allow = mgr.get_session_detail(&sid).await.unwrap();
    let rid_allow = d_allow["session"]["pending_permissions"][0]["request_id"]
        .as_str()
        .unwrap()
        .to_string();
    mgr.resolve_permission(&sid, &rid_allow, Some("allow_always"), false)
        .await
        .unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&sid).await.unwrap()["session"]["status"] == "READY"
    })
    .await;
    let det_storm_b = mgr.get_session_detail(&sid).await.unwrap();
    let allow_always_hits = det_storm_b["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| {
            e["kind"] == "permission_decision"
                && e["payload"]["actor"] == "session_allow_always"
        })
        .count();
    assert_eq!(
        allow_always_hits, 4,
        "Expected attempts #2..#5 to auto-approve via session_allow_always, got {}",
        allow_always_hits
    );

    // 5. Verify offline policy update persists cleanly
    mgr.close_session(&sid).await.unwrap();
    let off_pol = mgr.update_permission_policy(&sid, "ask_all").await.unwrap();
    assert_eq!(off_pol["permission_policy"], "ask_all");

    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn workspace_snapshot_skips_private_dirs_and_respects_budget() {
    let dir = make_test_repo();
    let _ = fs::create_dir_all(dir.join(".git"));
    let _ = fs::write(dir.join(".git").join("HEAD"), "ref: refs/heads/feat/test-snap\n");
    let _ = fs::create_dir_all(dir.join("runs").join("secret_run"));
    let _ = fs::create_dir_all(dir.join("node_modules").join("huge_pkg"));
    let _ = fs::create_dir_all(dir.join("crates").join("orlo-core"));
    let _ = fs::write(dir.join(".env"), "SECRET_KEY=topsecret\n");
    let _ = fs::write(dir.join("Cargo.toml"), "[workspace]\nmembers = [\"crates/orlo-core\"]\n");
    let _ = fs::write(
        dir.join("package.json"),
        r#"{"name":"demo","scripts":{"dev":"vite","build":"vite build"}}"#,
    );

    let snap = build_workspace_snapshot(&dir);
    assert!(snap.contains("[工作区启动快照]"), "snapshot: {}", snap);
    assert!(snap.contains("feat/test-snap"), "branch missing: {}", snap);
    assert!(snap.contains("Rust Workspace"), "cargo missing: {}", snap);
    assert!(snap.contains("npm scripts:["), "npm scripts missing: {}", snap);
    assert!(snap.contains("crates/"), "crates dir missing: {}", snap);
    assert!(!snap.contains("runs/"), "runs must be ignored: {}", snap);
    assert!(!snap.contains("node_modules"), "node_modules must be ignored: {}", snap);
    assert!(!snap.contains(".env"), ".env must be ignored: {}", snap);
    assert!(
        snap.chars().count() <= WORKSPACE_SNAPSHOT_MAX_CHARS,
        "snapshot exceeded budget: {} chars",
        snap.chars().count()
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn handoff_context_coalesces_repeated_tool_calls() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Coalesce Handoff Test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    let _ = store::append_supervisor_event(
        &dir,
        &sid,
        None,
        None,
        "user_message",
        &json!({ "text": "核对 Config.h 宏定义" }),
    );
    for i in 0..20 {
        let _ = store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "tool_call",
            &json!({
                "tool_call_id": format!("tc_r_{}", i),
                "title": "read_file",
                "kind": "read",
                "raw_input": { "path": "User/inc/Config.h" }
            }),
        );
    }
    for i in 0..5 {
        let _ = store::append_supervisor_event(
            &dir,
            &sid,
            None,
            None,
            "tool_call",
            &json!({
                "tool_call_id": format!("tc_e_{}", i),
                "title": "edit_file",
                "kind": "edit",
                "raw_input": { "path": "User/src/main.c" }
            }),
        );
    }
    let _ = store::append_supervisor_event(
        &dir,
        &sid,
        None,
        None,
        "assistant_message",
        &json!({ "text": "已确认 CFG_C6800_MACHINE=1" }),
    );

    let rec = store::get_supervisor_session(&dir, &sid).unwrap().unwrap();
    let (preamble, turns, _omitted, _chars) =
        mgr.build_handoff_context_preamble(&rec, &dir, Some("mock-acp"));
    assert_eq!(turns, 1);
    assert!(
        preamble.contains("【工具汇总】读取 inc/Config.h×20、修改 src/main.c×5"),
        "Expected coalesced tool summary, got:\n{}",
        preamble
    );
    assert!(
        preamble.lines().count() <= 12,
        "Expected compact coalesced transcript, got {} lines:\n{}",
        preamble.lines().count(),
        preamble
    );

    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn fs_read_text_file_dedup_cache_and_invalidation() {
    let dir = make_test_repo();
    let sample = dir.join("sample_large.c");
    let original = (1..=16)
        .map(|i| format!("int line_{:02} = {}; // sample register config line", i, i * 10))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(original.len() >= READ_DEDUP_MIN_BYTES && original.len() < 1100);
    fs::write(&sample, &original).unwrap();

    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Read Dedup Test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_workspace_edit".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    let live = mgr.live.lock().await.get(&sid).cloned().unwrap();
    let acp_sid = live
        .state
        .lock()
        .await
        .record
        .acp_session_id
        .clone()
        .unwrap();

    // 1st read -> returns full file contents
    let r1 = mgr
        .handle_pooled_request(
            Arc::clone(&live.conn),
            "fs/read_text_file".to_string(),
            json!({ "sessionId": acp_sid, "path": "sample_large.c" }),
        )
        .await
        .unwrap();
    assert_eq!(r1["content"].as_str().unwrap(), original);

    // 2nd identical read -> returns compact dedup stub
    let r2 = mgr
        .handle_pooled_request(
            Arc::clone(&live.conn),
            "fs/read_text_file".to_string(),
            json!({ "sessionId": acp_sid, "path": "sample_large.c" }),
        )
        .await
        .unwrap();
    let c2 = r2["content"].as_str().unwrap();
    assert!(
        c2.contains("[未变更跳过重传]") && c2.contains("第 1 次命中去重缓存"),
        "Expected dedup stub on 2nd read, got: {}",
        c2
    );

    // Ranged read with different line/limit -> MUST NOT hit full-file cache
    let r_slice = mgr
        .handle_pooled_request(
            Arc::clone(&live.conn),
            "fs/read_text_file".to_string(),
            json!({ "sessionId": acp_sid, "path": "sample_large.c", "line": 1, "limit": 2 }),
        )
        .await
        .unwrap();
    assert!(r_slice["content"].as_str().unwrap().contains("int line_01 = 10;"));

    // Write via fs/write_text_file -> invalidates cache for sample_large.c
    let updated = format!("{}\nint line_17 = 170;\n", original);
    mgr.handle_pooled_request(
        Arc::clone(&live.conn),
        "fs/write_text_file".to_string(),
        json!({ "sessionId": acp_sid, "path": "sample_large.c", "content": updated }),
    )
    .await
    .unwrap();

    // 3rd read after write -> returns full updated contents
    let r3 = mgr
        .handle_pooled_request(
            Arc::clone(&live.conn),
            "fs/read_text_file".to_string(),
            json!({ "sessionId": acp_sid, "path": "sample_large.c" }),
        )
        .await
        .unwrap();
    assert_eq!(r3["content"].as_str().unwrap(), updated);

    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn no_project_thread_omits_app_workspace_snapshot() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("General Chat".to_string()),
            project_id: None,
            cwd: None,
            permission_policy: Some("auto_safe_all".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    assert!(created["session"]["project_id"].is_null());

    let live = mgr.live.lock().await.get(&sid).cloned().unwrap();
    let preamble = live.state.lock().await.context_preamble.clone();
    assert!(
        preamble.contains("无项目自由对话模式"),
        "Expected no-project mode preamble, got: {}",
        preamble
    );
    assert!(
        !preamble.contains("[工作区启动快照]"),
        "No-project thread must NOT inject app data_dir snapshot: {}",
        preamble
    );

    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn batch_mcp_tools_permission_classification_and_privacy_guard() {
    let cwd = "C:/demo/workspace";

    // 1. orlo_batch_search & orlo_batch_read inside workspace -> auto-approved under auto_safe_all
    let (safe_read, warn_read) = assess_permission_privacy_with_cwd(
        "mcp__orlo-runtime__orlo_batch_read",
        &json!({ "files": [{ "path": "src/main.rs" }] }),
        cwd,
    );
    assert!(safe_read && warn_read.is_none());
    assert_eq!(
        infer_effective_tool_kind("other", "mcp__orlo-runtime__orlo_batch_read"),
        "read"
    );
    assert_eq!(
        should_auto_approve("auto_safe_all", safe_read, "read", warn_read.as_deref()),
        Some("policy_auto_safe_all")
    );

    // 2. orlo_batch_read targeting runs/runtime.db or outside cwd MUST raise privacy/escape warning!
    let (safe_sens, warn_sens) = assess_permission_privacy_with_cwd(
        "mcp__orlo-runtime__orlo_batch_read",
        &json!({ "files": [{ "path": "runs/runtime.db" }] }),
        cwd,
    );
    assert!(!safe_sens && warn_sens.is_some());
    assert_eq!(
        should_auto_approve("auto_workspace_edit", safe_sens, "read", warn_sens.as_deref()),
        None
    );

    let (safe_esc, warn_esc) = assess_permission_privacy_with_cwd(
        "mcp__orlo-runtime__orlo_batch_edit",
        &json!({ "edits": [{ "path": "../outside.txt", "hunks": [] }] }),
        cwd,
    );
    assert!(!safe_esc && warn_esc.is_some());

    // 3. orlo_batch_edit inside workspace -> blocked under auto_safe_all, auto-approved under auto_workspace_edit
    let (safe_ed, warn_ed) = assess_permission_privacy_with_cwd(
        "mcp__orlo-runtime__orlo_batch_edit",
        &json!({ "edits": [{ "path": "src/main.rs", "hunks": [] }] }),
        cwd,
    );
    assert!(!safe_ed && warn_ed.is_none());
    assert_eq!(
        infer_effective_tool_kind("other", "mcp__orlo-runtime__orlo_batch_edit"),
        "edit"
    );
    assert_eq!(should_auto_approve("auto_safe_all", safe_ed, "edit", None), None);
    assert_eq!(
        should_auto_approve("auto_workspace_edit", safe_ed, "edit", None),
        Some("policy_auto_workspace_edit")
    );

    // 4. orlo_run_checks -> execute -> MUST NOT auto-approve even under auto_workspace_edit
    assert_eq!(
        infer_effective_tool_kind("other", "mcp__orlo-runtime__orlo_run_checks"),
        "execute"
    );
    assert_eq!(
        should_auto_approve("auto_workspace_edit", false, "execute", None),
        None
    );

    // 5. auto_all ("完全放行") auto-approves execute & non-sensitive out-of-cwd,
    //    but STILL intercepts Privacy Gate (`runs/runtime.db`)!
    let (_, out_warn_all) = assess_permission_privacy_for_policy(
        "read_file",
        &json!({ "path": "C:/other/notes.md" }),
        cwd,
        "auto_all",
    );
    assert!(out_warn_all.is_none());
    assert_eq!(
        should_auto_approve("auto_all", false, "execute", out_warn_all.as_deref()),
        Some("policy_auto_all")
    );

    let (_, priv_warn_all) = assess_permission_privacy_for_policy(
        "read_file",
        &json!({ "path": "runs/runtime.db" }),
        cwd,
        "auto_all",
    );
    assert!(priv_warn_all.is_some());
    assert_eq!(
        should_auto_approve("auto_all", false, "read", priv_warn_all.as_deref()),
        None
    );
}

#[test]
fn merge_acp_usage_extracts_camel_case_nested_and_cumulative_cache_hit_rate() {
    let mut map = serde_json::Map::new();
    // Turn 1: Gemini/ACP camelCase (cachedReadTokens included in inputTokens)
    assert!(merge_acp_usage(
        &mut map,
        &json!({
            "inputTokens": 10000,
            "cachedReadTokens": 8500,
            "outputTokens": 500,
            "totalTokens": 10500
        }),
        true
    ));
    assert_eq!(map["cache_hit_pct"], json!(85.0));
    assert_eq!(map["last_turn_cache_hit_pct"], json!(85.0));

    // Turn 2: cumulative 20000 input, 18000 cached -> 90.0% cumulative, 95.0% last turn
    assert!(merge_acp_usage(
        &mut map,
        &json!({
            "inputTokens": 10000,
            "cachedReadTokens": 9500,
            "outputTokens": 400,
            "totalTokens": 10400
        }),
        true
    ));
    assert_eq!(map["cum_input_tokens"], json!(20000));
    assert_eq!(map["cum_cache_read_tokens"], json!(18000));
    assert_eq!(map["last_turn_output_tokens"], json!(400));
    assert_eq!(map["cache_hit_pct"], json!(90.0));
    assert_eq!(map["last_turn_cache_hit_pct"], json!(95.0));

    // Token speed helper and CJK-weighted estimator
    assert_eq!(compute_tokens_per_sec(600, 10.0), Some(60.0));
    assert_eq!(compute_tokens_per_sec(637, 11.2), Some(56.9));
    assert_eq!(compute_tokens_per_sec(0, 5.0), None);
    assert_eq!(compute_tokens_per_sec(500, 0.01), None);
    assert!(estimate_chunk_tokens("你好世界") >= 5.0);
    assert!(estimate_chunk_tokens("hello world!") >= 2.5);

    // ActiveStreamSpeedMeter: per-step wall-clock accounting excludes tool & human permission waits
    // while retaining silent thinking/tool-JSON generation time, preventing 1275 t/s spikes.
    let base = Instant::now();
    let mut meter = ActiveStreamSpeedMeter::default();
    let chunk_txt = "a".repeat(80); // 20 estimated tokens
    meter.start_turn_at(base);
    meter.record_chunk_at(&chunk_txt, true, base + Duration::from_millis(1000));
    meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(4000));
    meter.on_tool_start_at("tc_1", "in_progress", base + Duration::from_secs(12));
    // 120s human permission approval wait inside active tool MUST be excluded
    meter.on_permission_start_at(base + Duration::from_secs(15));
    meter.on_permission_end_at(base + Duration::from_secs(135));
    meter.on_tool_update_at("tc_1", "completed", base + Duration::from_secs(138));
    // Step 2 silent generation (125s wall, 1.0s bounded prefill = 124.0s); total gen = 135.0s
    let multi_tps = meter
        .finalize_tps_at(Some(16383), base + Duration::from_secs(263))
        .unwrap();
    assert!(
        (120.0..=123.0).contains(&multi_tps),
        "unexpected multi-step tps={}",
        multi_tps
    );

    // Single-step mid-message 10s network freeze MUST be subtracted accurately
    let mut stall_meter = ActiveStreamSpeedMeter::default();
    stall_meter.start_turn_at(base);
    stall_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(500));
    stall_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(1000));
    stall_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(11000));
    let stall_tps = stall_meter
        .finalize_tps_at(Some(200), base + Duration::from_millis(12000))
        .unwrap();
    assert!(
        (79.0..=81.0).contains(&stall_tps),
        "unexpected stall-adjusted tps={}",
        stall_tps
    );

    // Fallback interval-only mode (no reported tokens) MUST exclude Chunk 1 fencepost inflation
    let mut fb_meter = ActiveStreamSpeedMeter::default();
    fb_meter.start_turn_at(base);
    fb_meter.record_chunk_at(&"a".repeat(160), false, base);
    for step in 1..=5 {
        fb_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(step * 200));
    }
    let fb_tps = fb_meter
        .finalize_tps_at(None, base + Duration::from_millis(1000))
        .unwrap();
    assert!(
        (98.0..=102.0).contains(&fb_tps),
        "unexpected fallback interval tps={}",
        fb_tps
    );

    // Separate thoughtTokens summed (Gemini/ACP), nested reasoning_tokens NOT double-counted (OpenAI)
    assert_eq!(meter.effective_output_tokens(Some(60), Some(40), false, Some(100), Some(200)), 100);
    assert_eq!(meter.effective_output_tokens(Some(100), Some(40), true, Some(100), Some(200)), 100);
    // Streamed thought compensated when provider only reports visible outputTokens
    let mut comp_meter = ActiveStreamSpeedMeter::default();
    comp_meter.start_turn_at(base);
    comp_meter.record_chunk_at(&chunk_txt, true, base + Duration::from_millis(200));
    comp_meter.record_chunk_at(&chunk_txt, true, base + Duration::from_millis(400));
    comp_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(600));
    comp_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(800));
    comp_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(1000));
    assert_eq!(comp_meter.effective_output_tokens(Some(60), None, false, None, None), 100);

    // Verify nested completion_tokens_details.reasoning_tokens sets thought_included flag
    let mut oai_reason = serde_json::Map::new();
    assert!(merge_acp_usage(
        &mut oai_reason,
        &json!({
            "prompt_tokens": 1000,
            "completion_tokens": 200,
            "completion_tokens_details": { "reasoning_tokens": 120 }
        }),
        true
    ));
    assert_eq!(oai_reason["last_turn_thought_tokens"], json!(120));
    assert_eq!(oai_reason["last_turn_thought_included_in_output"], json!(true));

    // Anthropic additive shape (input_tokens excludes cache_read_input_tokens)
    let mut anth = serde_json::Map::new();
    assert!(merge_acp_usage(
        &mut anth,
        &json!({
            "input_tokens": 500,
            "cache_read_input_tokens": 9000,
            "cache_creation_input_tokens": 500
        }),
        true
    ));
    assert_eq!(anth["cache_hit_pct"], json!(90.0));

    // OpenAI nested prompt_tokens_details shape
    let mut oai = serde_json::Map::new();
    assert!(merge_acp_usage(
        &mut oai,
        &json!({
            "prompt_tokens": 4000,
            "prompt_tokens_details": { "cached_tokens": 3000 }
        }),
        false
    ));
    assert_eq!(oai["cache_hit_pct"], json!(75.0));

    // Real agy-acp (Gemini) uncached inputTokens shape across 3 turns + live turnUsage snapshot
    let mut agy = serde_json::Map::new();
    // Simulate mid-turn usage_update arriving before Turn 1 result (must NOT double-count thought_tokens)
    assert!(merge_acp_usage(
        &mut agy,
        &json!({
            "inputTokens": 22132,
            "outputTokens": 27,
            "cachedReadTokens": 0,
            "cachedWriteTokens": 0,
            "thoughtTokens": 24,
            "totalTokens": 22159
        }),
        false
    ));
    assert!(merge_acp_usage(
        &mut agy,
        &json!({
            "inputTokens": 22132,
            "outputTokens": 27,
            "cachedReadTokens": 0,
            "cachedWriteTokens": 0,
            "thoughtTokens": 24,
            "totalTokens": 22159
        }),
        true
    ));
    assert_eq!(agy["cache_hit_pct"], json!(0.0));
    assert_eq!(agy["last_turn_cache_hit_pct"], json!(0.0));
    assert_eq!(agy["cum_input_tokens"], json!(22132));
    assert_eq!(agy["cum_uncached_input_tokens"], json!(22132));
    assert_eq!(agy["thought_tokens"], json!(24));
    assert_eq!(agy["cum_thought_tokens"], json!(24));

    // Turn 2: 2295 uncached + 19939 cached = 22234 total input (totalTokens 22242 incl 8 out)
    assert!(merge_acp_usage(
        &mut agy,
        &json!({
            "inputTokens": 2295,
            "outputTokens": 8,
            "cachedReadTokens": 19939,
            "cachedWriteTokens": 0,
            "thoughtTokens": 5,
            "totalTokens": 22242
        }),
        true
    ));
    assert_eq!(agy["last_turn_input_tokens"], json!(22234));
    assert_eq!(agy["last_turn_uncached_input_tokens"], json!(2295));
    assert_eq!(agy["last_turn_cache_hit_pct"], json!(89.7));
    assert_eq!(agy["cum_input_tokens"], json!(44366));
    assert_eq!(agy["cum_uncached_input_tokens"], json!(24427));
    assert_eq!(agy["cum_cache_read_tokens"], json!(19939));
    assert_eq!(agy["cache_hit_pct"], json!(44.9));

    // Live mid-turn usage_update snapshot MUST update last_turn_* without clobbering cum_*
    assert!(merge_acp_usage(
        &mut agy,
        &json!({
            "inputTokens": 2132,
            "outputTokens": 8,
            "cachedReadTokens": 20185,
            "cachedWriteTokens": 0,
            "thoughtTokens": 5,
            "totalTokens": 22325
        }),
        false
    ));
    assert_eq!(agy["last_turn_cache_hit_pct"], json!(90.4));
    assert_eq!(agy["cum_input_tokens"], json!(44366));
    assert_eq!(agy["cache_hit_pct"], json!(44.9));

    // Thought tokens MUST NOT double-count when input + output == total (real agy-acp shape)
    assert_eq!(
        meter.effective_output_tokens(Some(23), Some(20), false, Some(21927), Some(21950)),
        23
    );

    // Static session preamble stays byte-identical across sessions with different titles
    let p_a = format_static_session_preamble(false, "thread", true, "E:/repo", None);
    let p_b = format_static_session_preamble(false, "thread", true, "E:/repo", None);
    assert_eq!(p_a, p_b);
    assert!(!p_a.contains("title="));

    // Multi-step turn-cumulative agy-acp usage_update delta computes true latest-step hit rate
    let mut step_usage = serde_json::Map::new();
    let mut step_snap = None;
    assert!(merge_acp_usage_with_step_delta(
        &mut step_usage,
        &json!({
            "inputTokens": 246733,
            "cachedReadTokens": 1655691,
            "cachedWriteTokens": 0,
            "outputTokens": 60183
        }),
        false,
        &mut step_snap
    ));
    assert!(merge_acp_usage_with_step_delta(
        &mut step_usage,
        &json!({
            "inputTokens": 249637,
            "cachedReadTokens": 1898312,
            "cachedWriteTokens": 0,
            "outputTokens": 84775
        }),
        false,
        &mut step_snap
    ));
    // Delta step: (1898312-1655691) / (2147949-1902424) = 242621 / 245525 = 98.8%
    assert_eq!(step_usage["last_step_cache_hit_pct"], json!(98.8));
    assert_eq!(step_usage["last_turn_cache_hit_pct"], json!(88.4));
    // Duplicate final turn result with identical totals preserves last_step_cache_hit_pct
    assert!(merge_acp_usage_with_step_delta(
        &mut step_usage,
        &json!({
            "inputTokens": 249637,
            "cachedReadTokens": 1898312,
            "cachedWriteTokens": 0,
            "outputTokens": 84775
        }),
        true,
        &mut step_snap
    ));
    assert_eq!(step_usage["last_step_cache_hit_pct"], json!(98.8));

    // Legacy pre-normalization cumulative row (cum_input < cum_cache_read) repairs cleanly on next turn
    let mut legacy = serde_json::Map::new();
    legacy.insert("cum_input_tokens".to_string(), json!(584036));
    legacy.insert("cum_cache_read_tokens".to_string(), json!(4455474));
    legacy.insert("cum_cache_write_tokens".to_string(), json!(0));
    assert!(merge_acp_usage_with_step_delta(
        &mut legacy,
        &json!({
            "inputTokens": 2000,
            "cachedReadTokens": 98000,
            "cachedWriteTokens": 0,
            "outputTokens": 500
        }),
        true,
        &mut None
    ));
    assert_eq!(legacy["cum_input_tokens"], json!(5139510));
    assert_eq!(legacy["cum_cache_read_tokens"], json!(4553474));
    assert_eq!(legacy["cache_hit_pct"], json!(88.6));
}

#[test]
fn enrich_dsh_projcache_extracts_cumulative_and_last_turn_cache_hit_rate() {
    assert!(is_safe_session_filename("d397a405-4ef1-4b0f-b676-525b30e1bf0e"));
    assert!(!is_safe_session_filename("../escape"));
    assert!(!is_safe_session_filename("a/b"));
    assert!(!is_safe_session_filename(""));

    let tmp = std::env::temp_dir().join(format!(
        "ade_dsh_projcache_{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    let fixture = json!({
        "version": 1,
        "record": {
            "rows": {
                "tokenUsage": {
                    "ver": 2,
                    "seq": 619,
                    "val": {
                        "totals": {
                            "uncachedInputTokens": 159678,
                            "outputTokens": 60406,
                            "cacheReadTokens": 11383808,
                            "cacheWriteTokens": 0
                        },
                        "last": {
                            "turn": 2,
                            "step": 77,
                            "buckets": {
                                "uncachedInputTokens": 1061,
                                "outputTokens": 1599,
                                "cacheReadTokens": 316928,
                                "cacheWriteTokens": 0
                            }
                        }
                    }
                }
            }
        }
    });
    fs::write(&tmp, fixture.to_string()).unwrap();

    let mut usage = serde_json::Map::new();
    usage.insert("used".to_string(), json!(176995));
    usage.insert("size".to_string(), json!(1000000));

    assert!(enrich_dsh_projcache_usage_from_path(&mut usage, &tmp));
    // Context occupancy preserved
    assert_eq!(usage["used"], json!(176995));
    assert_eq!(usage["size"], json!(1000000));
    // Cumulative: 11383808 / (159678 + 11383808) = 98.6%
    assert_eq!(usage["uncached_input_tokens"], json!(159678));
    assert_eq!(usage["cum_cache_read_tokens"], json!(11383808));
    assert_eq!(usage["cum_input_tokens"], json!(11543486));
    assert_eq!(usage["cum_output_tokens"], json!(60406));
    assert_eq!(usage["cache_hit_pct"], json!(98.6));
    // Last step: 316928 / (1061 + 316928) = 99.7%
    assert_eq!(usage["last_turn_cache_hit_pct"], json!(99.7));
    assert_eq!(usage["last_step_cache_hit_pct"], json!(99.7));
    assert_eq!(usage["last_step_uncached_input_tokens"], json!(1061));

    // Same seq -> idempotent no-op (avoids redundant SQLite writes & SSE pushes)
    assert!(!enrich_dsh_projcache_usage_from_path(&mut usage, &tmp));

    let _ = fs::remove_file(&tmp);
}

#[tokio::test]
async fn cancel_turn_settles_autonomous_round_immediately() {
    let dir = make_test_repo();
    let (tx, _) = broadcast::channel(32);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Auto Round Cancel Test".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    // Simulate an autonomous background round where no `session/prompt` is in flight:
    // cancel_turn must immediately settle (`settled=true`, `status=READY`) and emit `turn_end`.
    let cancelled = mgr.cancel_turn_with_options(&sid, false).await.unwrap();
    assert_eq!(cancelled["settled"], json!(true));
    assert_eq!(cancelled["cancelled_autonomous"], json!(true));
    assert_eq!(cancelled["status"], json!("READY"));

    let detail = mgr.get_session_detail(&sid).await.unwrap();
    let evs = detail["events"].as_array().unwrap();
    assert!(
        evs.iter().any(|e| {
            e["kind"] == "turn_end" && e["payload"]["stop_reason"] == "cancelled"
        }),
        "expected turn_end(cancelled) event, got: {:?}",
        evs
    );

    let _ = mgr.close_session(&sid).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn parent_thread_workflow_takeover_and_dedicated_dispatch() {
    let dir = make_test_repo();
    let (tx, _) = broadcast::channel(32);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // 1. Create a main conversation thread
    let thread = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Main Session Calling Workflow".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let parent_sid = thread["session"]["session_id"].as_str().unwrap().to_string();

    // 2. Persist a run triggered from that main thread (`trigger_source == "thread:<parent_sid>"`)
    let run_id = "run_parent_takeover_test";
    let run = store::RunRecord {
        run_id: run_id.to_string(),
        workflow_id: "demo_flow".to_string(),
        workflow_version: "1.0.0".to_string(),
        status: "RUNNING".to_string(),
        trigger_source: format!("thread:{}", parent_sid),
        params: json!({}),
        current_step_id: Some("step_1".to_string()),
        created_at: "2026-12-23T02:30:00Z".to_string(),
        started_at: Some("2026-12-23T02:30:00Z".to_string()),
        finished_at: None,
        duration_ms: None,
        summary: "running".to_string(),
        suspend_info: json!({}),
        graph_snapshot: json!({}),
        steps: vec![],
        artifacts: vec![],
        logs: vec![],
    };
    store::save_run(&dir, &run).unwrap();

    // 3. Default ensure_run_tracker_session lets the main thread take over directly (no extra session spawned)
    let takeover = mgr
        .ensure_run_tracker_session(run_id, "demo_flow", None, "auto_wf_read", None)
        .await
        .unwrap();
    assert_eq!(takeover["takeover_mode"], json!("main_thread"));
    assert_eq!(takeover["session"]["session_id"], json!(parent_sid));
    assert_eq!(takeover["parent_session_id"], json!(parent_sid));

    // 4. Milestone sync records a zero-token workflow_milestone event on the main thread
    mgr.notify_run_milestone(
        run_id,
        "demo_flow",
        "WAITING_HUMAN",
        Some("gate_1"),
        json!({ "summary": "waiting at L2 gate" }),
    )
    .await;
    let detail = mgr.get_session_detail(&parent_sid).await.unwrap();
    let evs = detail["events"].as_array().unwrap();
    assert!(evs.iter().any(|e| e["kind"] == "workflow_milestone" && e["payload"]["run_id"] == run_id));

    // 5. Explicitly dispatching a dedicated monitor AI creates an isolated __run_tracker__ session
    let dispatched = mgr
        .ensure_run_tracker_session_with_options(run_id, "demo_flow", Some("mock-acp"), "auto_wf_read", None, true)
        .await
        .unwrap();
    assert_eq!(dispatched["takeover_mode"], json!("dedicated"));
    assert_eq!(dispatched["parent_session_id"], json!(parent_sid));
    let dedicated_sid = dispatched["session"]["session_id"].as_str().unwrap().to_string();
    assert_ne!(dedicated_sid, parent_sid);

    let _ = mgr.close_session(&dedicated_sid).await;
    let _ = mgr.close_session(&parent_sid).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn idle_reaper_evicts_expired_sessions_and_preserves_fresh_ones() {
    let dir = std::env::temp_dir().join(format!("ade_reap_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::create_dir_all(dir.join("runs")).unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        serde_json::to_string_pretty(&json!({
            "acp_providers": {
                "mock-acp": { "label": "Mock ACP", "enabled": true, "builtin_mock": true, "multiplex": true }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let (tx, _) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Idle Reap Test".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    assert_eq!(mgr.active_session_count(), 1);

    // Fresh session is NOT reaped when TTL is 60s
    let r_fresh = mgr
        .reap_idle_resources(Duration::from_secs(60), Duration::from_secs(60))
        .await;
    assert_eq!(r_fresh.sessions_reaped, 0);
    assert_eq!(mgr.active_session_count(), 1);

    // With 0s TTL, idle non-turning session + unreferenced pooled connection are both reaped cleanly
    let r_expired = mgr
        .reap_idle_resources(Duration::ZERO, Duration::ZERO)
        .await;
    assert_eq!(r_expired.sessions_reaped, 1);
    assert_eq!(mgr.active_session_count(), 0);
    assert_eq!(mgr.pooled_connection_count(), 0);

    // Persisted history remains intact in SQLite with status CLOSED (non-live) for seamless resume
    let detail = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(detail["session"]["status"], json!("CLOSED"));
    assert_eq!(detail["session"]["live"], json!(false));

    // Resuming the reaped session transparently revives it back to live
    let resumed = mgr.resume_session(&sid).await.unwrap();
    assert_eq!(resumed["session"]["live"], json!(true));
    assert_eq!(mgr.active_session_count(), 1);

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn repair_switched_session_providers_and_resume_fallback_on_dead_sid() {
    let dir = std::env::temp_dir().join(format!(
        "ade_repair_sw_{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::create_dir_all(dir.join("runs")).unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        serde_json::to_string_pretty(&json!({
            "acp_providers": {
                "mock-acp": { "label": "Mock ACP", "enabled": true, "builtin_mock": true, "multiplex": true }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // Simulate legacy broken row: provider_id stuck on "old-provider" while latest
    // provider_switched event switched to "mock-acp" and acp_session_id points to a dead sid.
    let sid = "thr_broken_switch_01";
    let mut broken = store::SupervisorSessionRow {
        session_id: sid.to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Legacy Switched Thread".to_string(),
        project_id: None,
        cwd: Some(dir.to_string_lossy().to_string()),
        worktree_path: None,
        provider_id: "stale-other-provider".to_string(),
        acp_session_id: Some("dead-sid-from-other-provider".to_string()),
        status: "CLOSED".to_string(),
        permission_policy: "ask_all".to_string(),
        supervision_mode: "dev".to_string(),
        agent_info: json!({}),
        config_options: json!([{ "id": "model", "currentValue": "stale-foreign-model", "options": [] }]),
        usage: json!({}),
        error: None,
        created_at: "2026-12-22T05:00:00Z".to_string(),
        updated_at: "2026-12-22T05:00:00Z".to_string(),
        closed_at: None,
    };
    store::save_supervisor_session(&dir, &mut broken).unwrap();
    store::append_supervisor_event(
        &dir,
        sid,
        None,
        None,
        "provider_switched",
        &json!({
            "from_provider": "stale-other-provider",
            "to_provider": "mock-acp",
            "acp_session_id": "dead-sid-from-other-provider"
        }),
    )
    .unwrap();

    // 1. Constructing SupervisorManager auto-repairs provider_id in SQLite
    let (tx, _) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);
    let repaired = store::get_supervisor_session(&dir, sid).unwrap().unwrap();
    assert_eq!(repaired.provider_id, "mock-acp");

    // 2. Resuming with a dead acp_session_id MUST NOT swallow failure; it must fall back
    //    to fresh_continuation with a valid new acp_session_id and fresh provider config_options.
    let resumed = mgr.resume_session(sid).await.unwrap();
    assert_eq!(resumed["session"]["provider_id"], json!("mock-acp"));
    assert_eq!(resumed["session"]["live"], json!(true));
    let new_acp_sid = resumed["session"]["acp_session_id"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(
        !new_acp_sid.is_empty() && new_acp_sid != "dead-sid-from-other-provider",
        "Expected fresh acp_session_id on dead sid fallback, got: {}",
        new_acp_sid
    );
    let cfg_str = serde_json::to_string(&resumed["session"]["config_options"]).unwrap();
    assert!(
        !cfg_str.contains("stale-foreign-model"),
        "Stale foreign provider model leaked after fresh_continuation: {}",
        cfg_str
    );
    assert!(
        cfg_str.contains("mock-fast"),
        "Expected fresh mock-acp config_options, got: {}",
        cfg_str
    );

    // 3. Subsequent prompt MUST succeed cleanly without Session not found!
    mgr.send_prompt(sid, "hello after repair", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "assistant_message")
    })
    .await;
    let final_det = mgr.get_session_detail(sid).await.unwrap();
    assert!(
        !final_det["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "error"),
        "Unexpected error event after self-healed resume!"
    );

    let _ = mgr.close_session(sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn permission_purpose_extracts_git_diff_summary_and_agent_rationale() {
    // 1. Exact real-world AGY `run_command` git diff payload
    let raw_git = json!({
        "CommandLine": "git -C \"E:\\work\\MCU库\" diff --stat tools/mcu_manager.py tools/mcu_manager.html tools/test_mcu_manager.py",
        "WaitMsBeforeAsync": 10000,
        "toolSummary": "Check git diff summary"
    });
    let info = build_permission_purpose(
        "git -C \"E:\\work\\MCU库\" diff --stat tools/mcu_manager.py",
        "execute",
        &raw_git,
        None,
        None,
    );
    assert_eq!(info.action_category, "只读检查");
    assert_eq!(info.purpose_source, "tool_summary");
    assert!(
        info.purpose.contains("Git 变更统计") && info.purpose.contains("Check git diff summary"),
        "unexpected purpose: {}",
        info.purpose
    );
    assert!(
        info.target_preview
            .as_deref()
            .unwrap_or("")
            .contains("diff --stat tools/mcu_manager.py"),
        "unexpected target_preview: {:?}",
        info.target_preview
    );

    // 2. Agent rationale captured right before an edit call without explicit summary
    let raw_edit = json!({ "path": "web/src/components/AppSidebar.tsx" });
    let edit_info = build_permission_purpose(
        "edit_file",
        "edit",
        &raw_edit,
        None,
        Some("我先给侧边栏会话菜单补充 AI 生成标题入口。"),
    );
    assert_eq!(edit_info.action_category, "修改文件");
    assert_eq!(edit_info.purpose_source, "agent_intent");
    assert!(edit_info.purpose.contains("AI 生成标题入口"));

    // 3. Destructive command warning category
    let raw_rm = json!({ "command": "rm -rf temp_build" });
    let rm_info = build_permission_purpose("run_command", "execute", &raw_rm, None, None);
    assert_eq!(rm_info.action_category, "删除文件");
    assert!(rm_info.purpose.contains("删除"));

    // 4. MCP batch_search with "Run " prefix: must never self-echo tool title and must suppress raw English thought
    let raw_mcp_glob = json!({
        "queries": [
            { "type": "glob", "pattern": "*" },
            { "type": "glob", "pattern": "web/*" }
        ],
        "toolSummary": "List workspace files across directories"
    });
    let mcp_info = build_permission_purpose(
        "Run mcp_agy-fast_fast_batch_search",
        "other",
        &raw_mcp_glob,
        None,
        Some("Directory listing confirms a workflow runtime structure with active profiles."),
    );
    assert_eq!(mcp_info.action_category, "MCP · 只读");
    assert!(
        mcp_info.purpose.contains("列出工作区目录和文件结构（只读）"),
        "expected natural Chinese purpose, got: {}",
        mcp_info.purpose
    );
    assert!(
        !mcp_info.purpose.contains("执行「Run mcp_"),
        "must not self-echo tool title: {}",
        mcp_info.purpose
    );
    assert_eq!(mcp_info.agent_rationale, None);

    // 5. Unknown MCP tool with "Run " prefix and Chinese toolSummary uses human Chinese directly
    let raw_mcp_zh = json!({
        "toolSummary": "扫描项目里的插件清单，检查是否有未注册入口"
    });
    let mcp_zh = build_permission_purpose(
        "Run mcp_custom_scan_plugins",
        "other",
        &raw_mcp_zh,
        None,
        None,
    );
    assert_eq!(mcp_zh.purpose, "扫描项目里的插件清单，检查是否有未注册入口");
    assert_eq!(mcp_zh.target_preview, None);

    // 6. Unknown MCP tool without summary never self-echoes "对 Run ... 执行「Run ...」"
    let mcp_plain = build_permission_purpose(
        "Run mcp_custom_sync",
        "other",
        &json!({}),
        None,
        None,
    );
    assert!(
        !mcp_plain.purpose.contains("对 Run ") && mcp_plain.purpose.contains("custom_sync"),
        "unexpected generic mcp purpose: {}",
        mcp_plain.purpose
    );

    // 7. English locale produces natural English category & purpose with zero self-echo
    let en_mcp = build_permission_purpose_for_locale(
        "Run mcp_agy-fast_fast_batch_search",
        "other",
        &raw_mcp_glob,
        None,
        None,
        true,
    );
    assert_eq!(en_mcp.action_category, "MCP · Read-only");
    assert_eq!(en_mcp.purpose, "List workspace files across directories");

    let en_inferred = build_permission_purpose_for_locale(
        "Run mcp_agy-fast_fast_batch_search",
        "other",
        &json!({ "queries": [{ "type": "glob", "pattern": "*" }] }),
        None,
        None,
        true,
    );
    assert_eq!(en_inferred.action_category, "MCP · Read-only");
    assert!(en_inferred.purpose.contains("List workspace files"));
}

#[test]
fn sanitize_generated_title_handles_quotes_prefixes_and_rejects_noise() {
    assert_eq!(
        sanitize_generated_title("<think>reasoning</think>\n标题：「给工具面板添加打开文件夹入口」。"),
        Some("给工具面板添加打开文件夹入口".to_string())
    );
    assert_eq!(
        sanitize_generated_title("Title: \"Fix ACP session resume fallback\"."),
        Some("Fix ACP session resume fall…".to_string())
    );
    assert_eq!(sanitize_generated_title("{\"title\":\"bad\"}"), None);
    assert_eq!(sanitize_generated_title("抱歉，无法生成标题"), None);
}

#[tokio::test]
async fn auto_title_and_permission_purpose_work_end_to_end() {
    let dir = std::env::temp_dir().join(format!(
        "wf_auto_title_perm_{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::create_dir_all(dir.join("runs")).unwrap();
    fs::write(
        dir.join("registry").join("tools.json"),
        serde_json::to_string_pretty(&json!({
            "tools": {},
            "acp_providers": {
                "mock-acp": { "label": "Mock ACP", "enabled": true, "builtin_mock": true, "multiplex": true }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let (tx, _) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // 1. Auto-title summarizes first substantive task prompt on multiplexed mock-acp
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("需要给tool的面板加一个...".to_string()),
            permission_policy: Some("ask_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            scope_kind: Some("thread".to_string()),
            initial_prompt: Some("需要给tool的面板加一个打开文件夹按钮，方便快速定位文件".to_string()),
            auto_title: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["title"].as_str() == Some("给工具面板添加打开文件夹入口")
    })
    .await;
    let det = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(
        det["session"]["title"].as_str(),
        Some("给工具面板添加打开文件夹入口")
    );

    // 2. Trigger permission request (`exec_cmd`) and assert purpose/category/target_preview are populated
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;
    mgr.send_prompt(&sid, "exec_cmd", None, false).await.unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "WAITING_PERMISSION"
            && !d["session"]["pending_permissions"]
                .as_array()
                .map(|a| a.is_empty())
                .unwrap_or(true)
    })
    .await;
    let perm_det = mgr.get_session_detail(&sid).await.unwrap();
    let perm = &perm_det["session"]["pending_permissions"][0];
    assert_eq!(perm["action_category"].as_str(), Some("执行命令"));
    assert!(
        perm["purpose"]
            .as_str()
            .unwrap_or("")
            .contains("Run workspace tests"),
        "expected purpose with toolSummary, got: {:?}",
        perm["purpose"]
    );
    assert_eq!(
        perm["target_preview"].as_str(),
        Some("cargo test --workspace")
    );
    let req_id = perm["request_id"].as_str().unwrap().to_string();
    mgr.resolve_permission(&sid, &req_id, Some("allow_once"), false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;

    // 3. Manual rename and explicit on-demand generate_session_title
    mgr.rename_session(&sid, "手动临时名称").await.unwrap();
    let regen = mgr.generate_session_title(&sid).await.unwrap();
    assert_eq!(
        regen["title"].as_str(),
        Some("给工具面板添加打开文件夹入口")
    );

    // 4. Verify orphaned pending permissions are automatically drained when a turn finishes.
    {
        let live_map = mgr.live.lock().await;
        let live_sess = live_map.get(&sid).expect("live session");
        let (tx, _rx) = oneshot::channel();
        let mut st = live_sess.state.lock().await;
        st.pending_permissions.insert(
            "perm_orphan_test".to_string(),
            PendingPermissionEntry {
                public: PendingPermissionPublic {
                    request_id: "perm_orphan_test".to_string(),
                    session_id: sid.clone(),
                    tool_call_id: "tc_orphan".to_string(),
                    tool_title: "read runs/runtime.db".to_string(),
                    tool_kind: "read".to_string(),
                    raw_input: json!({ "path": "runs/runtime.db" }),
                    options: vec![],
                    privacy_warning: None,
                    purpose: "测试僵尸授权清理".to_string(),
                    purpose_source: "synthesized".to_string(),
                    action_category: "读取文件".to_string(),
                    target_preview: Some("runs/runtime.db".to_string()),
                    agent_rationale: None,
                    created_at: now_iso_utc(),
                },
                tx: Some(tx),
            },
        );
    }
    assert!(
        !mgr.list_all_pending_permissions().await.is_empty(),
        "orphan permission should be present before turn_end"
    );
    mgr.send_prompt(&sid, "hello clean turn", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["session"]["pending_permissions"]
                .as_array()
                .map(|a| a.is_empty())
                .unwrap_or(false)
    })
    .await;
    assert!(
        mgr.list_all_pending_permissions().await.is_empty(),
        "orphaned permissions must be drained on turn_end"
    );

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn semantic_compaction_and_nonblocking_prompt_queue_work_end_to_end() {
    let dir = std::env::temp_dir().join(format!("ade_sup_cmp_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("runs")).unwrap();
    let (tx, _) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Compaction & Queue Test".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            scope_kind: Some("thread".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    mgr.send_prompt(&sid, "初始目标：重构串口校验并决定保留兼容协议", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;

    let cmp = mgr
        .compact_session(&sid, Some(2), Some("准备进入第二阶段"))
        .await
        .unwrap();
    assert_eq!(cmp["compaction"]["ok"], true);
    assert!(cmp["compaction"]["before_turns"].as_u64().unwrap() >= 1);
    assert!(cmp["compaction"]["compacted_chars"].as_u64().unwrap() > 40);

    mgr.send_prompt(&sid, "echo_context verify compact", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "assistant_message"
                    && e["payload"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("[CTX_ECHO")
            })
    })
    .await;
    let det = mgr.get_session_detail(&sid).await.unwrap();
    let events = det["events"].as_array().unwrap();
    assert!(events.iter().any(|e| e["kind"] == "session_compacted"));
    let last_reply = events
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        last_reply.contains("语义压实快照") && last_reply.contains("准备进入第二阶段"),
        "expected compacted context packet in next turn, got: {}",
        last_reply
    );

    mgr.send_prompt(&sid, "slow_turn", None, false).await.unwrap();
    let queued = mgr
        .send_prompt_with_mode(&sid, "queued follow-up message", None, false, &[], Some("queue"))
        .await
        .unwrap();
    assert_eq!(queued["queued"], true);
    assert_eq!(queued["queue_position"], 1);

    wait_until(6000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        let ready = d["session"]["status"] == "READY";
        let has_q_msg = d["events"]
            .as_array()
            .map(|arr| {
                arr.iter().any(|e| {
                    e["kind"] == "user_message"
                        && e["payload"]["text"].as_str() == Some("queued follow-up message")
                })
            })
            .unwrap_or(false);
        ready && has_q_msg
    })
    .await;

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn steer_interrupts_active_turn_without_404_and_preserves_queue_order() {
    let dir = std::env::temp_dir().join(format!("ade_sup_steer_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("runs")).unwrap();
    let (tx, _) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Steer & Queue Order Test".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            scope_kind: Some("thread".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    mgr.send_prompt(&sid, "slow_cancel task", None, false)
        .await
        .unwrap();
    let queued = mgr
        .send_prompt_with_mode(
            &sid,
            "queued after steer",
            None,
            false,
            &[],
            Some("queue"),
        )
        .await
        .unwrap();
    assert_eq!(queued["queued"], true);
    assert_eq!(queued["queue_position"], 1);

    let steered = mgr
        .send_prompt_with_mode(
            &sid,
            "steered urgent prompt",
            None,
            false,
            &[],
            Some("steer"),
        )
        .await;
    assert!(
        steered.is_ok(),
        "steer must succeed without 404, got: {:?}",
        steered.err().map(|e| e.message)
    );

    wait_until(6000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        let ready = d["session"]["status"] == "READY";
        let events = d["events"].as_array();
        let has_steered = events
            .map(|arr| {
                arr.iter().any(|e| {
                    e["kind"] == "user_message"
                        && e["payload"]["text"].as_str() == Some("steered urgent prompt")
                })
            })
            .unwrap_or(false);
        let has_queued = events
            .map(|arr| {
                arr.iter().any(|e| {
                    e["kind"] == "user_message"
                        && e["payload"]["text"].as_str() == Some("queued after steer")
                })
            })
            .unwrap_or(false);
        ready && has_steered && has_queued
    })
    .await;

    let det = mgr.get_session_detail(&sid).await.unwrap();
    let events = det["events"].as_array().unwrap();
    assert!(
        events.iter().any(|e| e["kind"] == "turn_steered"),
        "expected turn_steered event"
    );
    assert!(
        events.iter().any(|e| e["kind"] == "prompt_dequeued"),
        "expected prompt_dequeued event"
    );
    let steered_idx = events
        .iter()
        .position(|e| {
            e["kind"] == "user_message"
                && e["payload"]["text"].as_str() == Some("steered urgent prompt")
        })
        .expect("steered user_message index");
    let queued_idx = events
        .iter()
        .position(|e| {
            e["kind"] == "user_message"
                && e["payload"]["text"].as_str() == Some("queued after steer")
        })
        .expect("queued user_message index");
    assert!(
        steered_idx < queued_idx,
        "steered message ({}) must run before queued message ({})",
        steered_idx,
        queued_idx
    );

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn queued_prompt_steer_jumps_queue_and_remove_works() {
    let dir = std::env::temp_dir().join(format!("ade_sup_qsteer_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::create_dir_all(dir.join("workflows")).unwrap();
    let (tx, _) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            session_id: None,
            provider_id: Some("mock-acp".to_string()),
            title: Some("queue-steer-test".to_string()),
            project_id: None,
            cwd: Some(dir.to_string_lossy().to_string()),
            worktree_path: None,
            permission_policy: Some("auto_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            scope_kind: Some("thread".to_string()),
            initial_prompt: None,
            inject_memory: Some(false),
            extra_preamble: None,
            disabled_mcp_servers: None,
            attachments: Vec::new(),
            auto_title: Some(false),
            tool_packs: Vec::new(),
            allowed_tools: Vec::new(),
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    mgr.send_prompt_with_mode(&sid, "slow_cancel initial work", None, false, &[], None)
        .await
        .unwrap();
    wait_until(2000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "RUNNING"
    })
    .await;

    let q1 = mgr
        .send_prompt_with_mode(&sid, "first queued item", None, false, &[], Some("queue"))
        .await
        .unwrap();
    let q2 = mgr
        .send_prompt_with_mode(&sid, "second queued jump", None, false, &[], Some("queue"))
        .await
        .unwrap();
    let q1_id = q1["queue_id"].as_str().unwrap().to_string();
    let q2_id = q2["queue_id"].as_str().unwrap().to_string();
    let arr = q2["queued_prompts"].as_array().expect("queued_prompts array");
    assert_eq!(arr.len(), 2);
    assert_eq!(arr[0]["id"], q1_id);
    assert_eq!(arr[1]["id"], q2_id);
    let rev_q1 = q1["queue_rev"].as_u64().expect("q1 queue_rev");
    let rev_q2 = q2["queue_rev"].as_u64().expect("q2 queue_rev");
    assert!(rev_q1 < rev_q2, "queue_rev must increase q1 ({}) -> q2 ({})", rev_q1, rev_q2);

    // Jump the queue with q2: interrupts active turn, runs q2 immediately, preserves q1
    let jumped = mgr.steer_queued_prompt(&sid, &q2_id).await;
    assert!(
        jumped.is_ok(),
        "steer_queued_prompt should succeed, got: {:?}",
        jumped.as_ref().err().map(|e| e.message.clone())
    );
    let jumped_val = jumped.unwrap();
    let rev_steer = jumped_val["queue_rev"].as_u64().expect("steer queue_rev");
    assert!(rev_steer > rev_q2, "steer queue_rev ({}) must exceed q2 ({})", rev_steer, rev_q2);

    wait_until(6000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        let ready = d["session"]["status"] == "READY";
        let events = d["events"].as_array();
        let has_q1 = events
            .map(|a| a.iter().any(|e| e["kind"] == "user_message" && e["payload"]["text"] == "first queued item"))
            .unwrap_or(false);
        let has_q2 = events
            .map(|a| a.iter().any(|e| e["kind"] == "user_message" && e["payload"]["text"] == "second queued jump"))
            .unwrap_or(false);
        ready && has_q1 && has_q2
    })
    .await;

    let det = mgr.get_session_detail(&sid).await.unwrap();
    let events = det["events"].as_array().unwrap();
    let q2_idx = events
        .iter()
        .position(|e| e["kind"] == "user_message" && e["payload"]["text"] == "second queued jump")
        .unwrap();
    let q1_idx = events
        .iter()
        .position(|e| e["kind"] == "user_message" && e["payload"]["text"] == "first queued item")
        .unwrap();
    assert!(q2_idx < q1_idx, "jumped q2 ({}) must run before q1 ({})", q2_idx, q1_idx);
    let rev_after_drain = det["session"]["queue_rev"].as_u64().expect("post-drain queue_rev");
    assert!(
        rev_after_drain > rev_steer,
        "post-drain queue_rev ({}) must exceed steer ({})",
        rev_after_drain,
        rev_steer
    );
    assert_eq!(det["session"]["queued_count"], 0);
    assert!(det["session"]["queued_prompts"].as_array().unwrap().is_empty());

    // Verify remove_queued_prompt removes cleanly
    mgr.send_prompt_with_mode(&sid, "slow_cancel remove check", None, false, &[], None)
        .await
        .unwrap();
    wait_until(2000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "RUNNING"
    })
    .await;
    let q_del = mgr
        .send_prompt_with_mode(&sid, "to be removed", None, false, &[], Some("queue"))
        .await
        .unwrap();
    let q_del_id = q_del["queue_id"].as_str().unwrap().to_string();
    let after_rm = mgr.remove_queued_prompt(&sid, &q_del_id).await.unwrap();
    assert_eq!(after_rm["queued_count"], 0);
    assert_eq!(after_rm["queued_prompts"].as_array().unwrap().len(), 0);
    let rev_del = q_del["queue_rev"].as_u64().expect("q_del queue_rev");
    let rev_after_rm = after_rm["queue_rev"].as_u64().expect("after_rm queue_rev");
    assert!(
        rev_after_rm > rev_del,
        "after_rm queue_rev ({}) must exceed q_del ({})",
        rev_after_rm,
        rev_del
    );
    let _ = mgr.cancel_turn_with_options(&sid, true).await;

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn grouped_model_config_label_and_latest_provider_db_cache() {
    let grouped_cfg = json!([
        {
            "id": "model",
            "category": "model",
            "currentValue": "openrouter/deepseek-v4.1-flash",
            "options": [
                {
                    "group": "deepseek",
                    "name": "DeepSeek 官方",
                    "options": [
                        { "value": "deepseek/deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash" }
                    ]
                },
                {
                    "group": "openrouter",
                    "name": "OpenRouter",
                    "options": [
                        { "value": "openrouter/deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash" }
                    ]
                }
            ]
        }
    ]);
    assert_eq!(
        extract_model_label_from_config(&grouped_cfg).as_deref(),
        Some("DeepSeek-V4.1-Flash")
    );
    assert!(extract_model_option_from_config(&grouped_cfg).is_some());

    let dir = std::env::temp_dir().join(format!("ade_model_cache_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("runs")).unwrap();
    let mut row = store::SupervisorSessionRow {
        session_id: "thr_m_1".to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Model cache test".to_string(),
        project_id: None,
        cwd: None,
        worktree_path: None,
        provider_id: "dsh-acp".to_string(),
        acp_session_id: None,
        status: "CLOSED".to_string(),
        permission_policy: "ask_all".to_string(),
        supervision_mode: "dev".to_string(),
        agent_info: json!({}),
        config_options: grouped_cfg,
        usage: json!({}),
        error: None,
        created_at: "2026-12-25T05:00:00Z".to_string(),
        updated_at: "2026-12-25T05:00:00Z".to_string(),
        closed_at: None,
    };
    store::save_supervisor_session(&dir, &mut row).unwrap();

    let map = store::list_latest_provider_config_options(&dir);
    assert!(map.contains_key("dsh-acp"));
    assert_eq!(
        map["dsh-acp"]["currentValue"],
        json!("openrouter/deepseek-v4.1-flash")
    );

    let _ = fs::remove_dir_all(&dir);
}
