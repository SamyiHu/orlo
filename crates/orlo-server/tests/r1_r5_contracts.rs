//! Pure-Rust HTTP/SSE/MCP acceptance contract tests for Enhancements R1–R5.
//!
//! Covers:
//! - R1: Unified CLI/ACP auth probe & sandbox mock login launcher (no OS popups, secret redaction)
//! - R3: Multi-Agent Approval Switch (Beta, default ON) gating interactive parent delegate,
//!       toggle OFF/ON persistence, and strict L2/PrivacyGate invariants
//! - R4: Active Agent memory extraction (`WF_MEMORY_EXTRACT_V1`, PrivacyGate `sk-...` redaction,
//!       FTS5 + `.md` mirror, deduplication) + silent background tick + cursor tracking
//! - R5: Open Theme API CRUD/validation (CSS injection 400), `/api/themes/generate` via `mock-acp`,
//!       SSE `theme_updated` live broadcast, and `orlo_theme` MCP tool round-trip.

use orlo_core::engine::RunEngine;
use orlo_core::mcp_stdio;
use orlo_core::privacy::PrivacyGate;
use orlo_core::store::{self, now_iso_utc, SupervisorSessionRow};
use orlo_core::supervisor::SupervisorManager;
use orlo_core::swarm::SwarmEngine;
use orlo_server::{bind_sync, start_on_listener, ServerConfig, ServerHandle, StaticUpstream};
use futures_util::StreamExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

async fn start_sandbox_server(prefix: &str) -> (PathBuf, ServerHandle, reqwest::Client, String, String) {
    let dir = std::env::temp_dir().join(format!("ade_{}_{}", prefix, uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::create_dir_all(dir.join("workflows")).unwrap();
    fs::create_dir_all(dir.join("runs")).unwrap();
    fs::write(dir.join(".orlo-test-mode"), "1\n").unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        orlo_core::acp::default_harnesses_registry_json().to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("registry").join("privacy.json"),
        json!({
            "enabled": true,
            "max_string_chars": 1200,
            "max_list_items": 30,
            "redact_keywords": ["SECRET_CORP_TOKEN"]
        })
        .to_string(),
    )
    .unwrap();

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let token = format!("tok-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(token.clone()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
            embedded_browser: None,
        },
    )
    .await
    .unwrap();

    let base = handle.base_url();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    (dir, handle, client, base, token)
}

