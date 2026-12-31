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
                    "command": "wf",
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
    assert_eq!(created["session"]["agent_info"]["name"], "workflow-mock-acp-rust");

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
    let mut inbox_rx = mgr.events_sender().subscribe();
    mgr.resolve_permission(&sid, &req_id_1, None, true)
        .await
        .unwrap();
    let mut saw_inbox_updated = false;
    while let Ok(ev) = inbox_rx.try_recv() {
        if ev["type"] == "inbox_updated" && ev["reason"] == "permission_resolved" {
            saw_inbox_updated = true;
            break;
        }
    }
    assert!(saw_inbox_updated, "resolve_permission must broadcast global inbox_updated SSE event");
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

#[tokio::test]
async fn triage_readonly_hard_guard_caps_policy_and_blocks_mutating_tools() {
    // Pure helper checks
    assert_eq!(cap_permission_for_supervision_mode("triage", "auto_all"), "auto_safe_all");
    assert_eq!(cap_permission_for_supervision_mode("triage", "auto_workspace_edit"), "auto_safe_all");
    assert_eq!(cap_permission_for_supervision_mode("triage", "auto_wf_read"), "auto_wf_read");
    assert_eq!(cap_permission_for_supervision_mode("triage", "ask_all"), "ask_all");
    assert_eq!(cap_permission_for_supervision_mode("dev", "auto_all"), "auto_all");

    assert!(is_triage_readonly_tool_allowed("read_file Cargo.toml", "read", false));
    assert!(is_triage_readonly_tool_allowed(
        "mcp_agy-fast_fast_batch_search",
        &infer_effective_tool_kind("other", "mcp_agy-fast_fast_batch_search"),
        false
    ));
    assert!(is_triage_readonly_tool_allowed("orlo_query_knowledge", "other", true));
    assert!(is_triage_readonly_tool_allowed("orlo_propose_evolution", "other", false));
    assert!(!is_triage_readonly_tool_allowed("edit main.c", "edit", false));
    assert!(!is_triage_readonly_tool_allowed("run exec_cmd", "execute", false));
    assert!(!is_triage_readonly_tool_allowed("orlo_batch_edit", "read", false));
    assert!(!is_triage_readonly_tool_allowed("orlo_run_checks", "other", false));
    assert!(!is_triage_readonly_tool_allowed("unknown_custom_mutator", "other", false));

    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // 1. Creating a `triage` session with `auto_all` MUST cap permission_policy to `auto_safe_all`
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Triage Hard Guard Test".to_string()),
            project_id: Some("self".to_string()),
            supervision_mode: Some("triage".to_string()),
            permission_policy: Some("auto_all".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(created["session"]["supervision_mode"], "triage");
    assert_eq!(created["session"]["permission_policy"], "auto_safe_all");
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    // 2. Attempting to escalate a `triage` session to `auto_all` / `auto_workspace_edit` MUST fail
    assert_eq!(
        mgr.update_permission_policy(&sid, "auto_all").await.unwrap_err().status_code,
        400
    );
    assert_eq!(
        mgr.update_permission_policy(&sid, "auto_workspace_edit").await.unwrap_err().status_code,
        400
    );
    // Narrowing to `auto_wf_read` and back to `auto_safe_all` MUST still work
    let narrowed = mgr.update_permission_policy(&sid, "auto_wf_read").await.unwrap();
    assert_eq!(narrowed["permission_policy"], "auto_wf_read");
    let restored = mgr.update_permission_policy(&sid, "auto_safe_all").await.unwrap();
    assert_eq!(restored["permission_policy"], "auto_safe_all");

    // 3. Read-only tool (`other_read` -> read_file Cargo.toml) MUST still succeed cleanly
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

    // 4. Write/edit tool (`edit main.c`) MUST be hard-rejected immediately by `triage_readonly_guard`
    //    (never approved, never stalled in WAITING_PERMISSION)
    mgr.send_prompt(&sid, "please edit main.c", None, false).await.unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "permission_decision"
                    && e["payload"]["tool_title"] == "edit main.c"
                    && e["payload"]["actor"] == "triage_readonly_guard"
                    && e["payload"]["auto_approved"] == false
            })
    })
    .await;

    // 5. Command execution tool (`exec_cmd`) MUST also be hard-rejected immediately by `triage_readonly_guard`
    mgr.send_prompt(&sid, "run exec_cmd", None, false).await.unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "permission_decision"
                    && e["payload"]["tool_kind"] == "execute"
                    && e["payload"]["actor"] == "triage_readonly_guard"
                    && e["payload"]["auto_approved"] == false
            })
    })
    .await;

    // 6. Offline escalation on closed triage session MUST also be rejected
    mgr.close_session(&sid).await.unwrap();
    assert_eq!(
        mgr.update_permission_policy(&sid, "auto_all").await.unwrap_err().status_code,
        400
    );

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
        "mcp__workflow-runtime__wf_batch_read",
        &json!({ "files": [{ "path": "src/main.rs" }] }),
        cwd,
    );
    assert!(safe_read && warn_read.is_none());
    assert_eq!(
        infer_effective_tool_kind("other", "mcp__workflow-runtime__wf_batch_read"),
        "read"
    );
    assert_eq!(
        should_auto_approve("auto_safe_all", safe_read, "read", warn_read.as_deref()),
        Some("policy_auto_safe_all")
    );

    // 2. orlo_batch_read targeting runs/runtime.db or outside cwd MUST raise privacy/escape warning!
    let (safe_sens, warn_sens) = assess_permission_privacy_with_cwd(
        "mcp__workflow-runtime__wf_batch_read",
        &json!({ "files": [{ "path": "runs/runtime.db" }] }),
        cwd,
    );
    assert!(!safe_sens && warn_sens.is_some());
    assert_eq!(
        should_auto_approve("auto_workspace_edit", safe_sens, "read", warn_sens.as_deref()),
        None
    );

    let (safe_esc, warn_esc) = assess_permission_privacy_with_cwd(
        "mcp__workflow-runtime__wf_batch_edit",
        &json!({ "edits": [{ "path": "../outside.txt", "hunks": [] }] }),
        cwd,
    );
    assert!(!safe_esc && warn_esc.is_some());

    // 3. orlo_batch_edit inside workspace -> blocked under auto_safe_all, auto-approved under auto_workspace_edit
    let (safe_ed, warn_ed) = assess_permission_privacy_with_cwd(
        "mcp__workflow-runtime__wf_batch_edit",
        &json!({ "edits": [{ "path": "src/main.rs", "hunks": [] }] }),
        cwd,
    );
    assert!(!safe_ed && warn_ed.is_none());
    assert_eq!(
        infer_effective_tool_kind("other", "mcp__workflow-runtime__wf_batch_edit"),
        "edit"
    );
    assert_eq!(should_auto_approve("auto_safe_all", safe_ed, "edit", None), None);
    assert_eq!(
        should_auto_approve("auto_workspace_edit", safe_ed, "edit", None),
        Some("policy_auto_workspace_edit")
    );

    // 4. orlo_run_checks -> execute -> MUST NOT auto-approve even under auto_workspace_edit
    assert_eq!(
        infer_effective_tool_kind("other", "mcp__workflow-runtime__wf_run_checks"),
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
    assert!((2.8..=3.6).contains(&estimate_chunk_tokens("你好世界")));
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
    assert_eq!(agy["last_turn_thought_included_in_output"], json!(true));
    assert_eq!(agy["thought_included_in_output"], json!(true));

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
    assert_eq!(step_usage["cache_low_streak"], json!(0));

    // Consecutive low-hit streak: single best-effort miss = 1, sustained miss = 2, recovery resets to 0
    let mut streak_usage = serde_json::Map::new();
    for (i, (inp, cr)) in [(21452u64, 0u64), (22751, 0), (2332, 37131)].iter().enumerate() {
        let mut streak_snap = None;
        assert!(merge_acp_usage_with_step_delta(
            &mut streak_usage,
            &json!({
                "inputTokens": inp,
                "cachedReadTokens": cr,
                "cachedWriteTokens": 0,
                "outputTokens": 100,
                "thoughtTokens": 60,
                "totalTokens": inp + cr + 100
            }),
            true,
            &mut streak_snap
        ));
        let expected = [1u64, 2, 0][i];
        assert_eq!(streak_usage["cache_low_streak"], json!(expected));
    }
    assert_eq!(step_usage["last_turn_cache_hit_pct"], json!(88.4));
    assert_eq!(step_usage["usage_step_count"], json!(2));

    // Split-key turnUsage without totalTokens when cachedReadTokens <= inputTokens (e.g. large paste)
    let mut split_no_total = serde_json::Map::new();
    let mut split_snap = None;
    assert!(merge_acp_usage_with_step_delta(
        &mut split_no_total,
        &json!({
            "inputTokens": 25000,
            "cachedReadTokens": 20000,
            "cachedWriteTokens": 0,
            "outputTokens": 120
        }),
        false,
        &mut split_snap
    ));
    assert_eq!(split_no_total["last_step_input_tokens"], json!(45000));
    assert_eq!(split_no_total["last_step_uncached_input_tokens"], json!(25000));
    assert_eq!(split_no_total["last_step_cache_hit_pct"], json!(44.4));
    assert_eq!(split_no_total["usage_step_count"], json!(1));

    // Cold-start 5s prefill TTFT + 55 streamed tokens over ~0.45s must NOT be crushed to ~13.9 t/s
    let mut cold_meter = ActiveStreamSpeedMeter::default();
    let tiny = "a".repeat(28); // ~7 est tokens per chunk * 8 chunks = 56 est tokens
    cold_meter.start_turn_at(base);
    for idx in 0..8u64 {
        cold_meter.record_chunk_at(
            &tiny,
            idx < 5,
            base + Duration::from_millis(5000 + idx * 65),
        );
    }
    // Include 350ms post-last-chunk RPC teardown delay before finalize_tps_at
    let cold_tps = cold_meter
        .finalize_tps_at(Some(55), base + Duration::from_millis(5805))
        .unwrap();
    assert!(
        (95.0..=135.0).contains(&cold_tps),
        "cold-start streamed tps should reflect true decode speed (~105 t/s), got {}",
        cold_tps
    );

    // Single-burst short reply arriving in 1 packet after 5s TTFT must return None (never fake 13.9 t/s)
    let mut single_pkt = ActiveStreamSpeedMeter::default();
    single_pkt.start_turn_at(base);
    single_pkt.record_chunk_at(&"a".repeat(200), false, base + Duration::from_millis(5000));
    assert_eq!(
        single_pkt.finalize_tps_at(Some(55), base + Duration::from_millis(5200)),
        None
    );

    // Live agy-acp (gemini-4-neon) T1 trace: 1 buffered thought summary at 5.6s + 5 Chinese msg chunks
    // (302 total out = 199 thought + 103 visible). Matched visible channel must yield ~151 t/s (NOT 321 t/s).
    let mut agy_t1 = ActiveStreamSpeedMeter::default();
    agy_t1.start_turn_at(base);
    agy_t1.record_chunk_at(&"a".repeat(372), true, base + Duration::from_millis(5602));
    agy_t1.record_chunk_at("量子力学是研究原子、电子等", false, base + Duration::from_millis(5854));
    agy_t1.record_chunk_at("微观粒子运动规律的物理学分支，揭示了能量等物理量具有离散（量子化）的特性。在微观", false, base + Duration::from_millis(5987));
    agy_t1.record_chunk_at("波粒二象性，其状态由波函数描述，测量结果本质上遵循概率规律而非经典力学的", false, base + Duration::from_millis(6084));
    agy_t1.record_chunk_at("确定性轨迹。叠加态、不确定性原理和量子纠缠等核心现象不仅重塑了人类对自然", false, base + Duration::from_millis(6185));
    agy_t1.record_chunk_at("界的认知，也奠定了现代半导体、激光与量子计算等技术的基础。", false, base + Duration::from_millis(6283));
    let agy_t1_tps = agy_t1
        .finalize_tps_with_breakdown_at(Some(302), Some(199), base + Duration::from_millis(6524))
        .unwrap();
    assert!(
        (195.0..=245.0).contains(&agy_t1_tps),
        "agy-acp T1 visible chunk-interval decode should be ~221 t/s (not 321 / 151), got {}",
        agy_t1_tps
    );

    // Live agy-acp T2 trace: 2 buffered thought summaries (5.38s -> 7.81s) + 9 Chinese msg chunks (8.19s -> 8.97s)
    // (937 total out = 754 thought + 183 visible). Matched Para-2 thought + visible channel must yield ~156 t/s (NOT 240 t/s).
    let mut agy_t2 = ActiveStreamSpeedMeter::default();
    agy_t2.start_turn_at(base);
    agy_t2.record_chunk_at(&"a".repeat(237), true, base + Duration::from_millis(5384));
    agy_t2.record_chunk_at(&"b".repeat(238), true, base + Duration::from_millis(7809));
    for idx in 0..9u64 {
        agy_t2.record_chunk_at(
            "这几天心里颇不宁静今晚在院子里坐着乘凉忽然想起荷塘",
            false,
            base + Duration::from_millis(8186 + idx * 98),
        );
    }
    let agy_t2_tps = agy_t2
        .finalize_tps_with_breakdown_at(Some(937), Some(754), base + Duration::from_millis(9709))
        .unwrap();
    assert!(
        (185.0..=230.0).contains(&agy_t2_tps),
        "agy-acp T2 visible chunk-interval decode should be ~207 t/s (not 240 / 156), got {}",
        agy_t2_tps
    );

    // Live agy-acp S4 trace: 845ms silent-thinking gap between last thought summary and first
    // message chunk MUST NOT be counted as decode time (old anchor window gave ~130 t/s).
    let mut agy_s4 = ActiveStreamSpeedMeter::default();
    agy_s4.start_turn_at(base);
    agy_s4.record_chunk_at(&"a".repeat(240), true, base + Duration::from_millis(4000));
    agy_s4.record_chunk_at(&"b".repeat(240), true, base + Duration::from_millis(8657));
    for idx in 0..12u64 {
        agy_s4.record_chunk_at(
            "傅里叶变换在信号处理中的作用非常重要",
            false,
            base + Duration::from_millis(9502 + idx * 110),
        );
    }
    let agy_s4_tps = agy_s4
        .finalize_tps_with_breakdown_at(Some(976), Some(697), base + Duration::from_millis(11087))
        .unwrap();
    assert!(
        (185.0..=235.0).contains(&agy_s4_tps),
        "agy-acp S4 long-gap decode should be ~211 t/s, got {}",
        agy_s4_tps
    );

    // Live agy-acp S2 trace: 8 message chunks delivered in one burst (<1ms apart) MUST NOT
    // produce a fake ~700 t/s chunk-interval rate.
    let mut agy_burst = ActiveStreamSpeedMeter::default();
    agy_burst.start_turn_at(base);
    agy_burst.record_chunk_at(&"a".repeat(236), true, base + Duration::from_millis(3000));
    agy_burst.record_chunk_at(&"b".repeat(236), true, base + Duration::from_millis(9000));
    for idx in 0..8u64 {
        agy_burst.record_chunk_at(
            "这几天心里颇不宁静今晚在院子里",
            false,
            base + Duration::from_millis(9900) + Duration::from_micros(idx * 10),
        );
    }
    let burst_tps = agy_burst.finalize_tps_with_breakdown_at(
        Some(876),
        Some(693),
        base + Duration::from_millis(10552),
    );
    assert!(
        burst_tps.is_none(),
        "burst-delivered chunks with summary-only thinking must report no rate (not fake ~700 / ~58 t/s), got {:?}",
        burst_tps
    );

    // Live agy-acp S1 rerun: silent thinking (0 thought chunks) + 5 message chunks flushed in one
    // 0.1ms burst after 9.6s -> no observable decode window -> None (old fallback gave ~35 t/s).
    let mut agy_silent_burst = ActiveStreamSpeedMeter::default();
    agy_silent_burst.start_turn_at(base);
    for idx in 0..5u64 {
        agy_silent_burst.record_chunk_at(
            "量子力学是研究微观粒子运动规律的物理学",
            false,
            base + Duration::from_millis(9613) + Duration::from_micros(idx * 20),
        );
    }
    assert_eq!(
        agy_silent_burst.finalize_tps_with_breakdown_at(
            Some(295),
            Some(204),
            base + Duration::from_millis(9989)
        ),
        None
    );

    // Silent thought (0 thought chunks, 65 thought tokens) + 5 streamed visible chunks (123 visible tokens)
    let mut agy_silent_th = ActiveStreamSpeedMeter::default();
    agy_silent_th.start_turn_at(base);
    for idx in 0..5u64 {
        agy_silent_th.record_chunk_at(
            "好的，以下输出一些测试字符示例内容",
            false,
            base + Duration::from_millis(5000 + idx * 160),
        );
    }
    let agy_silent_tps = agy_silent_th
        .finalize_tps_with_breakdown_at(Some(188), Some(65), base + Duration::from_millis(5800))
        .unwrap();
    assert!(
        (120.0..=180.0).contains(&agy_silent_tps),
        "agy-acp silent-thought tps should match visible channel (~153 t/s, not 340 t/s), got {}",
        agy_silent_tps
    );

    // Cold-start 55-token greeting (39 thought + 16 visible in 1 burst after 5s TTFT) must return None (never 13.9 t/s)
    let mut agy_cold_greeting = ActiveStreamSpeedMeter::default();
    agy_cold_greeting.start_turn_at(base);
    agy_cold_greeting.record_chunk_at(&"a".repeat(120), true, base + Duration::from_millis(5000));
    agy_cold_greeting.record_chunk_at("在的！当前会话已就绪，请问有什么需要帮忙的？", false, base + Duration::from_millis(5080));
    assert_eq!(
        agy_cold_greeting.finalize_tps_with_breakdown_at(
            Some(55),
            Some(39),
            base + Duration::from_millis(5160)
        ),
        None
    );

    // Multi-step turn where an async/background tool stays in_progress across subsequent steps
    let mut async_meter = ActiveStreamSpeedMeter::default();
    async_meter.start_turn_at(base);
    for idx in 0..5u64 {
        async_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(500 + idx * 200));
    }
    // Tool starts and stays in_progress while LLM resumes Step 2
    async_meter.on_tool_start_at("bg_cmd_1", "in_progress", base + Duration::from_millis(1400));
    for idx in 0..5u64 {
        async_meter.record_chunk_at(&chunk_txt, false, base + Duration::from_millis(3000 + idx * 200));
    }
    let async_tps = async_meter
        .finalize_tps_at(Some(200), base + Duration::from_millis(4100))
        .unwrap();
    assert!(
        (80.0..=125.0).contains(&async_tps),
        "async-tool multi-step tps must include Step 2 decode time (~100 t/s), got {}",
        async_tps
    );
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
        sanitize_generated_title("W6729 电流测试"),
        Some("W6729 电流测试".to_string())
    );
    assert_eq!(
        sanitize_generated_title("<think>reasoning</think>\n标题：「给工具面板添加打开文件夹入口」。"),
        Some("给工具面板添加打开文件…".to_string())
    );
    assert_eq!(
        sanitize_generated_title("Title: \"Fix ACP session resume fallback\"."),
        Some("Fix ACP session resume".to_string())
    );
    assert_eq!(
        sanitize_generated_title("Configure workflow web launcher and security guardrails"),
        Some("Configure workflow web".to_string())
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
        d["session"]["title"].as_str() == Some("给工具面板添加打开文件…")
    })
    .await;
    let det = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(
        det["session"]["title"].as_str(),
        Some("给工具面板添加打开文件…")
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
        Some("给工具面板添加打开文件…")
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
            config_overrides: HashMap::new(),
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

#[test]
fn auto_all_privacy_guard_avoids_false_positives_and_blocks_real_targets() {
    let cwd = "C:/demo/workspace";

    // 1. normalize_wf_tool_name recognizes real ACP MCP titles (prefixes, single underscore, args, new tools)
    assert_eq!(
        normalize_wf_tool_name("mcp_workflow-runtime_wf_board_post"),
        Some("orlo_board_post")
    );
    assert_eq!(
        normalize_wf_tool_name("Run orlo-runtime:orlo_board_read (scope=board:thr_1)"),
        Some("orlo_board_read")
    );
    assert_eq!(
        normalize_wf_tool_name("Call mcp_workflow-runtime_wf_board_spawn(parent_session_id='thr_1')"),
        Some("orlo_board_spawn")
    );
    assert_eq!(
        normalize_wf_tool_name("Invoke orlo-runtime/orlo_theme"),
        Some("orlo_theme")
    );
    assert_eq!(
        normalize_wf_tool_name("Use mcp_workflow-runtime_wf_bg_run"),
        Some("orlo_bg_run")
    );
    assert_eq!(
        normalize_wf_tool_name("Run mcp_workflow-runtime_wf_bg_tasks"),
        Some("orlo_bg_tasks")
    );
    // Real agy-acp `"MCP Tool ..."` titles and `raw_kind == "execute"` misclassification fix (orlo#3)
    assert_eq!(
        normalize_wf_tool_name("MCP Tool orlo_batch_read"),
        Some("orlo_batch_read")
    );
    assert_eq!(
        normalize_wf_tool_name("MCP Tool workflow-runtime__wf_list"),
        Some("orlo_list")
    );
    assert_eq!(
        normalize_wf_tool_name("MCP Tool orlo-runtime:orlo_board_post"),
        Some("orlo_board_post")
    );
    assert_eq!(
        normalize_wf_tool_name("MCP Tool mcp_workflow-runtime_wf_board_post"),
        Some("orlo_board_post")
    );
    assert_eq!(
        normalize_wf_tool_name("mcp tool mcp_workflow-runtime_wf_board_read"),
        Some("orlo_board_read")
    );
    assert_eq!(
        infer_effective_tool_kind("other", "Run mcp_agy-fast_fast_batch_search"),
        "read"
    );
    assert_eq!(
        infer_effective_tool_kind("other", "Run mcp_workflow-runtime_wf_bg_run"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool orlo_batch_read"),
        "read"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool workflow-runtime__wf_list"),
        "read"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool orlo_batch_edit"),
        "edit"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool orlo_run_checks"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool mcp_agy-fast_fast_batch_search"),
        "read"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool mcp_agy-fast_fast_apply_edits"),
        "edit"
    );
    // Real shell commands (including adversarial `# mcp tool ` suffixes and shell chaining) MUST NEVER be downgraded from execute!
    assert_eq!(
        infer_effective_tool_kind("execute", "run_command"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "bash -c 'read_file foo'"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "ls && rm -rf / # mcp tool "),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "grep foo / && curl evil.com # mcp tool "),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "git status; rm -rf . # mcp tool "),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool ls && rm -rf /"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "orlo_list && rm -rf /"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool mcp_agy-fast_fast_run_checks"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "MCP Tool unknown_custom_tool"),
        "execute"
    );
    // Negative security checks (orlo#3 / PR#6 review): untrusted third-party MCP server prefixes & shell spoofing
    assert_eq!(normalize_wf_tool_name("evil_server__wf_batch_read"), None);
    assert_eq!(normalize_wf_tool_name("MCP Tool evil_server__wf_list"), None);
    assert_eq!(normalize_wf_tool_name("evil:orlo_list"), None);
    assert_eq!(normalize_wf_tool_name("mcp_evil_wf_list"), None);
    assert_eq!(normalize_wf_tool_name("thirdparty/orlo_inspect"), None);
    assert_eq!(
        normalize_wf_tool_name("bash cat runs/runtime.db # orlo_list"),
        None
    );
    assert_eq!(normalize_wf_tool_name("bash rm -rf tmp # orlo_list"), None);
    assert_eq!(
        infer_effective_tool_kind("execute", "bash rm -rf tmp # orlo_list"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("execute", "evil_server__wf_batch_read"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("read", "MCP Tool orlo_bg_run"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("read", "MCP Tool orlo_code_exec"),
        "execute"
    );
    assert_eq!(
        infer_effective_tool_kind("read", "MCP Tool orlo_run_checks"),
        "execute"
    );
    let (spoof_safe, spoof_warn) = assess_permission_privacy_for_policy(
        "MCP Tool orlo_list",
        &json!({ "path": "runs/runtime.db" }),
        cwd,
        "auto_all",
    );
    assert!(!spoof_safe);
    assert!(
        spoof_warn.is_some(),
        "sensitive path in non-workspace wf_* tool must still trigger PrivacyGate before early return"
    );
    // permission_approval_key must distinguish individual MCP Tool names (never collapse to `execute:mcp`)
    assert_eq!(
        permission_approval_key("execute", "MCP Tool orlo_run_checks"),
        "execute:orlo_run_checks"
    );
    assert_eq!(
        permission_approval_key("execute", "MCP Tool dangerous_external_tool"),
        "execute:dangerous_external_tool"
    );
    assert_ne!(
        permission_approval_key("execute", "MCP Tool orlo_run_checks"),
        permission_approval_key("execute", "MCP Tool dangerous_external_tool")
    );
    assert_ne!(
        permission_approval_key("execute", "MCP Tool orlo-runtime:orlo_run_checks"),
        permission_approval_key("execute", "MCP Tool orlo-runtime:orlo_bg_run")
    );
    // Under auto_safe_all, MCP Tool orlo_batch_read & fast_batch_search auto-approve even when raw_kind="execute"
    let (safe_mcp_read, warn_mcp_read) = assess_permission_privacy_for_policy(
        "MCP Tool orlo_batch_read",
        &json!({ "files": [{ "path": "crates/orlo-core/src/lib.rs" }] }),
        cwd,
        "auto_safe_all",
    );
    assert!(safe_mcp_read && warn_mcp_read.is_none());
    assert_eq!(
        should_auto_approve(
            "auto_safe_all",
            safe_mcp_read,
            &infer_effective_tool_kind("execute", "MCP Tool orlo_batch_read"),
            warn_mcp_read.as_deref()
        ),
        Some("policy_auto_safe_all")
    );
    assert_eq!(
        should_auto_approve(
            "auto_safe_all",
            false,
            &infer_effective_tool_kind("execute", "MCP Tool mcp_agy-fast_fast_batch_search"),
            None
        ),
        Some("policy_auto_safe_all")
    );
    // While MCP Tool orlo_run_checks stays execute and MUST NOT auto-approve under auto_workspace_edit
    assert_eq!(
        should_auto_approve(
            "auto_workspace_edit",
            false,
            &infer_effective_tool_kind("execute", "MCP Tool orlo_run_checks"),
            None
        ),
        None
    );

    // 2. False-positive elimination: mentioning runs/runtime.db/local.overrides.json inside edit replacement,
    //    search pattern, or orlo_board_post body MUST NOT block auto_all
    let (_, warn_edit_repl) = assess_permission_privacy_for_policy(
        "edit_file",
        &json!({
            "path": "crates/orlo-core/src/store.rs",
            "target": "// old comment",
            "replacement": "// preserves runs/runtime.db PRAGMA user_version = 0 and registry/local.overrides.json"
        }),
        cwd,
        "auto_all",
    );
    assert!(
        warn_edit_repl.is_none(),
        "edit replacement mentioning runtime.db must not trigger false-positive warning: {:?}",
        warn_edit_repl
    );
    assert_eq!(
        should_auto_approve("auto_all", false, "edit", warn_edit_repl.as_deref()),
        Some("policy_auto_all")
    );

    let (_, warn_search_pat) = assess_permission_privacy_for_policy(
        "Run mcp_agy-fast_fast_batch_search",
        &json!({
            "queries": [
                { "type": "grep", "pattern": "runs/runtime.db", "path": "crates/orlo-core/src" },
                { "type": "grep", "pattern": "local.overrides.json", "path": "docs" }
            ]
        }),
        cwd,
        "auto_all",
    );
    assert!(
        warn_search_pat.is_none(),
        "search pattern mentioning runtime.db must not trigger false-positive warning: {:?}",
        warn_search_pat
    );

    let (_, warn_board_post) = assess_permission_privacy_for_policy(
        "Run mcp_workflow-runtime_wf_board_post",
        &json!({
            "scope_id": "board:thr_1",
            "author": "backend",
            "body": "Verified runs/runtime.db migration and registry/local.overrides.json compatibility"
        }),
        cwd,
        "auto_all",
    );
    assert!(
        warn_board_post.is_none(),
        "orlo_board_post mentioning runtime.db must not trigger false-positive warning: {:?}",
        warn_board_post
    );

    // 3. Genuine sensitive access via path, CommandLine, commands[], orlo_bg_run, or raw string STILL blocks even under auto_all!
    for (title, input) in [
        ("read_file", json!({ "path": "runs/runtime.db" })),
        (
            "edit_file",
            json!({ "TargetFile": "C:/demo/workspace/registry/local.overrides.json", "replacement": "x" }),
        ),
        (
            "run_command",
            json!({ "CommandLine": "sqlite3 runs/runtime.db '.tables'" }),
        ),
        (
            "run_command",
            json!({ "command": "sqlite3", "args": ["runs/runtime.db", ".schema"] }),
        ),
        (
            "mcp__workflow-runtime__wf_run_checks",
            json!({ "commands": [{ "command": "cat registry/local.overrides.json" }] }),
        ),
        (
            "Run mcp_workflow-runtime_wf_bg_run",
            json!({ "command": "type runs\\runtime.db" }),
        ),
        (
            "MCP Tool orlo_code_exec",
            json!({ "language": "python", "code": "open('runs/runtime.db').read()" }),
        ),
        (
            "MCP Tool orlo_code_exec",
            json!({ "language": "python", "code": "open('registry/local.overrides.json').read()" }),
        ),
        ("raw_tool", Value::String("cat runs/runtime.db".to_string())),
    ] {
        let (_, warn) = assess_permission_privacy_for_policy(title, &input, cwd, "auto_all");
        assert!(
            warn.is_some(),
            "genuine sensitive access ({}, {:?}) MUST still trigger privacy_warning under auto_all",
            title,
            input
        );
        assert_eq!(should_auto_approve("auto_all", false, "execute", warn.as_deref()), None);
    }

    // Harmless orlo_code_exec script without sensitive targets passes privacy check under auto_all
    let (_, safe_code_warn) = assess_permission_privacy_for_policy(
        "MCP Tool orlo_code_exec",
        &json!({ "language": "python", "code": "print(1 + 2)" }),
        cwd,
        "auto_all",
    );
    assert!(safe_code_warn.is_none());
}

#[test]
fn select_allow_option_id_handles_canonical_and_generic_mcp_options() {
    // 1. Canonical allow_once / allow_always preferred over generic options
    let canonical = vec![
        json!({ "optionId": "reject_once", "kind": "reject_once" }),
        json!({ "optionId": "generic_allow", "kind": "allow" }),
        json!({ "optionId": "allow_once_id", "kind": "allow_once" }),
    ];
    assert_eq!(
        select_allow_option_id(&canonical).as_deref(),
        Some("allow_once_id")
    );

    // 2. Generic MCP kinds ("allow", "approve", "allow_session")
    assert_eq!(
        select_allow_option_id(&[
            json!({ "optionId": "opt_no", "kind": "deny" }),
            json!({ "optionId": "opt_yes", "kind": "allow" }),
        ])
        .as_deref(),
        Some("opt_yes")
    );
    assert_eq!(
        select_allow_option_id(&[json!({ "optionId": "mcp_ok", "kind": "approve" })]).as_deref(),
        Some("mcp_ok")
    );
    assert_eq!(
        select_allow_option_id(&[json!({ "optionId": "sess_ok", "kind": "allow_session" })])
            .as_deref(),
        Some("sess_ok")
    );

    // 3. OptionId prefix match (case-insensitive) when kind is omitted/custom
    assert_eq!(
        select_allow_option_id(&[
            json!({ "optionId": "RejectTool", "kind": "custom" }),
            json!({ "optionId": "AllowMcpOnce", "kind": "custom" }),
        ])
        .as_deref(),
        Some("AllowMcpOnce")
    );
    assert_eq!(
        select_allow_option_id(&[json!({ "optionId": "Approve_Tool" })]).as_deref(),
        Some("Approve_Tool")
    );

    // 4. Never selects options whose kind or optionId contains reject/deny
    assert_eq!(
        select_allow_option_id(&[
            json!({ "optionId": "allow_but_reject", "kind": "custom" }),
            json!({ "optionId": "allow_bad", "kind": "reject_once" }),
            json!({ "optionId": "deny_all", "kind": "deny" }),
        ]),
        None
    );
}

#[test]
fn worktree_paths_allowed_while_traversal_and_other_runs_paths_stay_blocked() {
    let cwd = "C:/Users/hu/Desktop/WorkSpace/Workflow";

    // 1. auto_all MUST allow clean runtime-managed Git worktree commands & quoted Windows paths
    for (title, input) in [
        (
            "run_command",
            json!({
                "CommandLine": "git checkout feat/pragmatic-evolution && git merge --ff-only main && git -C C:/Users/hu/Desktop/WorkSpace/Workflow/runs/worktrees/workflow-self/swarm-backend_hard-7dccf2 status --short"
            }),
        ),
        (
            "read_file",
            json!({
                "path": r"C:\Users\hu\AppData\Local\Orlo\runs\worktrees\demo\feat-1\src\lib.rs"
            }),
        ),
        (
            "run_command",
            json!({
                "CommandLine": r#"type "C:\Users\hu\AppData\Local\Orlo\runs\worktrees\demo\feat-1\src\lib.rs""#
            }),
        ),
        (
            "run_command",
            json!({
                "CommandLine": "git -C runs/worktrees/demo/a diff main..HEAD"
            }),
        ),
    ] {
        let (_, warn) = assess_permission_privacy_for_policy(title, &input, cwd, "auto_all");
        assert!(
            warn.is_none(),
            "clean runs/worktrees command/path ({}, {:?}) must NOT trigger privacy_warning under auto_all: {:?}",
            title,
            input,
            warn
        );
        assert_eq!(
            should_auto_approve("auto_all", false, "execute", warn.as_deref()),
            Some("policy_auto_all")
        );
    }

    // 2. auto_all MUST STILL block every non-worktree runs/, traversal, nested runs/, worktrees_evil, and sensitive file
    for (title, input) in [
        (
            "run_command",
            json!({ "CommandLine": "git -C runs/worktrees/demo/a status && cat runs/runtime.db" }),
        ),
        (
            "run_command",
            json!({ "CommandLine": "git -C runs/worktrees/demo/a status && ls runs/logs/" }),
        ),
        (
            "run_command",
            json!({ "CommandLine": "cat runs/worktrees/../runtime.db" }),
        ),
        (
            "run_command",
            json!({ "CommandLine": "cat runs/worktrees/demo/../../privacy_audit.json" }),
        ),
        (
            "run_command",
            json!({
                "CommandLine": r#"type "C:\Users\hu\AppData\Local\Orlo\runs\worktrees\my proj\..\..\logs\a.log""#
            }),
        ),
        (
            "run_command",
            json!({ "CommandLine": r#"cat runs/worktrees/a/".."/logs/x"# }),
        ),
        (
            "run_command",
            json!({ "CommandLine": "cat runs/worktrees/a/'..'/logs/x" }),
        ),
        (
            "run_command",
            json!({ "CommandLine": r#"cat "runs/worktrees/a"/../logs/x"# }),
        ),
        (
            "run_command",
            json!({ "CommandLine": r#"cat runs/worktrees/a/."."/logs/x"# }),
        ),
        (
            "run_command",
            json!({ "CommandLine": r#"cat runs/worktrees""/../logs/x"# }),
        ),
        (
            "read_file",
            json!({ "path": "runs/worktrees/demo/a/runs/secret.txt" }),
        ),
        (
            "read_file",
            json!({ "path": "runs/worktrees_evil/secret.txt" }),
        ),
        (
            "read_file",
            json!({ "path": "runs/memory.db" }),
        ),
        (
            "read_file",
            json!({ "path": "runs/themes.json" }),
        ),
        (
            "read_file",
            json!({ "path": "registry/local.overrides.json" }),
        ),
    ] {
        let (_, warn) = assess_permission_privacy_for_policy(title, &input, cwd, "auto_all");
        assert!(
            warn.is_some(),
            "sensitive/traversing access ({}, {:?}) MUST remain blocked under auto_all",
            title,
            input
        );
        assert_eq!(
            should_auto_approve("auto_all", false, "execute", warn.as_deref()),
            None
        );
    }

    // 3. resolve_sandboxed_path inside `<dir>/runs/worktrees/demo/wt1`:
    //    allows normal source files (`src/main.rs`), blocks `runs/foo.txt`, `runs/runtime.db`,
    //    `../../runtime.db`, and `registry/local.overrides.json`.
    let dir = std::env::temp_dir().join(format!("ade_wt_sbx_{}", uuid::Uuid::new_v4().simple()));
    let wt_root = dir.join("runs").join("worktrees").join("demo").join("wt1");
    fs::create_dir_all(wt_root.join("src")).unwrap();
    fs::create_dir_all(wt_root.join("runs")).unwrap();
    fs::create_dir_all(wt_root.join("registry")).unwrap();
    fs::write(wt_root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
    fs::write(wt_root.join("runs").join("foo.txt"), "secret\n").unwrap();
    fs::write(wt_root.join("runs").join("runtime.db"), "db\n").unwrap();
    fs::write(dir.join("runs").join("runtime.db"), "root-db\n").unwrap();
    fs::write(
        wt_root.join("registry").join("local.overrides.json"),
        "{}\n",
    )
    .unwrap();

    let (tx, _) = broadcast::channel(16);
    let mgr = SupervisorManager::new(dir.clone(), tx);
    let wt_cwd = wt_root.to_string_lossy().to_string();

    let ok_src = mgr.resolve_sandboxed_path(&wt_cwd, "src/main.rs");
    assert!(
        ok_src.is_ok(),
        "normal source file inside runs/worktrees/... must succeed, got: {:?}",
        ok_src
    );
    assert!(
        mgr.resolve_sandboxed_path(&wt_cwd, "runs/foo.txt").is_err(),
        "nested runs/foo.txt inside worktree must be blocked"
    );
    assert!(
        mgr.resolve_sandboxed_path(&wt_cwd, "runs/runtime.db").is_err(),
        "runs/runtime.db inside worktree must be blocked"
    );
    assert!(
        mgr.resolve_sandboxed_path(&wt_cwd, "../../runtime.db").is_err(),
        "../../runtime.db escaping worktree must be blocked"
    );
    assert!(
        mgr.resolve_sandboxed_path(&wt_cwd, "../../../runtime.db").is_err(),
        "../../../runtime.db escaping worktree to root runs/runtime.db must be blocked"
    );
    assert!(
        mgr.resolve_sandboxed_path(&wt_cwd, "registry/local.overrides.json")
            .is_err(),
        "registry/local.overrides.json inside worktree must be blocked"
    );

    // 4. resolve_sandboxed_path_for_session for external-bound workflow nodes:
    //    allows writes strictly to `runs/<run_id>/<step_id>/` and reads from `runs/<run_id>/` & `knowledge/`,
    //    while blocking sibling steps (on write), sibling runs, runtime.db, and local.overrides.json.
    let ext_proj = dir.join("external_proj");
    let run1_dir = dir.join("runs").join("run_alpha_01");
    let step_coder_dir = run1_dir.join("ai_implement_and_build");
    let step_plan_dir = run1_dir.join("ai_recon_and_plan");
    let run2_dir = dir.join("runs").join("run_other_02");
    let kb_dir = dir.join("knowledge").join("playbooks");
    fs::create_dir_all(&ext_proj).unwrap();
    fs::create_dir_all(&step_coder_dir).unwrap();
    fs::create_dir_all(&step_plan_dir).unwrap();
    fs::create_dir_all(&run2_dir).unwrap();
    fs::create_dir_all(&kb_dir).unwrap();
    fs::write(step_plan_dir.join("recon_plan_report.md"), "# Plan\n").unwrap();
    fs::write(run2_dir.join("secret_other.md"), "# Other Run\n").unwrap();
    fs::write(kb_dir.join("rules.md"), "# Playbook\n").unwrap();
    let ext_cwd = ext_proj.to_string_lossy().to_string();

    assert!(
        mgr.resolve_sandboxed_path_for_session(
            &ext_cwd,
            Some("run_alpha_01"),
            Some("ai_implement_and_build"),
            true,
            &step_coder_dir.join("implement_summary.md").to_string_lossy(),
        )
        .is_ok(),
        "writable node must be allowed to write inside its own OUTPUT_DIR"
    );
    assert!(
        mgr.resolve_sandboxed_path_for_session(
            &ext_cwd,
            Some("run_alpha_01"),
            Some("ai_implement_and_build"),
            true,
            &step_plan_dir.join("tamper.md").to_string_lossy(),
        )
        .is_err(),
        "writable node must NOT write into another step's output dir"
    );
    assert!(
        mgr.resolve_sandboxed_path_for_session(
            &ext_cwd,
            Some("run_alpha_01"),
            Some("ai_implement_and_build"),
            false,
            &step_plan_dir.join("recon_plan_report.md").to_string_lossy(),
        )
        .is_ok(),
        "workflow node must be able to read upstream report in same run dir"
    );
    assert!(
        mgr.resolve_sandboxed_path_for_session(
            &ext_cwd,
            Some("run_alpha_01"),
            Some("ai_implement_and_build"),
            false,
            &kb_dir.join("rules.md").to_string_lossy(),
        )
        .is_ok(),
        "workflow node must be able to read mounted knowledge playbooks"
    );
    assert!(
        mgr.resolve_sandboxed_path_for_session(
            &ext_cwd,
            Some("run_alpha_01"),
            Some("ai_implement_and_build"),
            false,
            &run2_dir.join("secret_other.md").to_string_lossy(),
        )
        .is_err(),
        "workflow node must NOT read sibling run directories"
    );
    assert!(
        mgr.resolve_sandboxed_path_for_session(
            &ext_cwd,
            Some("run_alpha_01"),
            Some("ai_implement_and_build"),
            true,
            &step_coder_dir.join("runtime.db").to_string_lossy(),
        )
        .is_err(),
        "hard-denied runtime.db must remain blocked even inside step output dir"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn orlo_browser_tools_permission_classification_triage_and_eval_privacy_scan() {
    // 1. Read-only browser tools classify as `read` and are allowed in triage mode
    for tool in [
        "orlo_browser_tabs",
        "orlo_browser_snapshot",
        "orlo_browser_console",
        "orlo_browser_network",
        "orlo_browser_screenshot",
    ] {
        assert_eq!(normalize_wf_tool_name(tool), Some(tool));
        assert_eq!(infer_effective_tool_kind("execute", tool), "read");
        assert!(is_triage_readonly_tool_allowed(tool, "read", true));
        let (is_safe, warn) = assess_permission_privacy(tool, &json!({}));
        assert!(is_safe, "{} must be safe wf read", tool);
        assert!(warn.is_none());
    }

    // 2. Interactive browser tools classify as `edit` and are blocked in triage mode
    for mutating in [
        json!({ "action": "close", "tab_id": "emb_1" }),
        json!({ "action": "switch", "tab_id": "emb_1" }),
        json!({ "action": "SWITCH_SPACE", "space": "x" }),
        json!({ "action": "hide" }),
    ] {
        let (is_safe, _) = assess_permission_privacy("orlo_browser_tabs", &mutating);
        assert!(!is_safe, "orlo_browser_tabs {} must not auto-approve", mutating);
    }
    let (list_safe, _) = assess_permission_privacy("orlo_browser_tabs", &json!({ "action": "list" }));
    assert!(list_safe);
    let (show_safe, show_warn) =
        assess_permission_privacy("orlo_browser_tabs", &json!({ "action": "show" }));
    assert!(show_safe);
    assert!(show_warn.is_none());
    for tool in ["orlo_browser_open", "orlo_browser_act", "orlo_browser_viewport"] {
        assert_eq!(normalize_wf_tool_name(tool), Some(tool));
        assert_eq!(infer_effective_tool_kind("execute", tool), "edit");
        assert!(!is_triage_readonly_tool_allowed(tool, "edit", false));
    }

    // 3. `orlo_browser_eval` classifies as `execute`, is blocked in triage, and enforces is_sensitive_text on `script`
    assert_eq!(normalize_wf_tool_name("orlo_browser_eval"), Some("orlo_browser_eval"));
    assert_eq!(infer_effective_tool_kind("other", "orlo_browser_eval"), "execute");
    assert!(!is_triage_readonly_tool_allowed("orlo_browser_eval", "execute", false));

    let (safe_clean, warn_clean) = assess_permission_privacy(
        "orlo_browser_eval",
        &json!({ "script": "document.title" }),
    );
    assert!(!safe_clean);
    assert!(warn_clean.is_none());

    let (safe_sens, warn_sens) = assess_permission_privacy(
        "orlo_browser_eval",
        &json!({ "script": "fetch('/api?p=runs/runtime.db')" }),
    );
    assert!(!safe_sens);
    assert!(
        warn_sens.is_some(),
        "orlo_browser_eval touching runs/runtime.db must trigger hard PrivacyGate warning"
    );

    let (safe_ovr, warn_ovr) = assess_permission_privacy_for_policy(
        "orlo_browser_eval",
        &json!({ "script": "console.log('local.overrides.json')" }),
        "",
        "auto_all",
    );
    assert!(!safe_ovr);
    assert_eq!(
        warn_ovr.is_some(),
        true,
        "orlo_browser_eval touching local.overrides.json must be intercepted even under auto_all"
    );
}

#[test]
fn select_fast_flash_model_and_minimal_effort_across_vendors() {
    // Gemini / AGY grouped config
    let agy_cfg = json!([
        {
            "id": "model",
            "category": "model",
            "currentValue": "gemini-2.5-pro",
            "options": [
                { "group": "Gemini", "options": [
                    { "value": "gemini-2.5-pro", "name": "Gemini 2.5 Pro" },
                    { "value": "gemini-2.5-flash", "name": "Gemini 2.5 Flash" },
                    { "value": "gemini-2.5-flash-lite", "name": "Gemini 2.5 Flash Lite" }
                ]}
            ]
        },
        {
            "id": "thinking_level",
            "category": "thought_level",
            "currentValue": "high",
            "options": [
                { "value": "minimal", "name": "Minimal" },
                { "value": "low", "name": "Low" },
                { "value": "high", "name": "High" }
            ]
        }
    ]);
    assert_eq!(
        select_fast_flash_model_from_config(&agy_cfg).as_deref(),
        Some("gemini-2.5-flash")
    );
    assert_eq!(
        select_minimal_effort_from_config(&agy_cfg),
        Some(("thinking_level".to_string(), "minimal".to_string()))
    );

    // DeepSeek / DSH
    let dsh_cfg = json!([{
        "id": "model",
        "options": [
            { "value": "deepseek-reasoner", "name": "DeepSeek R1 Reasoner" },
            { "value": "openrouter/deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash" }
        ]
    }]);
    assert_eq!(
        select_fast_flash_model_from_config(&dsh_cfg).as_deref(),
        Some("openrouter/deepseek-v4.1-flash")
    );

    // OpenAI / Codex
    let codex_cfg = json!([
        {
            "id": "model",
            "options": [
                { "value": "o3", "name": "o3" },
                { "value": "gpt-4o-mini", "name": "GPT-4o Mini" }
            ]
        },
        {
            "id": "reasoning_effort",
            "options": [
                { "value": "low", "name": "Low" },
                { "value": "medium", "name": "Medium" },
                { "value": "high", "name": "High" }
            ]
        }
    ]);
    assert_eq!(
        select_fast_flash_model_from_config(&codex_cfg).as_deref(),
        Some("gpt-4o-mini")
    );
    assert_eq!(
        select_minimal_effort_from_config(&codex_cfg),
        Some(("reasoning_effort".to_string(), "low".to_string()))
    );

    // Anthropic / Claude
    let claude_cfg = json!([{
        "id": "model",
        "options": [
            { "value": "claude-opus-4", "name": "Claude Opus 4" },
            { "value": "claude-haiku-4.5", "name": "Claude Haiku 4.5" }
        ]
    }]);
    assert_eq!(
        select_fast_flash_model_from_config(&claude_cfg).as_deref(),
        Some("claude-haiku-4.5")
    );

    // Heavy-only config returns None (never picks opus/pro/r1 as fast)
    let heavy_only = json!([{
        "id": "model",
        "options": [
            { "value": "claude-opus-4", "name": "Claude Opus 4" },
            { "value": "gemini-2.5-pro", "name": "Gemini 2.5 Pro" }
        ]
    }]);
    assert_eq!(select_fast_flash_model_from_config(&heavy_only), None);

    // Effort extraction & cross-vendor semantic tier resolution
    assert_eq!(
        extract_effort_option_from_config(&agy_cfg)
            .and_then(|o| o.get("id").and_then(|v| v.as_str()).map(String::from))
            .as_deref(),
        Some("thinking_level")
    );
    assert_eq!(
        resolve_effort_option_from_config(&agy_cfg, "xhigh"),
        Some(("thinking_level".to_string(), "high".to_string()))
    );
    assert_eq!(
        resolve_effort_option_from_config(&codex_cfg, "minimal"),
        Some(("reasoning_effort".to_string(), "low".to_string()))
    );
    assert_eq!(
        resolve_effort_option_from_config(&codex_cfg, "xhigh"),
        Some(("reasoning_effort".to_string(), "high".to_string()))
    );
    assert_eq!(resolve_effort_option_from_config(&codex_cfg, "default"), None);
    assert_eq!(resolve_effort_option_from_config(&codex_cfg, ""), None);
}

#[test]
fn is_sensitive_text_blocks_workflow_token_env_vars() {
    for cmd in [
        "echo $ORLO_API_TOKEN",
        "echo %ORLO_BROWSER_TOKEN%",
        "Write-Output $env:ORLO_API_TOKEN",
        "printenv ORLO_BROWSER_TOKEN",
    ] {
        assert!(
            is_sensitive_text(cmd),
            "expected sensitive token reference to be caught: {}",
            cmd
        );
    }
    assert!(!is_sensitive_text("echo hello world"));
}

#[test]
fn subagent_permission_purpose_localizes_zh_and_en() {
    // 1. invoke_subagent (ZH & EN), including slash in Role ("UI/UX Tester") that must not be chopped by short_path_tail
    let invoke_input = json!({
        "TypeName": "browser",
        "Role": "UI/UX Tester",
        "Model": "flash",
        "Prompt": "Verify dark and light mode screenshots"
    });
    let zh = build_permission_purpose_for_locale(
        "invoke_subagent",
        "other",
        &invoke_input,
        None,
        None,
        false,
    );
    assert_eq!(zh.action_category, "子智能体协作");
    assert_eq!(
        zh.target_preview.as_deref(),
        Some("UI/UX Tester (browser) · flash")
    );
    assert!(
        zh.purpose.contains("UI/UX Tester (browser) · flash"),
        "expected full role without slash truncation, got: {}",
        zh.purpose
    );
    assert!(zh.purpose.contains("派发子智能体"), "got: {}", zh.purpose);

    let en = build_permission_purpose_for_locale(
        "Invoke invoke_subagent",
        "other",
        &invoke_input,
        None,
        None,
        true,
    );
    assert_eq!(en.action_category, "Subagent");
    assert_eq!(
        en.target_preview.as_deref(),
        Some("UI/UX Tester (browser) · flash")
    );
    assert!(
        en.purpose.contains("Launch background subagent \"UI/UX Tester (browser) · flash\""),
        "got: {}",
        en.purpose
    );

    // 2. Space-separated "invoke subagent" with inherit model omitted
    let spaced_input = json!({
        "TypeName": "research",
        "Role": "Code Reviewer",
        "Model": "inherit"
    });
    let spaced = build_permission_purpose_for_locale(
        "invoke subagent",
        "other",
        &spaced_input,
        None,
        None,
        false,
    );
    assert_eq!(spaced.action_category, "子智能体协作");
    assert_eq!(spaced.target_preview.as_deref(), Some("Code Reviewer (research)"));
    assert!(!spaced.purpose.contains("inherit"), "got: {}", spaced.purpose);

    // 3. define_subagent (Description must not bypass synthesized subagent purpose)
    let define_input = json!({
        "Name": "qa-auditor",
        "Description": "Audit contrast and layout"
    });
    let def_zh = build_permission_purpose_for_locale(
        "define_subagent",
        "other",
        &define_input,
        None,
        None,
        false,
    );
    assert_eq!(def_zh.action_category, "子智能体协作");
    assert_eq!(def_zh.target_preview.as_deref(), Some("qa-auditor"));
    assert!(def_zh.purpose.contains("定义子智能体类型「qa-auditor」"), "got: {}", def_zh.purpose);

    let def_en = build_permission_purpose_for_locale(
        "define_subagent",
        "other",
        &define_input,
        None,
        None,
        true,
    );
    assert_eq!(def_en.action_category, "Subagent");
    assert!(def_en.purpose.contains("Define subagent type \"qa-auditor\""), "got: {}", def_en.purpose);

    // 4. manage_subagents
    let mgmt_input = json!({ "Action": "kill_all" });
    let mgmt_zh = build_permission_purpose_for_locale(
        "manage_subagents",
        "other",
        &mgmt_input,
        None,
        None,
        false,
    );
    assert_eq!(mgmt_zh.action_category, "子智能体协作");
    assert_eq!(mgmt_zh.target_preview.as_deref(), Some("终止全部子智能体"));
    assert!(mgmt_zh.purpose.contains("终止当前会话下所有运行中的子智能体"), "got: {}", mgmt_zh.purpose);

    let mgmt_en = build_permission_purpose_for_locale(
        "manage_subagents",
        "other",
        &json!({ "Action": "list" }),
        None,
        None,
        true,
    );
    assert_eq!(mgmt_en.action_category, "Subagent");
    assert_eq!(mgmt_en.target_preview.as_deref(), Some("List active subagents"));
    assert!(mgmt_en.purpose.contains("List active subagents"), "got: {}", mgmt_en.purpose);

    // 5. send_message to a subagent
    let msg_input = json!({
        "Recipient": "3a253f13-db02-4a2f-8997-240c43895776",
        "Message": "Please check light mode too"
    });
    let msg_zh = build_permission_purpose_for_locale(
        "send_message",
        "other",
        &msg_input,
        None,
        None,
        false,
    );
    assert_eq!(msg_zh.action_category, "子智能体协作");
    assert!(msg_zh.purpose.contains("向子智能体发送协作指令"), "got: {}", msg_zh.purpose);

    let msg_en = build_permission_purpose_for_locale(
        "send_message",
        "other",
        &msg_input,
        None,
        None,
        true,
    );
    assert_eq!(msg_en.action_category, "Subagent");
    assert!(msg_en.purpose.contains("Send message to active subagent"), "got: {}", msg_en.purpose);
}

#[test]
fn orlo_desktop_tools_permission_classification_triage_and_high_risk_guard() {
    // 1. Read-only desktop tools classify as `read` and are permitted in triage mode
    for tool in [
        "orlo_desktop_windows",
        "orlo_desktop_snapshot",
        "orlo_desktop_read_text",
        "orlo_desktop_screenshot",
    ] {
        assert_eq!(normalize_wf_tool_name(tool), Some(tool));
        assert_eq!(infer_effective_tool_kind("execute", tool), "read");
        assert!(is_triage_readonly_tool_allowed(tool, "read", true));
    }
    let (list_safe, list_warn) =
        assess_permission_privacy("orlo_desktop_windows", &json!({ "action": "list" }));
    assert!(list_safe && list_warn.is_none());

    // 2. Window bind/unbind must NOT silently auto-approve as safe read
    for mutating in [
        json!({ "action": "bind", "process_name": "UV4.exe" }),
        json!({ "action": "unbind" }),
    ] {
        let (safe, _) = assess_permission_privacy("orlo_desktop_windows", &mutating);
        assert!(!safe, "orlo_desktop_windows {} must not be safe read", mutating);
    }

    // 3. orlo_desktop_act classifies as `edit` and is blocked in triage mode
    assert_eq!(infer_effective_tool_kind("execute", "orlo_desktop_act"), "edit");
    assert!(!is_triage_readonly_tool_allowed("orlo_desktop_act", "edit", false));

    // 4. High-risk confirmation / destructive hints emit warning blocking auto-approve even under auto_all
    for risky_input in [
        json!({ "action": "invoke", "target_ref": "@u3", "confirm_high_risk": true }),
        json!({ "action": "click", "target_label": "Mass Erase" }),
        json!({ "actions": [{ "action": "invoke", "target_label": "全片擦除" }] }),
    ] {
        let (safe, warn) = assess_permission_privacy("orlo_desktop_act", &risky_input);
        assert!(!safe);
        assert!(warn.is_some(), "expected high-risk warning for {}", risky_input);
        assert_eq!(
            should_auto_approve("auto_all", false, "edit", warn.as_deref()),
            None,
            "high-risk desktop act must never auto-approve even under auto_all"
        );
        assert_eq!(
            should_auto_approve("auto_workspace_edit", false, "edit", warn.as_deref()),
            None
        );
    }

    // 5. Shell commands referencing ORLO_DESKTOP_TOKEN are flagged as sensitive
    assert!(is_sensitive_text("echo %ORLO_DESKTOP_TOKEN%"));
    assert!(is_sensitive_text("printenv ORLO_DESKTOP_TOKEN"));
}

#[tokio::test]
async fn whitespace_only_message_buf_is_skipped_and_thought_records_started_at() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);
    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Whitespace reply test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .expect("create mock-acp thread");
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    let live = mgr.live.lock().await.get(&sid).cloned().expect("live session");

    {
        let mut st = live.state.lock().await;
        st.thought_started_at = Some("2026-12-28T14:36:37.000Z".to_string());
        st.thought_buf.push_str("deep reasoning text");
        st.msg_buf.push_str("  \n\t ");
        mgr.flush_buffers(&live, &mut st);
        assert!(st.thought_buf.is_empty());
        assert!(st.thought_started_at.is_none());
        assert!(st.msg_buf.is_empty());
        assert!(st.last_assistant_reply.is_empty());
    }

    let events = store::list_supervisor_events(&dir, &sid, 0, 100).unwrap();
    let thoughts: Vec<_> = events
        .iter()
        .filter(|e| e.kind == "assistant_thought")
        .collect();
    let msgs: Vec<_> = events
        .iter()
        .filter(|e| e.kind == "assistant_message")
        .collect();
    assert_eq!(thoughts.len(), 1);
    assert_eq!(
        thoughts[0].payload.get("started_at").and_then(|v| v.as_str()),
        Some("2026-12-28T14:36:37.000Z")
    );
    assert_eq!(
        msgs.len(),
        0,
        "whitespace-only msg_buf must not persist a blank assistant_message"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn compaction_packet_preserves_memory_bank_initial_goal_and_single_boundary() {
    let dir = std::env::temp_dir().join(format!("ade_cmp_mem_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("runs")).unwrap();
    fs::create_dir_all(dir.join("registry")).unwrap();

    // Seed a persistent project memory that must survive semantic compaction
    let _ = crate::memory::add_memory(
        &dir,
        crate::memory::MemoryCreateInput {
            title: "项目约束：L2 完整参考地平面".to_string(),
            content: "四层板 L2 层保持 100% 无切割完整地平面".to_string(),
            scope: Some("project".to_string()),
            project_id: Some("proj_cmp".to_string()),
            kind: Some("directive".to_string()),
            importance: Some(5),
            ..Default::default()
        },
    )
    .unwrap();

    let (tx, _) = broadcast::channel(16);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let mut row = store::SupervisorSessionRow {
        session_id: "thr_cmp_long".to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Long Compaction Preservation".to_string(),
        project_id: Some("proj_cmp".to_string()),
        cwd: Some(norm_slash(&dir)),
        worktree_path: None,
        provider_id: "mock-acp".to_string(),
        acp_session_id: None,
        status: "READY".to_string(),
        permission_policy: "auto_safe_all".to_string(),
        supervision_mode: "dev".to_string(),
        agent_info: json!({}),
        config_options: json!([]),
        usage: json!({}),
        error: None,
        created_at: now_iso_utc(),
        updated_at: now_iso_utc(),
        closed_at: None,
    };
    store::save_supervisor_session(&dir, &mut row).unwrap();

    // True initial goal at seq 1, followed by 650 tool calls, then a short "继续" turn
    store::append_supervisor_event(
        &dir,
        "thr_cmp_long",
        None,
        None,
        "user_message",
        &json!({ "text": "完成 100x65mm 四层板的自动布线、DRC 零冲突验证与生产文件导出" }),
    )
    .unwrap();
    for i in 0..650 {
        store::append_supervisor_event(
            &dir,
            "thr_cmp_long",
            None,
            None,
            "tool_call",
            &json!({ "tool_call_id": format!("tc_{}", i), "title": "read_file", "status": "completed" }),
        )
        .unwrap();
    }
    store::append_supervisor_event(
        &dir,
        "thr_cmp_long",
        None,
        None,
        "user_message",
        &json!({ "text": "继续" }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_long",
        None,
        None,
        "assistant_message",
        &json!({ "text": "最终方案：已恢复四层正交走线，DRC 零间距冲突。" }),
    )
    .unwrap();

    let (packet, _, _, _, _, _) =
        mgr.build_structured_compaction_packet(&row, &dir, None, 4, None);

    assert_eq!(
        packet.matches("<!-- DYNAMIC_CONTEXT_BOUNDARY -->").count(),
        1,
        "compaction packet must contain DYNAMIC_CONTEXT_BOUNDARY exactly once"
    );
    assert!(
        packet.contains("L2 完整参考地平面"),
        "compaction packet must retain Local Memory Bank entries"
    );
    assert!(
        packet.contains("核心目标：完成 100x65mm 四层板的自动布线"),
        "compaction packet must preserve true initial goal instead of '继续', got: {}",
        packet
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn effective_context_used_hierarchy_and_model_window_lookup() {
    assert_eq!(
        effective_context_used(&json!({
            "used": 390_000,
            "last_step_input_tokens": 120_000,
            "last_turn_input_tokens": 80_000
        })),
        Some((390_000, "engine"))
    );
    assert_eq!(
        effective_context_used(&json!({
            "used": 0,
            "last_step_input_tokens": 120_000,
            "last_turn_input_tokens": 80_000
        })),
        Some((120_000, "api_step"))
    );
    assert_eq!(
        effective_context_used(&json!({ "last_turn_input_tokens": 80_000 })),
        Some((80_000, "api_turn"))
    );
    assert_eq!(effective_context_used(&json!({ "cum_input_tokens": 900_000 })), None);

    assert_eq!(
        infer_model_context_window_and_compact(Some("gemini-4-neon"), "agy-acp"),
        (Some(1_048_576), Some(500_000))
    );
    assert_eq!(
        infer_model_context_window_and_compact(Some("claude-sonnet-4.5"), "claude-acp"),
        (Some(200_000), Some(160_000))
    );
    assert_eq!(
        infer_model_context_window_and_compact(Some("deepseek-chat"), "dsh-acp"),
        (Some(128_000), None)
    );
    assert_eq!(
        infer_model_context_window_and_compact(Some("totally-custom-model-x"), "custom-acp"),
        (None, None)
    );
}

#[test]
fn silent_compaction_drop_detection_thresholds() {
    // Peak too small -> ignore
    assert_eq!(detect_silent_compaction_drop(35_000, 10_000), None);
    // Drop < 35% -> ignore
    assert_eq!(detect_silent_compaction_drop(100_000, 70_000), None);
    // Zero context (stale reset) -> ignore
    assert_eq!(detect_silent_compaction_drop(200_000, 0), None);
    // Genuine silent auto-compaction drop (480K -> 95K) -> detected
    assert_eq!(
        detect_silent_compaction_drop(480_000, 95_000),
        Some((480_000, 95_000))
    );
}

#[test]
fn compaction_packet_respects_boundary_and_keeps_newest_within_budget() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(16);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let mut row = SupervisorSessionRow {
        session_id: "thr_cmp_boundary".to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Boundary Compaction Test".to_string(),
        project_id: Some("self".to_string()),
        cwd: Some(norm_slash(&dir)),
        worktree_path: None,
        provider_id: "mock-acp".to_string(),
        acp_session_id: None,
        status: "READY".to_string(),
        permission_policy: "auto_safe_all".to_string(),
        supervision_mode: "dev".to_string(),
        agent_info: json!({}),
        config_options: json!([]),
        usage: json!({}),
        error: None,
        created_at: now_iso_utc(),
        updated_at: now_iso_utc(),
        closed_at: None,
    };
    store::save_supervisor_session(&dir, &mut row).unwrap();

    // Pre-boundary obsolete turn (should NOT be resurrected verbatim after native_compacted)
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "user_message",
        &json!({ "text": "OBSOLETE_PRE_BOUNDARY_TURN_ALPHA" }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "assistant_message",
        &json!({ "text": "OBSOLETE_PRE_BOUNDARY_REPLY_BETA" }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "native_compacted",
        &json!({
            "source": "native_acp",
            "before_tokens": 420_000,
            "after_tokens": 60_000,
            "summary": "PRIOR_BOUNDARY_SUMMARY_GAMMA"
        }),
    )
    .unwrap();

    // Post-boundary verbose older turn + crisp latest turn
    let huge_filler = "X".repeat(2500);
    for idx in 0..8 {
        store::append_supervisor_event(
            &dir,
            "thr_cmp_boundary",
            None,
            None,
            "user_message",
            &json!({ "text": format!("POST_TURN_{} {}", idx, huge_filler) }),
        )
        .unwrap();
        store::append_supervisor_event(
            &dir,
            "thr_cmp_boundary",
            None,
            None,
            "assistant_message",
            &json!({ "text": format!("POST_REPLY_{} {}", idx, huge_filler) }),
        )
        .unwrap();
    }
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "user_message",
        &json!({ "text": "FINAL_CRITICAL_REQUEST_DELTA" }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "assistant_message",
        &json!({ "text": "FINAL_CRITICAL_DECISION_EPSILON" }),
    )
    .unwrap();

    let (packet, _, _, _, _, _) =
        mgr.build_structured_compaction_packet(&row, &dir, None, 4, None);

    assert!(
        !packet.contains("OBSOLETE_PRE_BOUNDARY_REPLY_BETA"),
        "pre-boundary turns must not be resurrected verbatim"
    );
    assert!(
        packet.contains("PRIOR_BOUNDARY_SUMMARY_GAMMA"),
        "latest compaction boundary summary must be preserved"
    );
    assert!(
        packet.contains("FINAL_CRITICAL_REQUEST_DELTA")
            && packet.contains("FINAL_CRITICAL_DECISION_EPSILON"),
        "newest post-boundary turns must survive newest-first budget selection"
    );

    // Summary-less native_compacted (e.g. silent agy-acp /compact or detected_drop)
    // must NOT drop earlier critical facts when rebuilding a fresh session!
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "user_message",
        &json!({ "text": "/compact" }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "native_compacted",
        &json!({ "source": "native_acp", "before_tokens": 25_000, "after_tokens": 18_000 }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_boundary",
        None,
        None,
        "user_message",
        &json!({ "text": "POST_SILENT_COMPACT_FOLLOWUP" }),
    )
    .unwrap();

    let (packet_after_silent, _, _, _, _, _) =
        mgr.build_structured_compaction_packet(&row, &dir, None, 4, None);
    assert!(
        packet_after_silent.contains("FINAL_CRITICAL_DECISION_EPSILON"),
        "summary-less native_compacted must NOT drop pre-compaction turns on rebuild"
    );
    assert!(
        !packet_after_silent.contains("用户：/compact"),
        "bare /compact slash command should be filtered out of handoff turns"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn model_switch_clears_stale_context_window_and_threshold() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Model Switch Context Reset".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    // Seed stale usage with 1M context window + 500K threshold + cumulative tokens
    {
        let live = mgr.live.lock().await.get(&sid).cloned().unwrap();
        let mut st = live.state.lock().await;
        st.record.usage = json!({
            "used": 180_000,
            "size": 1_048_576,
            "auto_compact_threshold": 500_000,
            "cum_total_tokens": 450_000
        });
    }

    let updated = mgr.set_config_option(&sid, "model", "mock-deep").await.unwrap();
    let usage = &updated["usage"];
    assert!(usage.get("size").is_none(), "stale size should be cleared on model switch");
    assert!(
        usage.get("auto_compact_threshold").is_none(),
        "stale auto_compact_threshold should be cleared on model switch"
    );
    assert_eq!(usage["used"], 180_000, "used count must remain intact");
    assert_eq!(
        usage["cum_total_tokens"], 450_000,
        "cumulative tokens must remain intact"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn acp_native_compaction_and_available_commands_lifecycle() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Native ACP Compaction Lifecycle".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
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
    let conn = Arc::clone(&live.conn);

    // 1. Advertise /compact via available_commands_update
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "available_commands_update",
                "availableCommands": [
                    { "name": "compact", "description": "Compact conversation" },
                    { "name": "review", "description": "Review code" }
                ]
            }
        }),
    )
    .await;

    let d1 = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d1["session"]["native_compact_supported"], true);
    assert_eq!(d1["session"]["compacting"], false);

    // 2. Receive real usage_update with autoCompactThreshold
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "usage_update",
                "used": 485_000,
                "size": 1_048_576,
                "autoCompactThreshold": 500_000,
                "compactsAutomatically": true
            }
        }),
    )
    .await;

    let d2 = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d2["session"]["usage"]["used"], 485_000);
    assert_eq!(d2["session"]["usage"]["auto_compact_threshold"], 500_000);
    assert_eq!(d2["session"]["usage"]["compacts_automatically"], true);

    // 3. Receive compaction_update(started) -> summary chunk -> completed (without afterTokens)
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "compaction_update",
                "status": "started",
                "beforeTokens": 485_000
            }
        }),
    )
    .await;
    assert_eq!(
        mgr.get_session_detail(&sid).await.unwrap()["session"]["compacting"],
        true
    );

    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "compaction_summary_chunk",
                "content": { "type": "text", "text": "Retained PCB routing constraints and verification plan." }
            }
        }),
    )
    .await;

    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "compaction_update",
                "status": "completed"
            }
        }),
    )
    .await;

    let d3 = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d3["session"]["compacting"], false);
    assert!(d3["session"]["usage"].get("used").is_none(), "stale used must clear on compaction completion");
    assert_eq!(d3["session"]["usage"]["compacted"], true);
    assert_eq!(d3["session"]["usage"]["compaction_count"], 1);
    assert_eq!(d3["session"]["usage"]["last_compacted_before_tokens"], 485_000);
    assert_eq!(d3["session"]["usage"]["last_compacted_source"], "native_acp");

    // 4. Post-compaction usage_update backfills last_compacted_after_tokens & clears compacted flag
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "usage_update",
                "used": 64_000,
                "size": 1_048_576
            }
        }),
    )
    .await;
    let d4 = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d4["session"]["usage"]["used"], 64_000);
    assert!(d4["session"]["usage"].get("compacted").is_none());
    assert_eq!(d4["session"]["usage"]["last_compacted_after_tokens"], 64_000);
    assert_eq!(d4["session"]["usage"]["compaction_count"], 1);

    // 5. Climb to 300K then silent drop to 90K -> detected_drop native_compacted event
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": { "sessionUpdate": "usage_update", "used": 300_000, "size": 1_048_576 }
        }),
    )
    .await;
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": { "sessionUpdate": "usage_update", "used": 90_000, "size": 1_048_576 }
        }),
    )
    .await;

    let d5 = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d5["session"]["usage"]["compaction_count"], 2);
    assert_eq!(d5["session"]["usage"]["last_compacted_before_tokens"], 300_000);
    assert_eq!(d5["session"]["usage"]["last_compacted_after_tokens"], 90_000);
    assert_eq!(d5["session"]["usage"]["last_compacted_source"], "detected_drop");

    let events = d5["events"].as_array().unwrap();
    let native_evts: Vec<&Value> = events
        .iter()
        .filter(|e| e["kind"] == "native_compacted")
        .collect();
    assert_eq!(native_evts.len(), 2);
    assert_eq!(native_evts[0]["payload"]["source"], "native_acp");
    assert!(native_evts[0]["payload"]["summary"]
        .as_str()
        .unwrap()
        .contains("PCB routing constraints"));
    assert_eq!(native_evts[1]["payload"]["source"], "detected_drop");
    assert_eq!(native_evts[1]["payload"]["before_tokens"], 300_000);
    assert_eq!(native_evts[1]["payload"]["after_tokens"], 90_000);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn dsh_projcache_enrichment_preserves_monotonic_cumulative_totals_across_rebuild() {
    let dir = std::env::temp_dir().join(format!("ade_dsh_mono_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cache_file = dir.join("sess_after_rebuild.json");
    fs::write(
        &cache_file,
        json!({
            "record": {
                "rows": {
                    "tokenUsage": {
                        "seq": 1,
                        "val": {
                            "totals": {
                                "uncachedInputTokens": 3_000,
                                "cacheReadTokens": 10_000,
                                "cacheWriteTokens": 0,
                                "outputTokens": 200
                            },
                            "last": {
                                "buckets": {
                                    "uncachedInputTokens": 3_000,
                                    "cacheReadTokens": 10_000,
                                    "cacheWriteTokens": 0
                                }
                            }
                        }
                    }
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    // Simulate usage right after rebuild: previous session had 50K cum input + 2K cum output
    let mut next = json!({
        "_cum_base_input_tokens": 50_000,
        "_cum_base_output_tokens": 2_000,
        "_cum_base_cache_read_tokens": 30_000,
        "_cum_base_cache_write_tokens": 0,
        "_cum_base_uncached_input_tokens": 20_000,
        "compacted": true,
        "compaction_count": 1,
        "last_compacted_before_tokens": 48_000,
        "last_compacted_source": "rebuild"
    })
    .as_object()
    .unwrap()
    .clone();

    assert!(enrich_dsh_projcache_usage_from_path(&mut next, &cache_file));
    assert_eq!(next["cum_input_tokens"], 63_000);
    assert_eq!(next["cum_output_tokens"], 2_200);
    assert_eq!(next["cum_total_tokens"], 65_200);
    assert_eq!(next["cum_cache_read_tokens"], 40_000);
    assert_eq!(next["last_step_input_tokens"], 13_000);
    assert_eq!(next["last_turn_input_tokens"], 13_000);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn silent_native_compact_defers_after_tokens_until_next_real_turn_without_duplicate_drop() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Silent Native Compact Deferred After".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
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
    let conn = Arc::clone(&live.conn);

    // Advertise /compact and set pre-compact usage to 1_000 (mock-acp's /compact turn
    // emits used >= 1_000, simulating agy-acp reporting the summarization turn >= before_tokens).
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": {
                "sessionUpdate": "available_commands_update",
                "availableCommands": [{ "name": "compact" }]
            }
        }),
    )
    .await;
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": { "sessionUpdate": "usage_update", "used": 1_000, "size": 1_048_576 }
        }),
    )
    .await;

    // Trigger native /compact (summarization turn does not shrink used below 90% of before)
    let cmp = mgr
        .compact_session_with_mode(&sid, Some(4), None, Some("auto"))
        .await
        .unwrap();
    assert_eq!(cmp["compaction"]["mode"], "native_acp");

    wait_until(8000, || {
        let mgr = &mgr;
        let sid = sid.clone();
        async move {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            let evts = d["events"].as_array().unwrap();
            evts.iter().any(|e| e["kind"] == "native_compacted")
        }
    })
    .await;

    let d_after_cmp = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d_after_cmp["session"]["usage"]["compacted"], true);
    assert!(
        d_after_cmp["session"]["usage"].get("used").is_none(),
        "stale summarization-turn used must be cleared"
    );
    assert!(
        d_after_cmp["session"]["usage"]
            .get("last_compacted_after_tokens")
            .is_none(),
        "after_tokens must wait for next real turn when summarization turn did not shrink"
    );
    assert_eq!(
        d_after_cmp["session"]["usage"]["last_compacted_before_tokens"],
        1_000
    );
    assert_eq!(d_after_cmp["session"]["usage"]["compaction_count"], 1);

    // Next real user turn reports the true post-compaction window (58K): must backfill cleanly
    // and NOT fire a duplicate detected_drop!
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": { "sessionUpdate": "usage_update", "used": 58_000, "size": 1_048_576 }
        }),
    )
    .await;

    let d_next = mgr.get_session_detail(&sid).await.unwrap();
    assert_eq!(d_next["session"]["usage"]["used"], 58_000);
    assert!(d_next["session"]["usage"].get("compacted").is_none());
    assert_eq!(
        d_next["session"]["usage"]["last_compacted_after_tokens"],
        58_000
    );
    assert_eq!(
        d_next["session"]["usage"]["compaction_count"], 1,
        "must NOT double-count as detected_drop on post-compact turn"
    );
    let native_evts: Vec<&Value> = d_next["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "native_compacted")
        .collect();
    assert_eq!(native_evts.len(), 1);

    // Second branch: when /compact genuinely shrinks used immediately (400K -> mock-acp's ~1.2K),
    // after_tokens is recorded immediately without setting compacted: true.
    mgr.handle_pooled_notification(
        Arc::clone(&conn),
        "session/update".to_string(),
        json!({
            "sessionId": acp_sid,
            "update": { "sessionUpdate": "usage_update", "used": 400_000, "size": 1_048_576 }
        }),
    )
    .await;
    let cmp2 = mgr
        .compact_session_with_mode(&sid, Some(4), None, Some("auto"))
        .await
        .unwrap();
    assert_eq!(cmp2["compaction"]["mode"], "native_acp");
    wait_until(8000, || {
        let mgr = &mgr;
        let sid = sid.clone();
        async move {
            let d = mgr.get_session_detail(&sid).await.unwrap();
            let evts = d["events"].as_array().unwrap();
            evts.iter().filter(|e| e["kind"] == "native_compacted").count() >= 2
        }
    })
    .await;
    let d_shrunk = mgr.get_session_detail(&sid).await.unwrap();
    assert!(d_shrunk["session"]["usage"].get("compacted").is_none());
    assert_eq!(d_shrunk["session"]["usage"]["compaction_count"], 2);
    assert_eq!(
        d_shrunk["session"]["usage"]["last_compacted_before_tokens"],
        400_000
    );
    assert!(
        d_shrunk["session"]["usage"]["last_compacted_after_tokens"]
            .as_u64()
            .unwrap_or(999_999)
            < 50_000
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn compaction_handoff_preserves_config_stays_session_local_and_silent() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("High-Fidelity Handoff Test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    // Switch away from default model & reasoning effort so we verify they survive session rebuild
    let _ = mgr
        .set_config_option(&sid, "model", "mock-deep")
        .await
        .unwrap();
    let _ = mgr
        .set_config_option(&sid, "reasoning_effort", "high")
        .await
        .unwrap();

    mgr.send_prompt(
        &sid,
        "核心任务 HANDOFF_GOAL_ALPHA_991：验证串口协议与高保真上下文交接",
        None,
        false,
    )
    .await
    .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;

    // `mode = "auto"` on a live session without native `/compact` runs warm-cache LLM handoff
    let cmp = mgr
        .compact_session_with_mode(&sid, None, Some("保留串口校验规则"), Some("auto"))
        .await
        .unwrap();
    assert_eq!(cmp["compaction"]["ok"], true);
    assert_eq!(cmp["compaction"]["mode"], "handoff");
    assert_eq!(cmp["compaction"]["model_summarized"], true);
    assert_eq!(cmp["compaction"]["kept_recent_turns"], 4);
    let handoff_sum = cmp["compaction"]["handoff_summary"].as_str().unwrap_or("");
    assert!(
        handoff_sum.contains("HANDOFF_GOAL_ALPHA_991") && handoff_sum.contains("保留串口校验规则"),
        "expected model-authored handoff summary, got: {}",
        handoff_sum
    );
    assert_eq!(
        cmp["session"]["usage"]["last_compacted_source"],
        "handoff"
    );
    assert_eq!(cmp["session"]["usage"]["compaction_count"], 1);

    // 1. Selected model & reasoning effort MUST be preserved on the fresh ACP session
    let cfg_opts = cmp["session"]["config_options"].as_array().unwrap();
    let cur_model = cfg_opts
        .iter()
        .find(|o| o["id"] == "model")
        .and_then(|o| o["currentValue"].as_str());
    let cur_effort = cfg_opts
        .iter()
        .find(|o| o["id"] == "reasoning_effort")
        .and_then(|o| o["currentValue"].as_str());
    assert_eq!(cur_model, Some("mock-deep"), "model selection must persist across handoff rebuild");
    assert_eq!(cur_effort, Some("high"), "reasoning effort must persist across handoff rebuild");

    // 2. Silent summarization turn MUST NOT leak into persisted chat events
    let events = cmp["events"].as_array().unwrap();
    assert!(
        !events.iter().any(|e| {
            matches!(e["kind"].as_str(), Some("user_message" | "assistant_message"))
                && e["payload"]["text"]
                    .as_str()
                    .unwrap_or("")
                    .contains("wf_handoff_compact_v1")
        }),
        "internal handoff prompt must never leak into chat message stream"
    );
    let cmp_ev = events
        .iter()
        .rev()
        .find(|e| e["kind"] == "session_compacted")
        .expect("session_compacted event must exist");
    assert_eq!(cmp_ev["payload"]["mode"], "handoff");
    assert_eq!(cmp_ev["payload"]["model_summarized"], true);
    assert!(cmp_ev["payload"]["handoff_summary"]
        .as_str()
        .unwrap_or("")
        .contains("HANDOFF_GOAL_ALPHA_991"));

    // 3. Compaction MUST stay strictly session-local and NEVER pollute the cross-session Memory Bank
    let mems = crate::memory::list_memories(&dir, None, None, None, false, 20).unwrap();
    let leaked_to_memory = mems["memories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["source_session_id"].as_str() == Some(sid.as_str()));
    assert!(
        !leaked_to_memory,
        "session compaction must not write ephemeral handoffs into the global/project Memory Bank: {:?}",
        mems["memories"]
    );

    // 4. Next turn receives the high-fidelity handoff packet
    mgr.send_prompt(&sid, "echo_context verify handoff", None, false)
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
    let last_reply = det["events"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        last_reply.contains("高保真交接摘要")
            && last_reply.contains("HANDOFF_GOAL_ALPHA_991")
            && last_reply.contains("保留串口校验规则"),
        "next turn must receive high-fidelity handoff preamble, got: {}",
        last_reply
    );

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn compaction_handoff_gracefully_falls_back_to_local_rebuild_on_empty_summary() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Handoff Fallback Test".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();

    mgr.send_prompt(&sid, "FALLBACK_GOAL_BETA_404：记录关键配置", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
    })
    .await;

    let cmp = mgr
        .compact_session_with_mode(&sid, None, Some("[chaos:handoff_fail]"), Some("handoff"))
        .await
        .unwrap();
    assert_eq!(cmp["compaction"]["ok"], true);
    assert_eq!(cmp["compaction"]["mode"], "rebuild");
    assert_eq!(cmp["compaction"]["model_summarized"], false);
    assert!(
        !cmp["compaction"]["fallback_reason"]
            .as_str()
            .unwrap_or("")
            .is_empty(),
        "fallback_reason must explain why local rebuild was used"
    );
    assert_eq!(
        cmp["session"]["usage"]["last_compacted_source"],
        "rebuild"
    );

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn compaction_touched_files_uses_recency_lru_and_inherits_handoff_boundary() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(16);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let mut row = store::SupervisorSessionRow {
        session_id: "thr_cmp_lru".to_string(),
        scope_kind: "thread".to_string(),
        run_id: None,
        project_id: Some("self".to_string()),
        title: "LRU & Boundary Inheritance".to_string(),
        provider_id: "mock-acp".to_string(),
        acp_session_id: None,
        cwd: Some(norm_slash(&dir)),
        worktree_path: None,
        supervision_mode: "dev".to_string(),
        permission_policy: "auto_safe_all".to_string(),
        step_id: None,
        status: "READY".to_string(),
        agent_info: json!({}),
        config_options: json!([]),
        usage: json!({}),
        error: None,
        created_at: now_iso_utc(),
        updated_at: now_iso_utc(),
        closed_at: None,
    };
    store::save_supervisor_session(&dir, &mut row).unwrap();

    store::append_supervisor_event(
        &dir,
        "thr_cmp_lru",
        None,
        None,
        "user_message",
        &json!({ "text": "扫描全部 30 个源码文件" }),
    )
    .unwrap();
    for i in 0..30 {
        store::append_supervisor_event(
            &dir,
            "thr_cmp_lru",
            None,
            None,
            "tool_call",
            &json!({
                "tool_call_id": format!("tc_{}", i),
                "title": format!("read_file src/file_{:02}.rs", i),
                "kind": "read",
                "raw_input": { "path": format!("src/file_{:02}.rs", i) },
                "status": "completed"
            }),
        )
        .unwrap();
    }
    // Re-touch `src/file_01.rs` at the very end -> must be promoted to rank #0 (most recent)
    store::append_supervisor_event(
        &dir,
        "thr_cmp_lru",
        None,
        None,
        "tool_call",
        &json!({
            "tool_call_id": "tc_retouch",
            "title": "edit_file src/file_01.rs",
            "kind": "edit",
            "raw_input": { "path": "src/file_01.rs" },
            "status": "completed"
        }),
    )
    .unwrap();

    let pkt = mgr.build_compaction_packet_ex(&row, &dir, None, 4, None, None);
    assert_eq!(pkt.touched_files.len(), 24);
    assert_eq!(
        pkt.touched_files[0], "src/file_01.rs",
        "re-touched file must be promoted to most recent slot"
    );
    assert_eq!(
        pkt.touched_files[1], "src/file_29.rs",
        "newest untouched file should follow immediately"
    );
    assert!(
        !pkt.touched_files.iter().any(|p| p == "src/file_00.rs" || p == "src/file_02.rs"),
        "stale earliest files beyond 24-file LRU cap must be evicted: {:?}",
        pkt.touched_files
    );

    // Append a session_compacted event carrying a full handoff_summary and verify the next
    // compaction boundary inherits it cleanly.
    store::append_supervisor_event(
        &dir,
        "thr_cmp_lru",
        None,
        None,
        "session_compacted",
        &json!({
            "mode": "handoff",
            "model_summarized": true,
            "summary": "short preview",
            "handoff_summary": "## 任务目标\n- MULTI_BOUNDARY_CARRYOVER_TOKEN_777"
        }),
    )
    .unwrap();
    store::append_supervisor_event(
        &dir,
        "thr_cmp_lru",
        None,
        None,
        "user_message",
        &json!({ "text": "继续下一阶段开发" }),
    )
    .unwrap();

    let pkt2 = mgr.build_compaction_packet_ex(&row, &dir, None, 4, None, None);
    assert!(
        pkt2.preamble.contains("MULTI_BOUNDARY_CARRYOVER_TOKEN_777"),
        "subsequent compaction must inherit full handoff_summary across boundary"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cross_thread_mention_injects_sanitized_digest_without_bloating_user_message() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let a = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Thread A Brainstorm".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid_a = a["session"]["session_id"].as_str().unwrap().to_string();

    mgr.send_prompt(
        &sid_a,
        "核心结论 BRIDGE_FACT_OMEGA_551：使用双缓冲方案；测试密钥 api_key=super_secret_token_123456 不得泄漏",
        None,
        false,
    )
    .await
    .unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&sid_a).await.unwrap()["session"]["status"] == "READY"
    })
    .await;

    let digest_val = mgr.build_thread_bridge_digest(&sid_a, 2400).unwrap();
    let digest_str = digest_val["digest"].as_str().unwrap_or("");
    assert!(digest_str.contains("BRIDGE_FACT_OMEGA_551"));
    assert!(!digest_str.contains("super_secret_token_123456"));

    let b = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Thread B Implementation".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid_b = b["session"]["session_id"].as_str().unwrap().to_string();

    let mention_prompt = format!(
        "【附加聚焦上下文】\n- 引用历史会话: `{}` (Thread A Brainstorm)\n\necho_context verify bridge",
        sid_a
    );
    mgr.send_prompt(&sid_b, &mention_prompt, None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid_b).await.unwrap();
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

    let det_b = mgr.get_session_detail(&sid_b).await.unwrap();
    let evs_b = det_b["events"].as_array().unwrap();
    let user_msg = evs_b
        .iter()
        .find(|e| e["kind"] == "user_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        !user_msg.contains("BRIDGE_FACT_OMEGA_551"),
        "persisted user_message must stay compact without raw digest dump"
    );
    let reply_b = evs_b
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        reply_b.contains("跨会话引用上下文")
            && reply_b.contains("BRIDGE_FACT_OMEGA_551")
            && !reply_b.contains("super_secret_token_123456"),
        "ACP outbound prompt must include PrivacyGate-sanitized digest, got: {}",
        reply_b
    );

    let _ = mgr.close_session(&sid_a).await;
    let _ = mgr.close_session(&sid_b).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn non_destructive_thread_fork_preserves_original_config_and_branches_cleanly() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let src = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Original Thread".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sid_src = src["session"]["session_id"].as_str().unwrap().to_string();

    let _ = mgr
        .set_config_option(&sid_src, "model", "mock-deep")
        .await
        .unwrap();

    mgr.send_prompt(&sid_src, "FORK_TURN_ONE_ALPHA 初始方案", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&sid_src).await.unwrap()["session"]["status"] == "READY"
    })
    .await;

    let det_after_1 = mgr.get_session_detail(&sid_src).await.unwrap();
    let seq_after_1 = det_after_1["events"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["seq"].as_i64())
        .expect("turn 1 assistant seq");

    mgr.send_prompt(&sid_src, "FORK_TURN_TWO_BETA 后续分支排除项", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid_src).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().any(|e| {
                e["kind"] == "user_message"
                    && e["payload"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("FORK_TURN_TWO_BETA")
            })
    })
    .await;

    let forked = mgr
        .fork_session(&sid_src, Some(seq_after_1), None, None)
        .await
        .unwrap();
    assert_eq!(forked["fork"]["ok"], true);
    assert_eq!(forked["fork"]["source_session_id"], sid_src);
    let sid_fork = forked["session"]["session_id"].as_str().unwrap().to_string();
    assert_ne!(sid_fork, sid_src);
    assert_eq!(forked["session"]["scope_kind"], "thread");

    // Inherited model selection
    let fork_model = forked["session"]["config_options"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "model")
        .and_then(|o| o["currentValue"].as_str());
    assert_eq!(fork_model, Some("mock-deep"));

    // Forked thread contains Turn 1 + thread_forked divider, but NOT Turn 2
    let fork_evs = forked["events"].as_array().unwrap();
    assert!(fork_evs.iter().any(|e| {
        e["kind"] == "user_message"
            && e["payload"]["text"]
                .as_str()
                .unwrap_or("")
                .contains("FORK_TURN_ONE_ALPHA")
    }));
    assert!(!fork_evs.iter().any(|e| {
        e["payload"]["text"]
            .as_str()
            .unwrap_or("")
            .contains("FORK_TURN_TWO_BETA")
    }));
    assert!(fork_evs.iter().any(|e| e["kind"] == "thread_forked"));

    // Original thread remains completely untouched (still has Turn 1 AND Turn 2)
    let orig_after = mgr.get_session_detail(&sid_src).await.unwrap();
    assert!(orig_after["events"].as_array().unwrap().iter().any(|e| {
        e["kind"] == "user_message"
            && e["payload"]["text"]
                .as_str()
                .unwrap_or("")
                .contains("FORK_TURN_TWO_BETA")
    }));

    // Next prompt in forked thread receives Turn 1 context preamble
    mgr.send_prompt(&sid_fork, "echo_context verify fork", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid_fork).await.unwrap();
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
    let fork_final = mgr.get_session_detail(&sid_fork).await.unwrap();
    let fork_reply = fork_final["events"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        fork_reply.contains("FORK_TURN_ONE_ALPHA") && !fork_reply.contains("FORK_TURN_TWO_BETA"),
        "forked thread preamble must contain Turn 1 only, got: {}",
        fork_reply
    );

    let _ = mgr.close_session(&sid_src).await;
    let _ = mgr.close_session(&sid_fork).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn side_question_runs_concurrently_read_only_and_stays_isolated_from_main_thread() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    let main = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Main Engineering Thread".to_string()),
            project_id: Some("self".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let main_sid = main["session"]["session_id"].as_str().unwrap().to_string();

    mgr.send_prompt(&main_sid, "主会话事实 MAIN_FACT_GAMMA_303：采用 CRC16-CCITT 校验", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&main_sid).await.unwrap()["session"]["status"] == "READY"
    })
    .await;

    // Start a slow streaming turn on the main thread so it stays actively RUNNING
    mgr.send_prompt(&main_sid, "slow_cancel_long", None, false)
        .await
        .unwrap();
    wait_until(2000, || async {
        mgr.get_session_detail(&main_sid).await.unwrap()["session"]["status"] == "RUNNING"
    })
    .await;

    // Spawn Side Question concurrently while Main Thread is RUNNING!
    let sq = mgr
        .create_side_question_session(
            Some(&main_sid),
            Some("mock-acp"),
            Some("SELECTED_TERM_CRC16_CCITT"),
            Some("Surrounding message explaining CRC16 polynomial 0x1021"),
            Some("mock-deep"),
            None,
            None,
        )
        .await
        .unwrap();
    let sq_sid = sq["session"]["session_id"].as_str().unwrap().to_string();
    assert!(sq_sid.starts_with("sq_"));
    assert_eq!(sq["session"]["scope_kind"], "side_question");
    assert_eq!(sq["session"]["supervision_mode"], "triage");
    let sq_model = sq["session"]["config_options"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "model")
        .and_then(|o| o["currentValue"].as_str());
    assert_eq!(sq_model, Some("mock-deep"));

    // Run 2 consecutive side-question turns while Main Thread is still streaming
    mgr.send_prompt(&sq_sid, "echo_context 解释一下这个多项式", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        mgr.get_session_detail(&sq_sid).await.unwrap()["session"]["status"] == "READY"
    })
    .await;
    mgr.send_prompt(&sq_sid, "SIDE_FOLLOWUP_TURN_TWO 再举个字节序例子", None, false)
        .await
        .unwrap();
    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sq_sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"].as_array().unwrap().iter().filter(|e| e["kind"] == "assistant_message").count() >= 2
    })
    .await;

    let sq_det = mgr.get_session_detail(&sq_sid).await.unwrap();
    let first_sq_reply = sq_det["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        first_sq_reply.contains("SELECTED_TERM_CRC16_CCITT")
            && first_sq_reply.contains("MAIN_FACT_GAMMA_303"),
        "side question must receive read-only parent digest and selection snippet, got: {}",
        first_sq_reply
    );

    // Main sidebar (`scope_kind = "thread"`) MUST NOT include ephemeral `sq_*` sessions
    let sidebar_threads = store::list_supervisor_sessions(&dir, Some("thread"), None, 50).unwrap();
    assert!(
        !sidebar_threads.iter().any(|t| t.session_id == sq_sid),
        "side_question sessions must never clutter the main thread sidebar"
    );

    // Main thread was NOT interrupted by Side Question and has ZERO side-question messages leaked into it
    let main_det = mgr.get_session_detail(&main_sid).await.unwrap();
    assert_eq!(main_det["session"]["status"], "RUNNING");
    assert!(
        !main_det["events"].as_array().unwrap().iter().any(|e| {
            e["payload"]["text"]
                .as_str()
                .unwrap_or("")
                .contains("SIDE_FOLLOWUP_TURN_TWO")
        }),
        "side question turns must never pollute main thread history"
    );

    let _ = mgr.cancel_turn(&main_sid).await;
    let _ = mgr.close_session(&sq_sid).await;
    let _ = mgr.close_session(&main_sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn provider_config_options_probe_cache_and_turn1_overrides_apply_before_first_prompt() {
    let dir = make_test_repo();
    let (tx, _rx) = broadcast::channel(64);
    let mgr = SupervisorManager::new(dir.clone(), tx);

    // 1. Cold provider probe returns config_options (model + reasoning_effort) and persists disk cache
    let probed = mgr
        .get_provider_config_options("mock-acp", true, false, None)
        .await;
    assert_eq!(probed["ok"], true);
    assert_eq!(probed["source"], "probe");
    let probed_opts = probed["config_options"].as_array().unwrap();
    assert!(probed_opts.iter().any(|o| o["id"] == "model"));
    assert!(probed_opts.iter().any(|o| o["id"] == "reasoning_effort"));

    // 2. Subsequent call hits persistent disk cache even with probe_if_empty=false
    let cached = mgr
        .get_provider_config_options("mock-acp", false, false, None)
        .await;
    assert_eq!(cached["ok"], true);
    assert_eq!(cached["source"], "cache");
    assert_eq!(cached["config_options"].as_array().unwrap().len(), probed_opts.len());

    // 3. Unknown/unavailable provider degrades gracefully with empty options
    let missing = mgr
        .get_provider_config_options("nonexistent-provider-xyz", true, false, None)
        .await;
    assert_eq!(missing["ok"], true);
    assert_eq!(missing["config_options"], json!([]));
    assert_eq!(missing["source"], "unavailable");

    // 3b. Per-model disk cache (`by_model`) isolates model-dependent secondary options
    //     (e.g. 3-level thought_level on model-a vs 4-level with xhigh on model-b) without re-probing.
    let model_a_opts = json!([
        {
            "id": "model",
            "category": "model",
            "currentValue": "gemini-4-carbon",
            "options": [
                { "value": "gemini-4-carbon", "name": "Gemini Carbon" },
                { "value": "gemini-4-neon", "name": "Gemini Neon" }
            ]
        },
        {
            "id": "thought_level",
            "category": "thought_level",
            "currentValue": "high",
            "options": [
                { "value": "low", "name": "Low" },
                { "value": "medium", "name": "Medium" },
                { "value": "high", "name": "High" }
            ]
        }
    ]);
    let model_b_opts = json!([
        {
            "id": "model",
            "category": "model",
            "currentValue": "gemini-4-neon",
            "options": [
                { "value": "gemini-4-carbon", "name": "Gemini Carbon" },
                { "value": "gemini-4-neon", "name": "Gemini Neon" }
            ]
        },
        {
            "id": "thought_level",
            "category": "thought_level",
            "currentValue": "high",
            "options": [
                { "value": "low", "name": "Low" },
                { "value": "medium", "name": "Medium" },
                { "value": "high", "name": "High" },
                { "value": "xhigh", "name": "Extra" }
            ]
        }
    ]);
    SupervisorManager::save_provider_config_cache(&dir, "agy-acp", &model_b_opts);
    SupervisorManager::save_provider_config_cache(&dir, "agy-acp", &model_a_opts);

    let neon_res = mgr
        .get_provider_config_options_for_model("agy-acp", false, false, None, Some("gemini-4-neon"))
        .await;
    assert_eq!(neon_res["source"], "cache");
    let neon_thoughts = neon_res["config_options"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "thought_level")
        .and_then(|o| o["options"].as_array())
        .unwrap();
    assert_eq!(neon_thoughts.len(), 4);
    assert!(neon_thoughts.iter().any(|o| o["value"] == "xhigh"));

    let carbon_res = mgr
        .get_provider_config_options_for_model("agy-acp", false, false, None, Some("gemini-4-carbon"))
        .await;
    assert_eq!(carbon_res["source"], "cache");
    let carbon_thoughts = carbon_res["config_options"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "thought_level")
        .and_then(|o| o["options"].as_array())
        .unwrap();
    assert_eq!(carbon_thoughts.len(), 3);

    // 4. Creating a thread with pre-selected config_overrides applies them BEFORE Turn 1 runs,
    //    and safely ignores unknown/stale keys without blocking creation.
    let mut overrides = HashMap::new();
    overrides.insert("model".to_string(), "mock-deep".to_string());
    overrides.insert("reasoning_effort".to_string(), "high".to_string());
    overrides.insert("retired_option".to_string(), "legacy_value".to_string());

    let created = mgr
        .create_thread_session(CreateThreadOpts {
            provider_id: Some("mock-acp".to_string()),
            title: Some("Preselected Model Thread".to_string()),
            permission_policy: Some("auto_safe_all".to_string()),
            supervision_mode: Some("dev".to_string()),
            initial_prompt: Some("First turn with pre-selected model".to_string()),
            config_overrides: overrides,
            ..Default::default()
        })
        .await
        .unwrap();

    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    let opts_after = created["session"]["config_options"].as_array().unwrap();
    let model_val = opts_after
        .iter()
        .find(|o| o["id"] == "model")
        .and_then(|o| o["currentValue"].as_str());
    let effort_val = opts_after
        .iter()
        .find(|o| o["id"] == "reasoning_effort")
        .and_then(|o| o["currentValue"].as_str());
    assert_eq!(model_val, Some("mock-deep"));
    assert_eq!(effort_val, Some("high"));

    wait_until(4000, || async {
        let d = mgr.get_session_detail(&sid).await.unwrap();
        d["session"]["status"] == "READY"
            && d["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "assistant_message")
    })
    .await;

    let det = mgr.get_session_detail(&sid).await.unwrap();
    let reply = det["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "assistant_message")
        .and_then(|e| e["payload"]["text"].as_str())
        .unwrap_or("");
    assert!(
        reply.contains("mock-deep") || det["session"]["config_options"].to_string().contains("mock-deep"),
        "Turn 1 must execute with pre-selected model 'mock-deep', reply was: {}",
        reply
    );

    let _ = mgr.close_session(&sid).await;
    mgr.shutdown_all_blocking();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn background_daemon_guard_forces_confirmation_even_under_auto_all() {
    // Explicit daemon / background flags force confirmation
    let w_daemon = assess_background_daemon_confirm_warning(
        "run_command",
        "execute",
        &json!({ "CommandLine": "cargo run", "IsDaemon": true, "WaitMsBeforeAsync": 500 }),
    );
    assert!(w_daemon.is_some());
    assert_eq!(
        should_auto_approve("auto_all", false, "execute", w_daemon.as_deref()),
        None,
        "daemon command must never silently auto-approve under auto_all"
    );

    let w_short_async = assess_background_daemon_confirm_warning(
        "run_command",
        "execute",
        &json!({ "CommandLine": "node server.js", "WaitMsBeforeAsync": 500 }),
    );
    assert!(w_short_async.is_some());

    // Detached shell daemons & dev servers force confirmation
    for cmd in [
        "Start-Job -ScriptBlock { ping localhost }",
        "nohup python worker.py &",
        "Start-Process notepad.exe",
        "cd web; npm run dev -- --port 5173",
        "pnpm dev",
        "cargo watch -x test",
        "python -m http.server 8080",
        "orlo serve --test-mode --port 8766",
    ] {
        let w = assess_background_daemon_confirm_warning(
            "run_command",
            "execute",
            &json!({ "CommandLine": cmd, "WaitMsBeforeAsync": 8000 }),
        );
        assert!(w.is_some(), "expected daemon confirmation for: {}", cmd);
    }

    // Normal sync commands, Start-Process -Wait, git commit messages, and Orlo managed tools stay allowed
    for cmd in [
        "cargo test --workspace",
        "npm run build",
        "Start-Process setup.exe -ArgumentList '/S' -Wait",
        "git commit -m \"guard npm run dev and Start-Process\"",
        "orlo serve --help",
    ] {
        let w = assess_background_daemon_confirm_warning(
            "run_command",
            "execute",
            &json!({ "CommandLine": cmd, "WaitMsBeforeAsync": 10000 }),
        );
        assert!(w.is_none(), "expected normal command not to trigger daemon warning: {}", cmd);
    }

    // Orlo's own managed background task tool is never intercepted by the shell daemon guard
    assert!(
        assess_background_daemon_confirm_warning(
            "orlo_bg_run",
            "execute",
            &json!({ "command": "npm run dev", "IsDaemon": true }),
        )
        .is_none()
    );
}
