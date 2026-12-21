//! Pure-Rust HTTP/SSE E2E contract tests (auth, `auto_safe_all` boundary, webhook fail-closed 401, L2 gate).

use orlo_core::supervisor::should_auto_approve;
use orlo_server::{bind_sync, start_on_listener, ServerConfig, StaticUpstream};
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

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

#[test]
fn contract_09_supervisor_auto_safe_all_boundary() {
    assert!(should_auto_approve("auto_safe_all", false, "read", None).is_some());
    assert!(should_auto_approve("auto_safe_all", true, "other", None).is_some());
    assert!(should_auto_approve("auto_safe_all", false, "read", Some("sensitive runs/")).is_none());
    assert!(should_auto_approve("auto_safe_all", false, "edit", None).is_none());
    assert!(should_auto_approve("ask_all", false, "read", None).is_none());
}

#[tokio::test]
async fn e2e_server_real_workflows_auth_and_webhook_contracts() {
    let dir = std::env::temp_dir().join(format!("orlo_e2e_c_{}", uuid::Uuid::new_v4()));
    let root = repo_root();
    for sub in ["workflows", "knowledge", "registry"] {
        copy_dir(&root.join(sub), &dir.join(sub));
    }
    let _ = fs::remove_file(dir.join("registry").join("local.overrides.json"));

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("e2e-tok".to_string()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let base = handle.base_url();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let auth = ("Authorization", "Bearer e2e-tok");

    // Auth required
    assert_eq!(
        client.get(format!("{}/api/health", base)).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    // Run pr_code_audit over HTTP -> WAITING_HUMAN -> retry blocked (403) -> approve -> SUCCEEDED
    let run: Value = client
        .post(format!("{}/api/runs", base))
        .header(auth.0, auth.1)
        .json(&json!({ "workflow_id": "pr_code_audit", "params": { "target_dir": "workflows", "release_tag": "v1.0.0-e2e" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run["status"], "WAITING_HUMAN");
    let rid = run["run_id"].as_str().unwrap();

    assert_eq!(
        client
            .post(format!("{}/api/runs/{}/retry", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "param_patch": {} }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    let done: Value = client
        .post(format!("{}/api/runs/{}/approve", base, rid))
        .header(auth.0, auth.1)
        .json(&json!({ "decision": "approve", "note": "human ok" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(done["status"], "SUCCEEDED");

    // Webhook fail-closed 401 without secret and with wrong secret, 200 with valid secret
    client
        .post(format!("{}/api/bots", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "id": "wh_e2e",
            "name": "WH E2E",
            "trigger": { "kind": "webhook" },
            "target": { "kind": "workflow", "workflow_id": "quickstart_demo" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        client.post(format!("{}/api/webhooks/wh_e2e", base)).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    client
        .put(format!("{}/api/bots/wh_e2e", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "id": "wh_e2e",
            "name": "WH E2E",
            "trigger": { "kind": "webhook", "webhook_secret": "topsecret" },
            "target": { "kind": "workflow", "workflow_id": "quickstart_demo" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        client
            .post(format!("{}/api/webhooks/wh_e2e", base))
            .header("x-webhook-secret", "nope")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(format!("{}/api/webhooks/wh_e2e", base))
            .header("x-webhook-secret", "topsecret")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}