#[tokio::test]
async fn r1_auth_providers_check_and_sandbox_mock_login() {
    let (dir, handle, client, base, token) = start_sandbox_server("r1_auth").await;
    let auth_hdr = format!("Bearer {}", token);

    let list_resp: Value = client
        .get(format!("{}/api/auth/providers", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_resp["test_mode"], true);
    let providers = list_resp["providers"].as_array().unwrap();
    assert!(
        providers
            .iter()
            .any(|p| p["target_id"] == "mock-acp" && p["auth_status"] == "mock_ready"),
        "expected mock-acp mock_ready in {:?}",
        providers
    );
    assert!(
        providers
            .iter()
            .any(|p| p["target_id"] == "trae-acp" && p["auth_status"] == "unauthenticated"),
        "expected trae-acp unauthenticated in {:?}",
        providers
    );

    // Launch mock login via CLI alias "traecli" -> maps to "trae-acp", mode="mock", no OS window
    let login_resp: Value = client
        .post(format!("{}/api/auth/login", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "target_id": "traecli" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(login_resp["ok"], true);
    assert_eq!(login_resp["launched"], true);
    assert_eq!(login_resp["mode"], "mock");
    assert_eq!(login_resp["target_id"], "trae-acp");
    assert_eq!(login_resp["status"]["auth_status"], "authenticated");

    // Subsequent check reflects authenticated state
    let check_resp: Value = client
        .post(format!("{}/api/auth/check", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "target_id": "trae-acp" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(check_resp["ok"], true);
    assert_eq!(check_resp["provider"]["auth_status"], "authenticated");

    // Unknown target returns 400
    let bad = client
        .post(format!("{}/api/auth/login", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "target_id": "nonexistent-provider-404" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    handle.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn r3_multi_agent_approval_beta_default_on_gate_toggle_and_l2_invariants() {
    let (dir, handle, client, base, token) = start_sandbox_server("r3_ma").await;
    let auth_hdr = format!("Bearer {}", token);

    // 1. Fresh settings default: multi_agent_approval_enabled === true
    let settings: Value = client
        .get(format!("{}/api/settings", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings["general"]["multi_agent_approval_enabled"], true);

    // 2. Create live interactive parent thread session (mock-acp)
    let thread_res: Value = client
        .post(format!("{}/api/threads", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "provider_id": "mock-acp",
            "title": "R3 Approval Parent",
            "permission_policy": "auto_safe_all"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let parent_sid = thread_res["session"]["session_id"]
        .as_str()
        .unwrap()
        .to_string();

    // 3. Default ON: delegate pauses parent on WAITING_PERMISSION -> human rejects -> 403
    let c_clone = client.clone();
    let base_c = base.clone();
    let auth_c = auth_hdr.clone();
    let psid_c = parent_sid.clone();
    let rej_fut = tokio::spawn(async move {
        c_clone
            .post(format!("{}/api/orchestrator/delegate", base_c))
            .header("Authorization", &auth_c)
            .json(&json!({
                "prompt": "分析子模块边界",
                "parent_session_id": psid_c,
                "provider_id": "mock-acp"
            }))
            .send()
            .await
            .unwrap()
    });

    let mut req_id_opt: Option<String> = None;
    for _ in 0..80 {
        let sess: Value = client
            .get(format!("{}/api/supervisor/sessions/{}", base, parent_sid))
            .header("Authorization", &auth_hdr)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if sess["session"]["status"] == "WAITING_PERMISSION" {
            if let Some(first) = sess["session"]["pending_permissions"]
                .as_array()
                .and_then(|a| a.first())
            {
                assert_eq!(first["tool_kind"], "multi_agent_delegate");
                req_id_opt = first["request_id"].as_str().map(String::from);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let req_id = req_id_opt.expect("parent should pause on WAITING_PERMISSION");
    let resolve_resp = client
        .post(format!(
            "{}/api/supervisor/sessions/{}/permissions/{}",
            base, parent_sid, req_id
        ))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "option_id": "reject_once" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resolve_resp.status(), StatusCode::OK);
    let rej_resp = rej_fut.await.unwrap();
    assert_eq!(rej_resp.status(), StatusCode::FORBIDDEN);

    // 4. Default ON: human allows -> 200 ok with approval_mode = human_approved
    let c_clone2 = client.clone();
    let base_c2 = base.clone();
    let auth_c2 = auth_hdr.clone();
    let psid_c2 = parent_sid.clone();
    let allow_fut = tokio::spawn(async move {
        c_clone2
            .post(format!("{}/api/orchestrator/delegate", base_c2))
            .header("Authorization", &auth_c2)
            .json(&json!({
                "prompt": "审核接口规范",
                "parent_session_id": psid_c2,
                "provider_id": "mock-acp"
            }))
            .send()
            .await
            .unwrap()
    });
    let mut req_id2: Option<String> = None;
    for _ in 0..80 {
        let sess: Value = client
            .get(format!("{}/api/supervisor/sessions/{}", base, parent_sid))
            .header("Authorization", &auth_hdr)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(first) = sess["session"]["pending_permissions"]
            .as_array()
            .and_then(|a| a.first())
        {
            req_id2 = first["request_id"].as_str().map(String::from);
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    client
        .post(format!(
            "{}/api/supervisor/sessions/{}/permissions/{}",
            base,
            parent_sid,
            req_id2.expect("expected second perm")
        ))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "option_id": "allow_once" }))
        .send()
        .await
        .unwrap();
    let allow_resp: Value = allow_fut.await.unwrap().json().await.unwrap();
    assert_eq!(allow_resp["ok"], true);
    assert_eq!(allow_resp["approval_mode"], "human_approved");

    // 5. Toggle OFF -> autonomous delegation without permission pause
    let off_res: Value = client
        .put(format!("{}/api/settings", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "general": { "multi_agent_approval_enabled": false } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(off_res["general"]["multi_agent_approval_enabled"], false);

    let auto_resp: Value = client
        .post(format!("{}/api/orchestrator/delegate", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "prompt": "免审批自动委派测试",
            "parent_session_id": parent_sid,
            "provider_id": "mock-acp"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(auto_resp["ok"], true);
    assert_eq!(auto_resp["approval_mode"], "bypassed_beta_off");

    // 6. Verify L2 & PrivacyGate invariants remain intact even with multi_agent_approval OFF
    let (tx, _) = broadcast::channel(16);
    let sup = SupervisorManager::new(dir.clone(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let engine = RunEngine::new(dir.clone(), sup, swarm, tx);
    let mcp_list = mcp_stdio::handle_rpc_message(
        &engine,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
    )
    .await
    .unwrap();
    let tool_names: Vec<&str> = mcp_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(!tool_names.iter().any(|n| n.contains("approve")));
    assert!(tool_names.contains(&"orlo_theme"));

    let gate = PrivacyGate::from_data_dir(&dir);
    let redacted = gate.sanitize_text("leaked SECRET_CORP_TOKEN here");
    assert!(!redacted.contains("SECRET_CORP_TOKEN"));

    // Toggle back ON
    let on_res: Value = client
        .put(format!("{}/api/settings", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "general": { "multi_agent_approval_enabled": true } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(on_res["general"]["multi_agent_approval_enabled"], true);

    handle.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn r4_memory_active_agent_extract_privacy_dedupe_and_silent_tick_cursors() {
    let (dir, handle, client, base, token) = start_sandbox_server("r4_mem").await;
    let auth_hdr = format!("Bearer {}", token);

    // 1. Active Agent extract with fake sk-... secret -> redacted + stored + deduped on repeat
    let text_in = "记住偏好：统一使用 Rust 纯原生引擎，密钥 sk-fake1234567890abcdef 绝不落盘";
    let ext1: Value = client
        .post(format!("{}/api/memories/extract-agent", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "text": text_in,
            "provider_id": "mock-acp"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ext1["ok"], true);
    assert_eq!(ext1["extraction_mode"], "agent_mock");
    assert!(ext1["added"].as_u64().unwrap() >= 1);
    let content0 = ext1["items"][0]["content"].as_str().unwrap();
    assert!(!content0.contains("sk-fake1234567890abcdef"), "secret leaked: {}", content0);

    // Repeat call deduplicates
    let ext2: Value = client
        .post(format!("{}/api/memories/extract-agent", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "text": text_in,
            "provider_id": "mock-acp"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ext2["added"].as_u64().unwrap(), 0);
    assert!(ext2["skipped"].as_u64().unwrap() >= 1);

    // 2. Update silent extract config & inspect status
    let cfg_res: Value = client
        .put(format!("{}/api/memories/silent-extract/config", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "silent_enabled": true, "interval_sec": 60, "min_new_events": 2 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cfg_res["ok"], true);
    assert_eq!(cfg_res["config"]["interval_sec"], 60);

    // 3. Seed 1 RUNNING session (must be skipped) and 1 IDLE session (must be extracted once)
    let mut s_run = SupervisorSessionRow {
        session_id: "http_run_r4".to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Active Running".to_string(),
        project_id: None,
        cwd: None,
        worktree_path: None,
        provider_id: "mock-acp".to_string(),
        acp_session_id: None,
        status: "RUNNING".to_string(),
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
    store::save_supervisor_session(&dir, &mut s_run).unwrap();
    store::append_supervisor_event(&dir, "http_run_r4", None, None, "user_message", &json!({ "text": "正在运行中的讨论" })).unwrap();
    store::append_supervisor_event(&dir, "http_run_r4", None, None, "assistant_message", &json!({ "text": "运行中回复" })).unwrap();

    let mut s_idle = SupervisorSessionRow {
        session_id: "http_idle_r4".to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Finished Idle Thread".to_string(),
        project_id: None,
        cwd: None,
        worktree_path: None,
        provider_id: "mock-acp".to_string(),
        acp_session_id: None,
        status: "IDLE".to_string(),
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
    store::save_supervisor_session(&dir, &mut s_idle).unwrap();
    store::append_supervisor_event(&dir, "http_idle_r4", None, None, "user_message", &json!({ "text": "架构决策：后台静默提取使用独立游标表避免重复扫描" })).unwrap();
    store::append_supervisor_event(&dir, "http_idle_r4", None, None, "assistant_message", &json!({ "text": "已确认使用 memory_extract_cursors 跟踪提取游标" })).unwrap();

    let tick1: Value = client
        .post(format!("{}/api/memories/silent-extract/tick", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "force": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tick1["ok"], true);
    assert_eq!(tick1["sessions_scanned"], 1);
    assert_eq!(tick1["sessions_extracted"], 1);
    assert!(tick1["added_count"].as_u64().unwrap() >= 1);

    // Second tick skips already-extracted cursor
    let tick2: Value = client
        .post(format!("{}/api/memories/silent-extract/tick", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "force": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tick2["sessions_scanned"], 0);
    assert_eq!(tick2["added_count"], 0);

    // Status endpoint reflects total_runs >= 2
    let status_res: Value = client
        .get(format!("{}/api/memories/silent-extract/status", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(status_res["status"]["total_runs"].as_u64().unwrap() >= 2);

    handle.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn r5_open_theme_api_validation_sse_generate_and_mcp_wf_theme_roundtrip() {
    let (dir, handle, client, base, token) = start_sandbox_server("r5_theme").await;
    let auth_hdr = format!("Bearer {}", token);

    // 1. Open SSE stream on /api/events to observe `theme_updated`
    let sse_resp = client
        .get(format!("{}/api/events?token={}", base, token))
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);
    let mut sse_stream = sse_resp.bytes_stream();

    // Consume initial connected frame
    let first_chunk = tokio::time::timeout(Duration::from_secs(3), sse_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first_chunk).contains("connected"));

    // 2. Reject CSS injection with 400
    let evil = client
        .post(format!("{}/api/themes", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "id": "xss-bad",
            "name": "Bad Theme",
            "tokens": { "--bg": "url(javascript:alert(1))" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(evil.status(), StatusCode::BAD_REQUEST);

    // 3. Generate theme with mock-acp ("护眼森林绿") -> saves & applies + broadcasts SSE
    let gen: Value = client
        .post(format!("{}/api/themes/generate", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "prompt": "护眼森林绿", "provider_id": "mock-acp", "apply": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(gen["ok"], true);
    assert_eq!(gen["theme"]["id"], "forest-focus");
    assert_eq!(gen["active"]["custom_theme_id"], "forest-focus");
    assert_eq!(gen["active"]["tokens"]["--accent"], "#4cc38a");

    // Verify SSE delivered `theme_updated`
    let mut saw_theme_sse = false;
    for _ in 0..8 {
        if let Ok(Some(Ok(chunk))) = tokio::time::timeout(Duration::from_secs(2), sse_stream.next()).await {
            let txt = String::from_utf8_lossy(&chunk);
            if txt.contains("theme_updated") && txt.contains("forest-focus") {
                saw_theme_sse = true;
                break;
            }
        }
    }
    assert!(saw_theme_sse, "expected SSE theme_updated event for forest-focus");
    drop(sse_stream);

    // 4. MCP tool `orlo_theme` round-trip against live Axum server
    std::env::set_var("ORLO_API_URL", &base);
    std::env::set_var("ORLO_API_TOKEN", &token);
    let (tx, _) = broadcast::channel(16);
    let sup = SupervisorManager::new(dir.clone(), tx.clone());
    let swarm = Arc::new(SwarmEngine::new());
    let engine = RunEngine::new(dir.clone(), sup, swarm, tx);

    let (mcp_save, is_err) = mcp_stdio::call_mcp_tool(
        &engine,
        "orlo_theme",
        &json!({
            "action": "save",
            "theme_id": "mcp-ocean",
            "name": "MCP Ocean",
            "mode": "dark",
            "style": "apple",
            "tokens": { "--accent": "#38bdf8", "--bg": "#0b1320" },
            "apply": true
        }),
    )
    .await;
    assert!(!is_err, "orlo_theme save failed: {:?}", mcp_save);
    assert_eq!(mcp_save["ok"], true);
    assert_eq!(mcp_save["active"]["custom_theme_id"], "mcp-ocean");

    let (mcp_active, is_err2) =
        mcp_stdio::call_mcp_tool(&engine, "orlo_theme", &json!({ "action": "get_active" })).await;
    assert!(!is_err2);
    assert_eq!(mcp_active["active"]["custom_theme_id"], "mcp-ocean");

    // 5. Reset & delete custom theme
    let reset_res: Value = client
        .post(format!("{}/api/themes/reset", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reset_res["ok"], true);
    assert!(reset_res["active"]["custom_theme_id"].is_null());

    let del_res: Value = client
        .delete(format!("{}/api/themes/mcp-ocean", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_res["ok"], true);

    // 6. Wallpaper upload, binary serve, saving user theme WITH wallpaper, apply & delete
    let bad_wp = client
        .post(format!("{}/api/themes/wallpapers?filename=evil.svg", base))
        .header("Authorization", &auth_hdr)
        .body("<svg><script>alert(1)</script></svg>")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_wp.status(), StatusCode::BAD_REQUEST);

    let tiny_png: Vec<u8> = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    let up_wp: Value = client
        .post(format!("{}/api/themes/wallpapers?filename=studio-bg.png", base))
        .header("Authorization", &auth_hdr)
        .header("Content-Type", "image/png")
        .body(tiny_png.clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(up_wp["ok"], true);
    let wp_url = up_wp["url"].as_str().unwrap().to_string();
    let wp_fname = up_wp["filename"].as_str().unwrap().to_string();

    let fetched_wp = client
        .get(format!("{}{}?token={}", base, wp_url, token))
        .send()
        .await
        .unwrap();
    assert_eq!(fetched_wp.status(), StatusCode::OK);
    assert_eq!(fetched_wp.bytes().await.unwrap().as_ref(), tiny_png.as_slice());

    let saved_user_theme: Value = client
        .post(format!("{}/api/themes", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "name": "我的星空壁纸主题",
            "mode": "dark",
            "base_style": "apple",
            "wallpaper": {
                "image_url": wp_url,
                "opacity": 0.32,
                "blur_px": 4.0,
                "fit": "cover",
                "scope": "all",
                "scrim": 0.35
            },
            "apply": true,
            "source": "user"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved_user_theme["ok"], true);
    assert_eq!(saved_user_theme["active"]["wallpaper"]["image_url"], wp_url);

    let del_wp = client
        .delete(format!("{}/api/themes/wallpapers/{}", base, wp_fname))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap();
    assert_eq!(del_wp.status(), StatusCode::OK);

    std::env::remove_var("ORLO_API_URL");
    std::env::remove_var("ORLO_API_TOKEN");

    handle.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}
