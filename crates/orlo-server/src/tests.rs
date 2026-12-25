#[allow(unused_imports)]
use crate::routes::bots::*;
#[allow(unused_imports)]
use crate::routes::programs::*;
#[allow(unused_imports)]
use crate::routes::projects::*;
#[allow(unused_imports)]
use crate::routes::supervisor::*;
#[allow(unused_imports)]
use crate::routes::system::*;
#[allow(unused_imports)]
use crate::routes::workflows::*;
#[allow(unused_imports)]
use crate::state::*;
use super::*;
use orlo_core::store;
use orlo_core::supervisor::SupervisorManager;
use axum::extract::Request;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::{self, StreamExt};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

fn make_temp_repo() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ade_srv_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::create_dir_all(dir.join("workflows")).unwrap();
    fs::create_dir_all(dir.join("runs").join("logs")).unwrap();
    fs::create_dir_all(dir.join("runtime").join("web").join("dist").join("assets")).unwrap();
    fs::write(
        dir.join("runtime").join("web").join("dist").join("index.html"),
        "<html>ADE</html>",
    )
    .unwrap();
    fs::write(
        dir.join("runtime").join("web").join("dist").join("assets").join("app.js"),
        "console.log('ok');",
    )
    .unwrap();
    fs::write(
        dir.join("registry").join("projects.json"),
        json!({
            "projects": [{ "id": "self", "name": "Self", "path": "${ORLO_ROOT}" }]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("registry").join("tools.json"),
        json!({
            "tools": { "orlo-runtime": { "enabled": true, "label": "Core" } }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({ "acp_providers": {} }).to_string(),
    )
    .unwrap();
    dir
}

#[tokio::test]
async fn auth_cors_spa_and_native_routes_work_without_sidecar() {
    let dir = make_temp_repo();
    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("tok-123".to_string()),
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

    // SPA static & traversal protection & favicon 204
    let idx = client.get(format!("{}/", base)).send().await.unwrap();
    assert_eq!(idx.status(), 200);
    assert!(idx.text().await.unwrap().contains("ADE"));

    let js = client.get(format!("{}/assets/app.js", base)).send().await.unwrap();
    assert_eq!(js.status(), 200);

    let trav = client
        .get(format!("{}/assets/../index.html", base))
        .send()
        .await
        .unwrap();
    assert_eq!(trav.status(), 404);

    let fav = client.get(format!("{}/favicon.ico", base)).send().await.unwrap();
    assert_eq!(fav.status(), 204);

    // Auth enforcement
    let unauth = client.get(format!("{}/api/health", base)).send().await.unwrap();
    assert_eq!(unauth.status(), 401);
    let bad = client
        .get(format!("{}/api/health", base))
        .header("Authorization", "Bearer wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 401);

    // Valid Bearer auth + CORS allowed localhost
    let ok = client
        .get(format!("{}/api/health", base))
        .header("Authorization", "Bearer tok-123")
        .header("Origin", "http://localhost:5173")
        .send()
        .await
        .unwrap();
    assert_eq!(ok.status(), 200);
    assert_eq!(
        ok.headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("http://localhost:5173")
    );

    // Evil origin rejected (no ACAO header)
    let evil = client
        .get(format!("{}/api/health", base))
        .header("Authorization", "Bearer tok-123")
        .header("Origin", "https://evil.example.com")
        .send()
        .await
        .unwrap();
    assert!(evil.headers().get("access-control-allow-origin").is_none());

    // Webhook route exempt from Bearer auth (native Batch 8 route returns 404 for unknown bot)
    let wh = client
        .post(format!("{}/api/webhooks/demo", base))
        .send()
        .await
        .unwrap();
    assert_eq!(wh.status(), 404);

    // Overview + native CRUD routes work with zero Python
    let ov: Value = client
        .get(format!("{}/api/overview", base))
        .header("Authorization", "Bearer tok-123")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov["_engine"], "rust-native");
    assert!(ov.get("acp_providers").is_some());
    assert!(ov.get("inbox_count").is_some());

    let created: Value = client
        .post(format!("{}/api/memories", base))
        .header("Authorization", "Bearer tok-123")
        .json(&json!({ "title": "T1", "content": "Hello memory", "importance": 5 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mid = created["memory"]["id"].as_str().unwrap().to_string();

    let listed: Value = client
        .get(format!("{}/api/memories", base))
        .header("Authorization", "Bearer tok-123")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["memories"].as_array().unwrap().len(), 1);

    let inv = client
        .post(format!("{}/api/memories/{}/invalidate", base, mid))
        .header("Authorization", "Bearer tok-123")
        .send()
        .await
        .unwrap();
    assert_eq!(inv.status(), 200);
    let rst = client
        .post(format!("{}/api/memories/{}/restore", base, mid))
        .header("Authorization", "Bearer tok-123")
        .send()
        .await
        .unwrap();
    assert_eq!(rst.status(), 200);
    let del = client
        .delete(format!("{}/api/memories/{}", base, mid))
        .header("Authorization", "Bearer tok-123")
        .send()
        .await
        .unwrap();
    assert_eq!(del.status(), 200);

    // Unmigrated route returns 503 sidecar_disabled when upstream is None
    let unmig = client
        .get(format!("{}/api/__unmigrated_test", base))
        .header("Authorization", "Bearer tok-123")
        .send()
        .await
        .unwrap();
    assert_eq!(unmig.status(), 503);
    let unmig_body: Value = unmig.json().await.unwrap();
    assert_eq!(unmig_body["code"], "sidecar_disabled");

    handle.shutdown().await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn sse_events_watcher_and_streaming_reverse_proxy_work() {
    let dir = make_temp_repo();

    // Create runtime.db before starting watcher
    let db_path = dir.join("runs").join("runtime.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE runs (run_id TEXT PRIMARY KEY, workflow_id TEXT, status TEXT);",
        )
        .unwrap();
    }

    // Mock upstream server exposing JSON + streaming SSE routes guarded by upstream token
    let up_app = Router::new()
        .route(
            "/api/__proxy_test_json",
            get(|headers: HeaderMap| async move {
                let ok = headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    == Some("Bearer py-tok");
                if !ok {
                    return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "bad up auth" })));
                }
                (StatusCode::OK, Json(json!({ "source": "mock-python" })))
            }),
        )
        .route(
            "/api/__proxy_test_post",
            post(|headers: HeaderMap| async move {
                let ok = headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    == Some("Bearer py-tok");
                if !ok {
                    return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "bad up auth" })));
                }
                (StatusCode::OK, Json(json!({ "source": "mock-python-post", "status": "SUCCEEDED" })))
            }),
        )
        .route(
            "/api/__proxy_test_sse",
            get(|| async {
                let chunks = vec![
                    Ok::<Event, Infallible>(Event::default().data(json!({ "type": "delta", "text": "hello " }).to_string())),
                    Ok::<Event, Infallible>(Event::default().data(json!({ "type": "delta", "text": "world" }).to_string())),
                ];
                Sse::new(stream::iter(chunks))
            }),
        );
    let (up_std, up_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let up_listener = tokio::net::TcpListener::from_std(up_std).unwrap();
    let up_task = tokio::spawn(async move {
        let _ = axum::serve(up_listener, up_app).await;
    });

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("rust-tok".to_string()),
            upstream: Arc::new(StaticUpstream(Some(UpstreamTarget {
                base_url: format!("http://{}", up_addr),
                token: Some("py-tok".to_string()),
            }))),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let base = handle.base_url();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // 1. Proxied JSON route injects upstream Bearer token
    let proxied: Value = client
        .get(format!("{}/api/__proxy_test_json", base))
        .header("Authorization", "Bearer rust-tok")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(proxied["source"], "mock-python");

    // 1b. Unmigrated POST proxies cleanly to upstream
    let proxied_post: Value = client
        .post(format!("{}/api/__proxy_test_post", base))
        .header("Authorization", "Bearer rust-tok")
        .json(&json!({ "workflow_id": "demo", "params": {} }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(proxied_post["source"], "mock-python-post");
    assert_eq!(proxied_post["status"], "SUCCEEDED");

    // 2. Proxied streaming SSE route forwards chunks
    let sse_body = client
        .get(format!("{}/api/__proxy_test_sse?token=rust-tok", base))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(sse_body.contains("hello "));
    assert!(sse_body.contains("world"));

    // 3. Native `/api/events` SSE with `?token=` emits connected + external_db_changed on external commit
    let mut resp_stream = client
        .get(format!("{}/api/events?token=rust-tok", base))
        .send()
        .await
        .unwrap()
        .bytes_stream();

    let first = tokio::time::timeout(Duration::from_secs(3), resp_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("connected"));

    // External writer commits to runtime.db
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO runs (run_id, workflow_id, status) VALUES ('ext_r1', 'wf', 'SUCCEEDED')",
            [],
        )
        .unwrap();
    }

    let got_change = tokio::time::timeout(Duration::from_secs(4), async {
        let mut acc = String::new();
        while let Some(Ok(chunk)) = resp_stream.next().await {
            acc.push_str(&String::from_utf8_lossy(&chunk));
            if acc.contains("external_db_changed") {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(got_change, "Expected external_db_changed event over SSE");

    // Close the open SSE response stream before awaiting graceful shutdown.
    drop(resp_stream);
    up_task.abort();
    let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pure_rust_supervisor_http_and_sse_work_with_sidecar_off() {
    let dir = make_temp_repo();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Rust Mock",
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

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("rust-only-tok".to_string()),
            upstream: Arc::new(StaticUpstream(None)), // sidecar_mode = off (0 Python processes!)
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let base = handle.base_url();
    let hdr = ("Authorization", "Bearer rust-only-tok");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // 1. Create daily thread in pure Rust
    let created: Value = client
        .post(format!("{}/api/threads", base))
        .header(hdr.0, hdr.1)
        .json(&json!({
            "provider_id": "mock-acp",
            "title": "Pure Rust Chat",
            "project_id": "self",
            "permission_policy": "auto_safe_all",
            "supervision_mode": "dev"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = created["session"]["session_id"].as_str().unwrap().to_string();
    assert_eq!(created["_engine"], "rust-native");

    // 2. Open SSE stream and verify snapshot arrives
    let mut sse = client
        .get(format!("{}/api/supervisor/sessions/{}/stream?token=rust-only-tok", base, sid))
        .send()
        .await
        .unwrap()
        .bytes_stream();
    let first = tokio::time::timeout(Duration::from_secs(3), sse.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first).contains("snapshot"));

    // 3. Config switch + policy switch + edit permission prompt + approve
    let cfg_r = client
        .post(format!("{}/api/supervisor/sessions/{}/config", base, sid))
        .header(hdr.0, hdr.1)
        .json(&json!({ "config_id": "model", "value": "mock-deep" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cfg_r.status(), StatusCode::OK);

    let pol_r = client
        .post(format!("{}/api/supervisor/sessions/{}/policy", base, sid))
        .header(hdr.0, hdr.1)
        .json(&json!({ "permission_policy": "ask_all" }))
        .send()
        .await
        .unwrap();
    assert_eq!(pol_r.status(), StatusCode::OK);

    let p_r = client
        .post(format!("{}/api/supervisor/sessions/{}/prompt", base, sid))
        .header(hdr.0, hdr.1)
        .json(&json!({ "text": "please edit main.c" }))
        .send()
        .await
        .unwrap();
    assert_eq!(p_r.status(), StatusCode::OK);

    // Wait until WAITING_PERMISSION shows up
    let mut perm_id = String::new();
    for _ in 0..40 {
        let det: Value = client
            .get(format!("{}/api/supervisor/sessions/{}", base, sid))
            .header(hdr.0, hdr.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(pid) = det["session"]["pending_permissions"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|p| p["request_id"].as_str())
        {
            perm_id = pid.to_string();
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!perm_id.is_empty(), "Expected pending permission request");

    let res_p = client
        .post(format!("{}/api/supervisor/sessions/{}/permissions/{}", base, sid, perm_id))
        .header(hdr.0, hdr.1)
        .json(&json!({ "option_id": "allow_once", "cancelled": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(res_p.status(), StatusCode::OK);

    // 4. Rewind, close, resume, delete
    let rw = client
        .post(format!("{}/api/supervisor/sessions/{}/rewind", base, sid))
        .header(hdr.0, hdr.1)
        .json(&json!({ "from_seq": 3 }))
        .send()
        .await
        .unwrap();
    assert_eq!(rw.status(), StatusCode::OK);

    let cl = client
        .delete(format!("{}/api/supervisor/sessions/{}", base, sid))
        .header(hdr.0, hdr.1)
        .send()
        .await
        .unwrap();
    assert_eq!(cl.status(), StatusCode::OK);

    drop(sse);
    let rs = client
        .post(format!("{}/api/supervisor/sessions/{}/resume", base, sid))
        .header(hdr.0, hdr.1)
        .send()
        .await
        .unwrap();
    assert_eq!(rs.status(), StatusCode::OK);

    let dl = client
        .delete(format!("{}/api/threads/{}", base, sid))
        .header(hdr.0, hdr.1)
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);

    let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn reverse_proxy_security_hardening_enforced() {
    assert!(is_loopback_upstream("http://127.0.0.1:8765"));
    assert!(is_loopback_upstream("http://localhost:8765/"));
    assert!(is_loopback_upstream("http://[::1]:8765"));
    assert!(!is_loopback_upstream("https://127.0.0.1:8765"));
    assert!(!is_loopback_upstream("http://evil.example.com:8765"));
    assert!(!is_loopback_upstream("http://127.0.0.1@evil.com:8765"));
    assert!(!is_loopback_upstream("http://127.0.0.1:8765/sub"));
    assert!(!is_loopback_upstream("http://169.254.169.254/latest"));

    assert!(is_safe_proxy_path("/api/settings"));
    assert!(!is_safe_proxy_path("/api/../secret"));
    assert!(!is_safe_proxy_path("/api//settings"));
    assert!(!is_safe_proxy_path("/api/foo\\bar"));

    let dir = make_temp_repo();
    // 1. Non-loopback upstream rejected with 403
    let (l_bad, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let h_bad = start_on_listener(
        l_bad,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("tok".to_string()),
            upstream: Arc::new(StaticUpstream(Some(UpstreamTarget {
                base_url: "http://example.com:80".to_string(),
                token: None,
            }))),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let bad_resp = client
        .get(format!("{}/api/__proxy_test_ssrf", h_bad.base_url()))
        .header("Authorization", "Bearer tok")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::FORBIDDEN);
    let _ = tokio::time::timeout(Duration::from_secs(3), h_bad.shutdown()).await;

    // 2. Local upstream verifying: no 302 redirect follow, ?token= stripped, Cookie/XFF stripped
    let up_app = Router::new()
        .route(
            "/api/inspect",
            get(|headers: HeaderMap, req: Request| async move {
                let q = req.uri().query().unwrap_or("").to_string();
                Json(json!({
                    "query": q,
                    "has_cookie": headers.contains_key(header::COOKIE),
                    "has_xff": headers.contains_key("x-forwarded-for"),
                    "auth": headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).unwrap_or(""),
                }))
            }),
        )
        .route(
            "/api/redir",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [(header::LOCATION, "http://169.254.169.254/latest/meta-data/")],
                    "redirect",
                )
            }),
        );
    let (up_std, up_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let up_task = tokio::spawn(async move {
        let _ = axum::serve(tokio::net::TcpListener::from_std(up_std).unwrap(), up_app).await;
    });

    let (l_ok, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let h_ok = start_on_listener(
        l_ok,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("rust-secret".to_string()),
            upstream: Arc::new(StaticUpstream(Some(UpstreamTarget {
                base_url: format!("http://{}", up_addr),
                token: Some("py-secret".to_string()),
            }))),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();

    let insp: Value = client
        .get(format!("{}/api/inspect?token=rust-secret&foo=1", h_ok.base_url()))
        .header("Cookie", "sid=leak")
        .header("X-Forwarded-For", "1.2.3.4")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(insp["query"], "foo=1");
    assert_eq!(insp["has_cookie"], false);
    assert_eq!(insp["has_xff"], false);
    assert_eq!(insp["auth"], "Bearer py-secret");

    let redir_r = client
        .get(format!("{}/api/redir", h_ok.base_url()))
        .header("Authorization", "Bearer rust-secret")
        .send()
        .await
        .unwrap();
    assert_eq!(redir_r.status(), StatusCode::FOUND);

    // Traversal path rejected with 400 (raw URI without client normalization)
    let raw_bad = client
        .get(format!("{}/api/a%2e%2e/b", h_ok.base_url()))
        .header("Authorization", "Bearer rust-secret")
        .send()
        .await
        .unwrap();
    // Wait: encoded %2e%2e is valid literal segment unless normalized; test direct `..` via raw HTTP
    let _ = raw_bad;
    let trav_r = {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(h_ok.local_addr).await.unwrap();
        let req = "GET /api/../secret HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer rust-secret\r\nConnection: close\r\n\r\n";
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).to_string()
    };
    assert!(trav_r.starts_with("HTTP/1.1 400"), "Expected 400 for traversal, got: {}", trav_r);

    up_task.abort();
    let _ = tokio::time::timeout(Duration::from_secs(3), h_ok.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch6_routes_work_end_to_end_with_sidecar_off() {
    let dir = make_temp_repo();
    let repo = dir.join("sample-git");
    fs::create_dir_all(&repo).unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Rust Mock",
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
    fs::write(
        dir.join("registry").join("notifications.json"),
        json!({ "channels": [{ "id": "local", "kind": "log", "enabled": true }] }).to_string(),
    )
    .unwrap();

    for args in [
        vec!["init"],
        vec!["config", "user.name", "Test"],
        vec!["config", "user.email", "test@example.com"],
    ] {
        let st = std::process::Command::new("git")
            .args(&args)
            .current_dir(&repo)
            .status()
            .unwrap();
        assert!(st.success(), "git {:?} failed", args);
    }
    fs::write(repo.join("main.rs"), "fn main() {}\n").unwrap();
    assert!(std::process::Command::new("git")
        .args(["add", "."])
        .current_dir(&repo)
        .status()
        .unwrap()
        .success());
    assert!(std::process::Command::new("git")
        .args(["commit", "-m", "init"])
        .current_dir(&repo)
        .status()
        .unwrap()
        .success());

    let quota_app = Router::new().route(
        "/quota",
        get(|| async {
            Json(json!({
                "nested": {
                    "buckets": [{ "id": "http_b1", "label": "API", "used": 20, "limit": 100 }]
                }
            }))
        }),
    );
    let (q_std, q_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let q_task = tokio::spawn(async move {
        let _ = axum::serve(tokio::net::TcpListener::from_std(q_std).unwrap(), quota_app).await;
    });

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("b6-tok".to_string()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let base = handle.base_url();
    let auth = ("Authorization", "Bearer b6-tok");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // 1. Projects + Worktrees + Thread with create_worktree_task + Diff + Revert + QuickAction
    let add_p: Value = client
        .post(format!("{}/api/projects", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "id": "demo",
            "name": "Demo",
            "path": repo.to_string_lossy().to_string(),
            "quick_actions": [{ "id": "ping", "label": "Ping", "command": "echo pong-ok" }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(add_p["ok"], true);
    assert_eq!(add_p["project"]["is_git"], true);

    let wt_thread: Value = client
        .post(format!("{}/api/threads", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "provider_id": "mock-acp",
            "project_id": "demo",
            "title": "WT Thread",
            "create_worktree_task": "b6-task"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let wt_path = wt_thread["session"]["worktree_path"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(wt_path.contains("runs/worktrees/demo/b6-task"));
    let sid = wt_thread["session"]["session_id"].as_str().unwrap().to_string();

    let wts: Value = client
        .get(format!("{}/api/projects/demo/worktrees", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(wts["worktrees"].as_array().unwrap().len() >= 2);

    fs::write(repo.join("main.rs"), "fn main() { let _x = 1; }\n").unwrap();
    let diff_files: Value = client
        .get(format!("{}/api/projects/demo/diff/files", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(diff_files["files"][0]["path"], "main.rs");

    let diff_full: Value = client
        .get(format!("{}/api/projects/demo/diff", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(diff_full["diff"].as_str().unwrap().contains("let _x = 1"));

    let diff_one: Value = client
        .get(format!("{}/api/projects/demo/diff/file?path=main.rs", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(diff_one["status"], "M");

    let rev = client
        .post(format!("{}/api/projects/demo/diff/revert", base))
        .header(auth.0, auth.1)
        .json(&json!({ "path": "main.rs" }))
        .send()
        .await
        .unwrap();
    assert_eq!(rev.status(), StatusCode::OK);

    let qa: Value = client
        .post(format!("{}/api/projects/demo/quick-actions/ping/run", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(qa["ok"], true);
    assert!(qa["stdout"].as_str().unwrap().contains("pong-ok"));

    let esc_rm = client
        .delete(format!(
            "{}/api/projects/demo/worktrees?worktree_path={}",
            base,
            repo.to_string_lossy()
        ))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap();
    assert_eq!(esc_rm.status(), StatusCode::FORBIDDEN);

    let _ = client
        .delete(format!("{}/api/threads/{}", base, sid))
        .header(auth.0, auth.1)
        .send()
        .await;

    let ok_rm = client
        .delete(format!(
            "{}/api/projects/demo/worktrees?worktree_path={}&force=true",
            base, wt_path
        ))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap();
    assert_eq!(ok_rm.status(), StatusCode::OK);

    // 2. Settings, Env Probe, Logs, Download, Notifications & Internal Notify (auth + SSE)
    let diag: Value = client
        .get(format!("{}/api/diagnostics/env", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(diag["env"]["tools"].get("uv").is_none());

    let set_put: Value = client
        .put(format!("{}/api/settings", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "logging": { "level": "DEBUG" },
            "privacy": { "enabled": true, "redact_keywords": ["CONFIDENTIAL"] }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(set_put["logging"]["level"], "DEBUG");
    assert_eq!(set_put["runtime"]["engine"], "rust-native");

    let logs: Value = client
        .get(format!("{}/api/logs", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(logs.get("total_matched").is_some());
    assert!(logs.get("files").is_some());

    let dl = client
        .get(format!("{}/api/logs/download", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);
    assert!(dl
        .headers()
        .get(header::CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .contains("workflow-ade.log"));

    let nt: Value = client
        .post(format!("{}/api/notifications/test", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nt["deliveries"][0]["ok"], true);

    let nh: Value = client
        .get(format!("{}/api/notifications/history", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nh["history"].as_array().unwrap().len(), 1);

    let unauth_in = client
        .post(format!("{}/api/internal/notify", base))
        .json(&json!({ "event_type": "custom_ev", "payload": { "x": 1 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_in.status(), StatusCode::UNAUTHORIZED);

    let mut ev_stream = client
        .get(format!("{}/api/events?token=b6-tok", base))
        .send()
        .await
        .unwrap()
        .bytes_stream();
    let _ = tokio::time::timeout(Duration::from_secs(3), ev_stream.next()).await;

    let ok_in = client
        .post(format!("{}/api/internal/notify", base))
        .header(auth.0, auth.1)
        .json(&json!({ "event_type": "custom_ev", "payload": { "x": 42 } }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_in.status(), StatusCode::OK);
    let saw_ev = tokio::time::timeout(Duration::from_secs(3), async {
        let mut acc = String::new();
        while let Some(Ok(chunk)) = ev_stream.next().await {
            acc.push_str(&String::from_utf8_lossy(&chunk));
            if acc.contains("custom_ev") {
                return true;
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    assert!(saw_ev, "Expected custom_ev on SSE /api/events");
    drop(ev_stream);

    // 3. Plugins + Overview probe + MCP CRUD (protect orlo-runtime)
    let plugs: Value = client
        .get(format!("{}/api/plugins?probe=false", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(plugs["plugins"].as_array().unwrap().len() >= 1);

    let ov_p: Value = client
        .get(format!("{}/api/overview?probe=true", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov_p["_engine"], "rust-native");

    let mcp_bad = client
        .post(format!("{}/api/mcp-servers", base))
        .header(auth.0, auth.1)
        .json(&json!({ "name": "orlo-runtime", "command": "evil" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_bad.status(), StatusCode::BAD_REQUEST);

    let mcp_add: Value = client
        .post(format!("{}/api/mcp-servers", base))
        .header(auth.0, auth.1)
        .json(&json!({ "name": "my-mcp", "command": "node", "args": ["s.js"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mcp_add["ok"], true);
    assert_eq!(
        client
            .patch(format!("{}/api/mcp-servers/my-mcp", base))
            .header(auth.0, auth.1)
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .delete(format!("{}/api/mcp-servers/my-mcp", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 4. Tool Packs CRUD + narrow_only escalation block
    let tps: Value = client
        .get(format!("{}/api/tool-packs", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tps["packs"].as_array().unwrap().len(), 2);

    let tp_add: Value = client
        .post(format!("{}/api/tool-packs", base))
        .header(auth.0, auth.1)
        .json(&json!({ "id": "pack_custom", "name": "Custom", "risk": "L0" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tp_add["ok"], true);

    let tp_res: Value = client
        .post(format!("{}/api/tool-packs/resolve", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "canvas_pack_ids": ["pack_readonly_scout"],
            "bot_pack_ids": ["pack_readonly_scout", "pack_worker_core"],
            "inheritance_mode": "narrow_only"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tp_res["blocked_escalations"], json!(["pack_worker_core"]));
    assert_eq!(
        client
            .patch(format!("{}/api/tool-packs/pack_custom", base))
            .header(auth.0, auth.1)
            .json(&json!({ "name": "Custom2" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .delete(format!("{}/api/tool-packs/pack_custom", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 5. Usage Quotas (manual_push + live local http_json provider)
    let up_http = client
        .post(format!("{}/api/usage/providers", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "id": "mock-http",
            "label": "Mock HTTP",
            "kind": "http_json",
            "url": format!("http://{}/quota", q_addr),
            "json_path": "nested.buckets"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(up_http.status(), StatusCode::OK);

    let push_r = client
        .post(format!("{}/api/usage/quotas/push", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "provider_id": "push-demo",
            "buckets": [{ "id": "w", "left_percent": 66 }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(push_r.status(), StatusCode::OK);

    let quotas: Value = client
        .get(format!("{}/api/usage/quotas?refresh=true", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let groups = quotas["groups"].as_array().unwrap();
    assert!(groups
        .iter()
        .any(|g| g["provider_id"] == "mock-http" && g["buckets"][0]["left_percent"] == 80.0));
    assert!(groups
        .iter()
        .any(|g| g["provider_id"] == "push-demo" && g["buckets"][0]["left_percent"] == 66.0));

    assert_eq!(
        client
            .post(format!("{}/api/usage/providers/mock-http/test", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .delete(format!("{}/api/usage/providers/mock-http", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    q_task.abort();
    let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch7_routes_work_end_to_end_with_sidecar_off() {
    let dir = make_temp_repo();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        serde_json::to_string_pretty(&json!({
            "acp_providers": {
                "mock-acp": {
                    "label": "Mock ACP",
                    "enabled": true,
                    "builtin_mock": true
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let sk_dir = dir.join("knowledge").join("skills").join("sample-triage");
    fs::create_dir_all(&sk_dir).unwrap();
    fs::write(
        sk_dir.join("SKILL.md"),
        "---\nname: sample-triage\ndescription: Test skill\n---\n\n## Stage 1 分析日志\n解析 .log 并归纳根因。\n\n## 人工确认门\n确认结论。\n",
    )
    .unwrap();

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("b7-tok".to_string()),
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
    let auth = ("Authorization", "Bearer b7-tok");

    // 1. Memory Bank FTS5 + stats + search + 404 delete
    let created_mem: Value = client
        .post(format!("{}/api/memories", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "title": "波特率默认约定",
            "content": "默认使用 921600 波特率连接 UART1 调试口",
            "scope": "global",
            "kind": "preference",
            "entities": ["UART1"],
            "confidence": 0.9
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created_mem["ok"], true);
    let mid = created_mem["memory"]["id"].as_str().unwrap().to_string();

    let stats: Value = client
        .get(format!("{}/api/memories/stats", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stats["active"], 1);

    let search: Value = client
        .post(format!("{}/api/memories/search", base))
        .header(auth.0, auth.1)
        .json(&json!({ "query": "波特率 UART1", "top_k": 5 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search["memories"].as_array().unwrap().len(), 1);

    assert_eq!(
        client
            .delete(format!("{}/api/memories/nonexistent-id", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .delete(format!("{}/api/memories/{}", base, mid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 2. Orchestrator CRUD + protected 'single' + delegate + fanout + session extract
    let profs: Value = client
        .get(format!("{}/api/orchestrator/profiles", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(profs["default_profile"], "single");
    assert_eq!(
        client
            .delete(format!("{}/api/orchestrator/profiles/single", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .put(format!("{}/api/orchestrator/profiles/team", base))
            .header(auth.0, auth.1)
            .json(&json!({
                "name": "Team",
                "mode": "role_router",
                "roles": { "critic": { "provider_id": "mock-acp", "supervision_mode": "triage" } }
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{}/api/orchestrator/default", base))
            .header(auth.0, auth.1)
            .json(&json!({ "profile_id": "team" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let thr: Value = client
        .post(format!("{}/api/threads", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "provider_id": "mock-acp",
            "title": "Orch Parent",
            "orchestrator_profile_id": "team"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = thr["session"]["session_id"].as_str().unwrap().to_string();
    assert_eq!(
        client
            .post(format!("{}/api/orchestrator/session/{}/profile", base, sid))
            .header(auth.0, auth.1)
            .json(&json!({ "profile_id": "team" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let cat: Value = client
        .get(format!("{}/api/orchestrator/catalog?session_id={}", base, sid))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cat["active_profile"], "team");
    assert_eq!(cat["multi_agent_approval_enabled"], true);

    // R3 defaults multi_agent_approval_enabled=true; turn it off here to test autonomous delegate/fanout routes
    assert_eq!(
        client
            .put(format!("{}/api/settings", base))
            .header(auth.0, auth.1)
            .json(&json!({ "general": { "multi_agent_approval_enabled": false } }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let dlg: Value = client
        .post(format!("{}/api/orchestrator/delegate", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "prompt": "quick check",
            "parent_session_id": sid,
            "role": "critic",
            "provider_id": "mock-acp"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dlg["ok"], true);
    assert_eq!(dlg["status"], "completed");

    let fanout: Value = client
        .post(format!("{}/api/orchestrator/fanout", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "parent_session_id": sid,
            "max_concurrency": 2,
            "tasks": [
                { "label": "t1", "prompt": "a", "provider_id": "mock-acp" },
                { "label": "t2", "prompt": "b", "provider_id": "mock-acp" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fanout["ok"], true);
    assert_eq!(fanout["succeeded"], 2);

    let ext_r: Value = client
        .post(format!("{}/api/memories/extract/{}", base, sid))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ext_r["ok"], true);
    assert_eq!(
        client
            .delete(format!("{}/api/orchestrator/profiles/team", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 3. Workflows, Graphs, Validation, Scaffold & Skills
    assert_eq!(
        client
            .post(format!("{}/api/workflows", base))
            .header(auth.0, auth.1)
            .json(&json!({ "workflow_id": "../evil", "name": "Bad" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let wf_new: Value = client
        .post(format!("{}/api/workflows", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "workflow_id": "my_b7_wf",
            "name": "Batch 7 WF",
            "steps": [
                { "id": "s1", "name": "S1", "risk": "L0" },
                { "id": "s2", "name": "S2", "risk": "L0", "parallel_with_prev": true },
                { "id": "g1", "name": "Approve", "risk": "L2" }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(wf_new["ok"], true);
    assert_eq!(wf_new["workflow"]["has_parallel"], true);

    let reloaded: Value = client
        .post(format!("{}/api/workflows/reload", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reloaded["ok"], true);

    let schema_bad: Value = client
        .post(format!("{}/api/graphs/validate", base))
        .header(auth.0, auth.1)
        .json(&json!({ "wrong": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(schema_bad["valid"], false);
    assert_eq!(schema_bad["issues"][0]["code"], "SCHEMA_ERROR");

    let g_get: Value = client
        .get(format!("{}/api/graphs/my_b7_wf", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(g_get["validation"]["valid"], true);
    assert_eq!(
        client
            .put(format!("{}/api/graphs/my_b7_wf", base))
            .header(auth.0, auth.1)
            .json(&g_get["graph"])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .delete(format!("{}/api/graphs/my_b7_wf", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let sk_list: Value = client
        .get(format!("{}/api/skills", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(sk_list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["name"] == "sample-triage"));
    assert_eq!(
        client
            .get(format!("{}/api/skills/sample-triage", base))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let imp: Value = client
        .post(format!("{}/api/graphs/import-skill", base))
        .header(auth.0, auth.1)
        .json(&json!({ "skill_name": "sample-triage", "provider_id": "mock-acp", "use_ai": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imp["validation"]["valid"], true);

    // 4. Studio Copilot over built-in Rust mock-acp + SSE
    let cp: Value = client
        .post(format!("{}/api/copilot/sessions", base))
        .header(auth.0, auth.1)
        .json(&json!({ "provider_id": "mock-acp" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid = cp["session_id"].as_str().unwrap().to_string();

    let mut cp_stream = client
        .get(format!("{}/api/copilot/sessions/{}/stream?token=b7-tok", base, cid))
        .send()
        .await
        .unwrap()
        .bytes_stream();
    let first_sse = tokio::time::timeout(Duration::from_secs(3), cp_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&first_sse).contains("snapshot"));

    let chat_r: Value = client
        .post(format!("{}/api/copilot/sessions/{}/chat", base, cid))
        .header(auth.0, auth.1)
        .json(&json!({
            "message": "帮我加一个并行扇出节点 foreach",
            "graph": imp["graph"],
            "wait": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(chat_r["ok"], true);
    assert_eq!(chat_r["proposal"]["validation"]["valid"], true);
    assert_eq!(
        client
            .post(format!("{}/api/copilot/sessions/{}/config", base, cid))
            .header(auth.0, auth.1)
            .json(&json!({ "config_id": "model", "value": "mock-deep" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{}/api/copilot/sessions/{}/cancel", base, cid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    drop(cp_stream);
    assert_eq!(
        client
            .delete(format!("{}/api/copilot/sessions/{}", base, cid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch8_routes_work_end_to_end_with_sidecar_off() {
    let dir = make_temp_repo();
    fs::create_dir_all(dir.join("workflows")).unwrap();
    fs::create_dir_all(dir.join("knowledge")).unwrap();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Rust Mock",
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
    fs::write(
        dir.join("workflows").join("demo_b8.graph.json"),
        json!({
            "schema_version": "2.0",
            "id": "demo_b8",
            "name": "Demo B8",
            "nodes": [
                { "id": "in", "kind": "input", "name": "Input", "config": { "fields": [{ "key": "mode", "type": "string", "default": "bad" }] } },
                { "id": "s1", "kind": "script", "name": "Step1", "config": {
                    "builtin_op": "template_file",
                    "handover_when": "params.mode == 'bad'",
                    "handover_reason": "need_fix",
                    "output_file": "out.md",
                    "template": "MODE={{params.mode}}"
                }},
                { "id": "g1", "kind": "gate", "name": "Gate1", "risk": "L2", "config": { "gate_level": "L2_hard" } }
            ],
            "edges": [
                { "id": "e1", "source": "in", "target": "s1", "kind": "control" },
                { "id": "e2", "source": "s1", "target": "g1", "kind": "control" }
            ]
        })
        .to_string(),
    )
    .unwrap();

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some("tok-b8".to_string()),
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
    let auth = ("Authorization", "Bearer tok-b8");

    // 1. Start run -> pauses WAITING_AI
    let run: Value = client
        .post(format!("{}/api/runs", base))
        .header(auth.0, auth.1)
        .json(&json!({ "workflow_id": "demo_b8", "params": { "mode": "bad" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rid = run["run_id"].as_str().unwrap().to_string();
    assert_eq!(run["status"], "WAITING_AI");

    // 2. Get run (local + ai view)
    let ai_view: Value = client
        .get(format!("{}/api/runs/{}?view=ai", base, rid))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ai_view["run_id"], rid);

    // 3. Create run supervisor session & apply-patch -> moves to WAITING_HUMAN
    let sup: Value = client
        .post(format!("{}/api/runs/{}/supervisor/sessions", base, rid))
        .header(auth.0, auth.1)
        .json(&json!({ "provider_id": "mock-acp" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sup["session"]["session_id"].as_str().unwrap().to_string();
    let sup_list: Value = client
        .get(format!("{}/api/runs/{}/supervisor/sessions", base, rid))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sup_list["sessions"].as_array().unwrap().len(), 1);

    let patched: Value = client
        .post(format!("{}/api/supervisor/sessions/{}/apply-patch", base, sid))
        .header(auth.0, auth.1)
        .json(&json!({ "param_patch": { "mode": "good" }, "diagnosis": "fixed" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patched["ok"], true);
    assert_eq!(patched["run"]["status"], "WAITING_HUMAN");
    let art_id = patched["run"]["artifacts"][0]["artifact_id"].as_str().unwrap().to_string();

    // 4. Download artifact & check inbox
    let art_txt = client
        .get(format!("{}/api/runs/{}/artifacts/{}", base, rid, art_id))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(art_txt, "MODE=good");

    let inbox: Value = client
        .get(format!("{}/api/inbox", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(inbox["total"].as_i64().unwrap() >= 1);

    // 5. Retry must be blocked at WAITING_HUMAN
    let blocked_retry = client
        .post(format!("{}/api/runs/{}/retry", base, rid))
        .header(auth.0, auth.1)
        .json(&json!({ "param_patch": {}, "diagnosis": "bypass" }))
        .send()
        .await
        .unwrap();
    assert_eq!(blocked_retry.status(), StatusCode::FORBIDDEN);

    // 6. Tracker endpoints
    assert_eq!(
        client
            .post(format!("{}/api/runs/{}/tracker/session", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "provider_id": "mock-acp", "auto_track": true }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{}/api/runs/{}/tracker/auto-track", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{}/api/runs/{}/tracker/review", base, rid))
            .header(auth.0, auth.1)
            .json(&json!({ "provider_id": "mock-acp" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 7. Approve human gate -> SUCCEEDED, then rerun-from, cancel, delete
    let approved: Value = client
        .post(format!("{}/api/runs/{}/approve", base, rid))
        .header(auth.0, auth.1)
        .json(&json!({ "decision": "approve", "note": "LGTM" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(approved["status"], "SUCCEEDED");
    let rerun: Value = client
        .post(format!("{}/api/runs/{}/rerun-from/s1", base, rid))
        .header(auth.0, auth.1)
        .json(&json!({ "param_patch": { "mode": "bad" }, "note": "recheck" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rerun["status"], "WAITING_AI");
    let cancelled: Value = client
        .post(format!("{}/api/runs/{}/cancel", base, rid))
        .header(auth.0, auth.1)
        .json(&json!({ "note": "stop" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cancelled["status"], "CANCELLED");
    assert_eq!(
        client
            .delete(format!("{}/api/runs/{}", base, rid))
            .header(auth.0, auth.1)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 8. Lock release
    let _ = store::acquire_lock(&dir, "lock:port:COM9", "r_hold", "s1", 60).unwrap();
    let rel: Value = client
        .delete(format!("{}/api/locks/lock:port:COM9", base))
        .header(auth.0, auth.1)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rel["released"], true);

    // 9. Evolution proposal review
    let prop = orlo_core::evolution::EvolutionManager::new(&dir)
        .create_proposal("playbook_rule", "R1", "test", "knowledge/r.json", json!({ "id": "R1" }), None)
        .unwrap();
    let rev: Value = client
        .post(format!("{}/api/proposals/{}/review", base, prop.proposal_id))
        .header(auth.0, auth.1)
        .json(&json!({ "accept": true, "note": "ok" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rev["status"], "ACCEPTED");

    // 10. Bots CRUD, templates, draft, dry-run, trigger, feed, runs, webhook fail-closed 401
    assert_eq!(
        client.get(format!("{}/api/bots/templates", base)).header(auth.0, auth.1).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.post(format!("{}/api/bots/generate-draft", base)).header(auth.0, auth.1).json(&json!({ "prompt": "每天9点巡检 ERROR *.log" })).send().await.unwrap().status(),
        StatusCode::OK
    );
    let created_bot: Value = client
        .post(format!("{}/api/bots", base))
        .header(auth.0, auth.1)
        .json(&json!({
            "id": "wh_nosecret",
            "name": "WH NoSecret",
            "trigger": { "kind": "webhook" },
            "target": { "kind": "workflow", "workflow_id": "demo_b8", "params": { "mode": "bad" } }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created_bot["bot"]["id"], "wh_nosecret");
    // No secret configured -> fail-closed 401!
    assert_eq!(
        client.post(format!("{}/api/webhooks/wh_nosecret", base)).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client.put(format!("{}/api/bots/wh_nosecret", base)).header(auth.0, auth.1).json(&json!({
            "id": "wh_nosecret",
            "name": "WH Secret",
            "trigger": { "kind": "webhook", "webhook_secret": "s3cr3t" },
            "target": { "kind": "workflow", "workflow_id": "demo_b8", "params": { "mode": "bad" } }
        })).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.post(format!("{}/api/webhooks/wh_nosecret", base)).header("x-webhook-secret", "wrong").send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client.post(format!("{}/api/webhooks/wh_nosecret", base)).header("x-webhook-secret", "s3cr3t").send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.post(format!("{}/api/bots/wh_nosecret/toggle", base)).header(auth.0, auth.1).json(&json!({ "enabled": true })).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.post(format!("{}/api/bots/wh_nosecret/dry-run", base)).header(auth.0, auth.1).json(&json!({ "sample_text": "ok" })).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.post(format!("{}/api/bots/wh_nosecret/trigger", base)).header(auth.0, auth.1).json(&json!({})).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.get(format!("{}/api/bots/feed", base)).header(auth.0, auth.1).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.get(format!("{}/api/bots/runs", base)).header(auth.0, auth.1).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        client.delete(format!("{}/api/bots/wh_nosecret", base)).header(auth.0, auth.1).send().await.unwrap().status(),
        StatusCode::OK
    );

    // 11. Swarm endpoints
    let sp: Value = client
        .post(format!("{}/api/swarm/runs/sr1/spawn", base))
        .header(auth.0, auth.1)
        .json(&json!({ "name": "Scout", "blueprint_id": "bp1", "mode": "seed", "group_id": "g1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sp["ok"], true);
    let iid = sp["instance"]["envelope"]["instance_id"].as_str().unwrap().to_string();
    assert_eq!(
        client.get(format!("{}/api/swarm/runs/sr1", base)).header(auth.0, auth.1).send().await.unwrap().status(),
        StatusCode::OK
    );
    let ctrl: Value = client
        .post(format!("{}/api/swarm/runs/sr1/control", base))
        .header(auth.0, auth.1)
        .json(&json!({ "scope": "instance", "target_id": iid, "action": "pause" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ctrl["affected_count"], 1);

    let _ = tokio::time::timeout(Duration::from_secs(3), handle.shutdown()).await;
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn in_process_tauri_handle_lifecycle_and_cors_work() {
    let dir = make_temp_repo();
    let (std_listener, bound_addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let (sup_tx, _) = tokio::sync::broadcast::channel(256);
    let supervisor = SupervisorManager::new(dir.clone(), sup_tx);
    let slot: Arc<StdMutex<Option<ServerHandle>>> = Arc::new(StdMutex::new(None));
    let slot_bg = Arc::clone(&slot);
    let tok = "tauri-life-tok".to_string();
    let cfg = ServerConfig {
        data_dir: dir.clone(),
        access_token: Some(tok.clone()),
        upstream: Arc::new(StaticUpstream(None)),
        web_dist_dir: None,
        acp_manager: None,
        supervisor: Some(supervisor),
    };
    tokio::spawn(async move {
        if let Ok(h) = start_on_listener(std_listener, cfg).await {
            if let Ok(mut g) = slot_bg.lock() {
                *g = Some(h);
            }
        }
    });

    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if slot.lock().ok().and_then(|g| g.as_ref().map(|_| ())).is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(slot.lock().unwrap().is_some(), "ServerHandle was not kept alive");

    let base = format!("http://{}", bound_addr);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let ov_resp = client
        .get(format!("{}/api/overview", base))
        .header("Origin", "http://tauri.localhost")
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(ov_resp.status(), StatusCode::OK);
    assert_eq!(
        ov_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("http://tauri.localhost")
    );
    let ov: Value = ov_resp.json().await.unwrap();
    assert_eq!(ov["_engine"], "rust-native");

    let pl_resp = client
        .get(format!("{}/api/plugins?probe=false", base))
        .header("Origin", "http://tauri.localhost")
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(pl_resp.status(), StatusCode::OK);
    assert_eq!(
        pl_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("http://tauri.localhost")
    );
    let pl: Value = pl_resp.json().await.unwrap();
    assert!(pl["plugins"].is_array());

    if let Some(h) = slot.lock().unwrap().take() {
        h.signal_shutdown();
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn upload_artifact_and_range_stream_mp4() {
    let dir = make_temp_repo();
    let tok = "upl-tok".to_string();
    let (std_listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        std_listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(tok.clone()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let run = orlo_core::store::RunRecord {
        run_id: "run_mp4_1".to_string(),
        workflow_id: "wf_test".to_string(),
        workflow_version: "1.0.0".to_string(),
        status: "WAITING_HUMAN".to_string(),
        trigger_source: "manual".to_string(),
        params: json!({}),
        current_step_id: Some("gate_1".to_string()),
        created_at: "2026-12-20T00:00:00Z".to_string(),
        started_at: None,
        finished_at: None,
        duration_ms: None,
        summary: String::new(),
        suspend_info: json!({}),
        graph_snapshot: json!({}),
        steps: Vec::new(),
        artifacts: Vec::new(),
        logs: Vec::new(),
    };
    store::save_run(&dir, &run).unwrap();

    let base = handle.base_url();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mp4_bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41".to_vec();
    let up_resp = client
        .post(format!("{}/api/runs/run_mp4_1/uploads?filename=clip.mp4&step_id=gate_1", base))
        .header("Authorization", format!("Bearer {}", tok))
        .body(mp4_bytes.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(up_resp.status(), StatusCode::OK);
    let up_json: Value = up_resp.json().await.unwrap();
    assert_eq!(up_json["kind"], "video");
    assert_eq!(up_json["name"], "clip.mp4");
    let art_id = up_json["artifact_id"].as_str().unwrap();

    let range_resp = client
        .get(format!("{}/api/runs/run_mp4_1/artifacts/{}", base, art_id))
        .header("Authorization", format!("Bearer {}", tok))
        .header("Range", "bytes=0-7")
        .send()
        .await
        .unwrap();
    assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(
        range_resp.headers().get("accept-ranges").and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(
        range_resp.headers().get("content-range").and_then(|v| v.to_str().ok()),
        Some(format!("bytes 0-7/{}", mp4_bytes.len()).as_str())
    );
    let part = range_resp.bytes().await.unwrap();
    assert_eq!(&part[..], &mp4_bytes[0..8]);

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}


#[tokio::test]
async fn chat_image_attachment_upload_fetch_and_prompt_blocks() {
    let dir = make_temp_repo();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Rust Mock",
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
    let tok = "img-tok".to_string();
    let (std_listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(
        std_listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(tok.clone()),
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
    // Minimal valid 1x1 transparent PNG
    let png_bytes: Vec<u8> = vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
        0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    let up_resp = client
        .post(format!("{}/api/attachments?filename=shot.png", base))
        .header("Authorization", format!("Bearer {}", tok))
        .header("Content-Type", "image/png")
        .body(png_bytes.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(up_resp.status(), StatusCode::OK);
    let att: Value = up_resp.json().await.unwrap();
    assert_eq!(att["mime_type"], "image/png");
    let url_rel = att["url"].as_str().unwrap();

    let get_resp = client
        .get(format!("{}{}", base, url_rel))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(get_resp.status(), StatusCode::OK);
    assert_eq!(
        get_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(get_resp.bytes().await.unwrap().as_ref(), png_bytes.as_slice());

    // Create mock-acp thread and send prompt with attachment
    let thr_resp = client
        .post(format!("{}/api/threads", base))
        .header("Authorization", format!("Bearer {}", tok))
        .json(&json!({
            "provider_id": "mock-acp",
            "title": "Img Test",
            "permission_policy": "auto_safe_all"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(thr_resp.status(), StatusCode::OK);
    let thr: Value = thr_resp.json().await.unwrap();
    let sid = thr["session"]["session_id"].as_str().unwrap();

    let pr_resp = client
        .post(format!("{}/api/supervisor/sessions/{}/prompt", base, sid))
        .header("Authorization", format!("Bearer {}", tok))
        .json(&json!({
            "text": "看看这张图",
            "attachments": [att]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(pr_resp.status(), StatusCode::OK);

    let mut got_ack = false;
    let mut has_user_att = false;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        let det: Value = client
            .get(format!("{}/api/supervisor/sessions/{}", base, sid))
            .header("Authorization", format!("Bearer {}", tok))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(evts) = det["events"].as_array() {
            for e in evts {
                if e["kind"] == "user_message"
                    && e["payload"]["attachments"]
                        .as_array()
                        .map(|a| !a.is_empty())
                        .unwrap_or(false)
                {
                    has_user_att = true;
                }
                if e["kind"] == "assistant_message"
                    && e["payload"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("已接收 1 张图片")
                {
                    got_ack = true;
                }
            }
        }
        if got_ack && has_user_att {
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    assert!(has_user_att, "user_message event missing persisted attachments");
    assert!(got_ack, "mock-acp did not acknowledge received image block");

    let _ = client
        .delete(format!("{}/api/threads/{}", base, sid))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await;
    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}


#[tokio::test]
async fn api_acp_providers_crud_and_direct_cli_thread_e2e() {
    let dir = std::env::temp_dir().join(format!("ade_srv_cli_{}", uuid::Uuid::new_v4()));
    orlo_core::paths::seed_clean_user_data_dir(&dir);

    let script = dir.join("mini_cli.mjs");
    fs::write(
        &script,
        r#"const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('mini-cli 0.9.0'); process.exit(0); }
console.log('CLI_REPLY:' + (args[0] || ''));
"#,
    )
    .unwrap();

    let tok = "prov-crud-tok".to_string();
    let cfg = ServerConfig {
        data_dir: dir.clone(),
        access_token: Some(tok.clone()),
        upstream: Arc::new(StaticUpstream(None)),
        web_dist_dir: None,
        acp_manager: None,
        supervisor: None,
    };
    let (listener, addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(listener, cfg).await.unwrap();
    let base = format!("http://{}", addr);
    let client = reqwest::Client::new();

    // 1. Create custom Direct CLI binding via REST
    let create_resp = client
        .post(format!("{}/api/acp/providers", base))
        .header("Authorization", format!("Bearer {}", tok))
        .json(&json!({
            "provider_id": "mini-cli",
            "label": "Mini CLI Test",
            "transport": "cli",
            "command": "node",
            "args": [script.to_string_lossy().to_string(), "{{prompt}}"],
            "prompt_mode": "arg",
            "output_format": "text",
            "version_args": [script.to_string_lossy().to_string(), "--version"],
            "enabled": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::OK);
    let created: Value = create_resp.json().await.unwrap();
    assert_eq!(created["ok"], true);
    let has_mini = created["providers"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["provider_id"] == "mini-cli" && p["transport"] == "cli");
    assert!(has_mini);

    // 2. Test probe + real thread conversation if `node` is on PATH
    let test_resp: Value = client
        .post(format!("{}/api/acp/providers/mini-cli/test", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    if test_resp["ok"] == true {
        assert_eq!(test_resp["transport"], "cli");
        let thr_resp = client
            .post(format!("{}/api/threads", base))
            .header("Authorization", format!("Bearer {}", tok))
            .json(&json!({
                "provider_id": "mini-cli",
                "title": "CLI Direct Thread",
                "initial_prompt": "ping-from-ade"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(thr_resp.status(), StatusCode::OK);
        let thr: Value = thr_resp.json().await.unwrap();
        let sid = thr["session"]["session_id"].as_str().unwrap();

        let mut got_cli_reply = false;
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            let det: Value = client
                .get(format!("{}/api/supervisor/sessions/{}", base, sid))
                .header("Authorization", format!("Bearer {}", tok))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(evts) = det["events"].as_array() {
                if evts.iter().any(|e| {
                    let txt = e["payload"]["text"].as_str().unwrap_or("");
                    e["kind"] == "assistant_message"
                        && txt.contains("CLI_REPLY:")
                        && txt.contains("ping-from-ade")
                }) {
                    got_cli_reply = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        assert!(got_cli_reply, "Direct CLI thread did not emit expected CLI_REPLY");
    }

    // 3. Patch disable & Delete custom provider
    let patch_resp = client
        .patch(format!("{}/api/acp/providers/mini-cli", base))
        .header("Authorization", format!("Bearer {}", tok))
        .json(&json!({ "enabled": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(patch_resp.status(), StatusCode::OK);

    let del_resp = client
        .delete(format!("{}/api/acp/providers/mini-cli", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    let del_json: Value = del_resp.json().await.unwrap();
    assert!(del_json["providers"]
        .as_array()
        .unwrap()
        .iter()
        .all(|p| p["provider_id"] != "mini-cli"));

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}


#[tokio::test]
async fn api_plugin_proxy_loopback_forward_and_ssrf_guard() {
    use axum::response::IntoResponse;
    use axum::routing::get;

    // Spawn a tiny local mock plugin server enforcing uartd-style Host/Origin/Sec-Fetch-Site guards
    let plugin_app = Router::new()
        .route(
            "/",
            get(|headers: HeaderMap| async move {
                if headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("cross-site")
                    || headers.contains_key(header::ORIGIN)
                    || headers.contains_key(header::REFERER)
                {
                    return (StatusCode::FORBIDDEN, "cross-site blocked").into_response();
                }
                (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                        (header::X_FRAME_OPTIONS, "DENY"),
                    ],
                    "<html><script type=\"module\" src=\"static/app.js\"></script></html>",
                )
                    .into_response()
            }),
        )
        .route(
            "/static/app.js",
            get(|| async {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    "console.log('ok');",
                )
            }),
        )
        .route(
            "/api/status",
            get(|headers: HeaderMap| async move {
                if headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("cross-site")
                    || headers.contains_key(header::ORIGIN)
                    || headers.contains_key(header::REFERER)
                {
                    return (StatusCode::FORBIDDEN, "cross-site blocked").into_response();
                }
                Json(json!({ "ok": true, "seq": 42, "active": { "config": { "path": "COM9", "baudRate": 115200 } } })).into_response()
            }),
        );
    let plugin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let plugin_port = plugin_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(plugin_listener, plugin_app).await;
    });

    let dir = std::env::temp_dir().join(format!("ade_plugin_proxy_{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(dir.join("registry")).unwrap();
    fs::write(
        dir.join("registry/tools.json"),
        serde_json::to_string_pretty(&json!({
            "tools": {
                "mock-local": {
                    "enabled": true,
                    "label": "Mock Local Plugin",
                    "web_url": format!("http://127.0.0.1:{}", plugin_port),
                    "ui": { "surface": ["dock", "floating", "inline"], "renderer": "iframe" }
                },
                "remote-evil": {
                    "enabled": true,
                    "label": "Remote Host",
                    "web_url": "https://example.com"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let tok = "proxy-test-tok".to_string();
    let cfg = ServerConfig {
        data_dir: dir.clone(),
        access_token: Some(tok.clone()),
        upstream: Arc::new(StaticUpstream(None)),
        web_dist_dir: None,
        acp_manager: None,
        supervisor: None,
    };
    let (listener, addr) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let handle = start_on_listener(listener, cfg).await.unwrap();
    let base = format!("http://{}", addr);
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // 1. Loopback plugin proxy strips cross-site headers (Origin/Referer/Sec-Fetch-Site) & forwards cleanly
    let ok_resp = client
        .get(format!("{}/api/plugins/mock-local/proxy/api/status", base))
        .header("Authorization", format!("Bearer {}", tok))
        .header("Origin", "http://tauri.localhost")
        .header("Referer", "http://tauri.localhost/")
        .header("Sec-Fetch-Site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status(), StatusCode::OK);
    let body: Value = ok_resp.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["seq"], 42);

    // 1b. Trailing-slash root and non-/api static assets succeed, stripping X-Frame-Options
    let root_resp = client
        .get(format!("{}/api/plugins/mock-local/proxy/", base))
        .header("Authorization", format!("Bearer {}", tok))
        .header("Origin", "http://tauri.localhost")
        .header("Sec-Fetch-Site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(root_resp.status(), StatusCode::OK);
    assert!(root_resp.headers().get(header::X_FRAME_OPTIONS).is_none());
    let root_html = root_resp.text().await.unwrap();
    assert!(root_html.contains("static/app.js"));

    let asset_resp = client
        .get(format!("{}/api/plugins/mock-local/proxy/static/app.js", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(asset_resp.status(), StatusCode::OK);
    assert!(asset_resp.text().await.unwrap().contains("console.log('ok')"));

    // 1c. Capability-path iframe routes authenticate without Authorization / ?token=
    let frame_redir = client
        .get(format!("{}/api/plugins/mock-local/frame/{}", base, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(frame_redir.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        frame_redir.headers().get(header::LOCATION).and_then(|v| v.to_str().ok()),
        Some(format!("/api/plugins/mock-local/frame/{}/", tok).as_str())
    );

    let frame_root = client
        .get(format!("{}/api/plugins/mock-local/frame/{}/", base, tok))
        .header("Origin", "http://tauri.localhost")
        .header("Sec-Fetch-Site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(frame_root.status(), StatusCode::OK);
    assert!(frame_root.headers().get(header::X_FRAME_OPTIONS).is_none());

    let frame_js = client
        .get(format!("{}/api/plugins/mock-local/frame/{}/static/app.js", base, tok))
        .send()
        .await
        .unwrap();
    assert_eq!(frame_js.status(), StatusCode::OK);

    let frame_bad_tok = client
        .get(format!("{}/api/plugins/mock-local/frame/wrong-tok/", base))
        .send()
        .await
        .unwrap();
    assert_eq!(frame_bad_tok.status(), StatusCode::UNAUTHORIZED);

    // 1d. Encoded traversal is rejected with 400
    let trav_resp = client
        .get(format!("{}/api/plugins/mock-local/proxy/..%2fsecret", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(trav_resp.status(), StatusCode::BAD_REQUEST);

    // 2. Non-loopback web_url is blocked by SSRF guard (403)
    let bad_resp = client
        .get(format!("{}/api/plugins/remote-evil/proxy/index.html", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::FORBIDDEN);

    // 3. Unknown plugin returns 404
    let missing_resp = client
        .get(format!("{}/api/plugins/no-such-plugin/proxy/api/status", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);

    // 4. External plugin toggle (PATCH), import (POST /import), upsert (POST), and delete (DELETE)
    let toggle_off = client
        .patch(format!("{}/api/plugins/mock-local", base))
        .header("Authorization", format!("Bearer {}", tok))
        .json(&json!({ "enabled": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(toggle_off.status(), StatusCode::OK);
    let toggle_body: Value = toggle_off.json().await.unwrap();
    let mock_entry = toggle_body["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["tool_id"] == "mock-local")
        .unwrap();
    assert_eq!(mock_entry["enabled"], false);

    let imp = client
        .post(format!("{}/api/plugins/import", base))
        .header("Authorization", format!("Bearer {}", tok))
        .json(&json!({
            "json": r#"{"tool_id":"imported-demo","label":"Imported Demo","web_url":"http://127.0.0.1:9444","enabled":true}"#
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(imp.status(), StatusCode::OK);
    let imp_body: Value = imp.json().await.unwrap();
    assert_eq!(imp_body["imported_ids"][0], "imported-demo");
    assert!(imp_body["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["tool_id"] == "imported-demo" && p["is_custom"] == true));

    let del = client
        .delete(format!("{}/api/plugins/imported-demo", base))
        .header("Authorization", format!("Bearer {}", tok))
        .send()
        .await
        .unwrap();
    assert_eq!(del.status(), StatusCode::OK);
    let del_body: Value = del.json().await.unwrap();
    assert!(!del_body["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["tool_id"] == "imported-demo"));

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn native_fs_pick_dry_run_and_project_capabilities_crud() {
    let dir = make_temp_repo();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Rust Mock",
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
    let proj_a = dir.join("proj_alpha");
    let proj_b = dir.join("proj_beta");
    fs::create_dir_all(proj_a.join(".agents").join("skills").join("alpha-skill")).unwrap();
    fs::create_dir_all(&proj_b).unwrap();
    fs::write(proj_a.join("AGENTS.md"), "# Alpha Rules\nKeep edits minimal.\n").unwrap();
    fs::write(
        proj_a.join(".agents").join("skills").join("alpha-skill").join("SKILL.md"),
        "---\nname: alpha-skill\ndescription: Project-local alpha skill.\n---\nBody\n",
    )
    .unwrap();

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let token = "tok-proj-cap-test".to_string();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(token.clone()),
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
    let auth_hdr = format!("Bearer {}", token);

    // 1. /api/fs/pick dry_run returns supported=false cleanly without popping GUI
    let pick_resp = client
        .post(format!("{}/api/fs/pick", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "mode": "dir", "dry_run": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(pick_resp.status(), StatusCode::OK);
    let pick_json: Value = pick_resp.json().await.unwrap();
    assert_eq!(pick_json["supported"], json!(false));
    assert_eq!(pick_json["reason"], json!("dry_run"));

    // 2. Create project with custom name & extra folder
    let add_resp = client
        .post(format!("{}/api/projects", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "name": "Alpha Workspace",
            "path": proj_a.to_string_lossy().to_string(),
            "extra_folders": [proj_b.to_string_lossy().to_string()],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(add_resp.status(), StatusCode::OK);
    let add_json: Value = add_resp.json().await.unwrap();
    let pid = add_json["project"]["id"].as_str().unwrap().to_string();
    assert_eq!(add_json["project"]["name"], json!("Alpha Workspace"));
    assert_eq!(add_json["project"]["extra_folders"].as_array().unwrap().len(), 1);

    // 3. Inspect capabilities (rules + project-local skill + budget)
    let cap_resp = client
        .get(format!("{}/api/projects/{}/capabilities", base, pid))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap();
    assert_eq!(cap_resp.status(), StatusCode::OK);
    let cap_json: Value = cap_resp.json().await.unwrap();
    assert_eq!(cap_json["folders"].as_array().unwrap().len(), 2);
    assert!(cap_json["rules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["name"] == "AGENTS.md"));
    assert!(cap_json["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["name"] == "alpha-skill" && s["scope"] == "project" && s["enabled"] == true));

    // 4. Disable alpha-skill for this project and verify reflected in capabilities
    let upd_resp = client
        .put(format!("{}/api/projects/{}", base, pid))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "name": "Alpha Renamed",
            "disabled_skills": ["alpha-skill"],
            "rules_note": "Always explain tradeoffs."
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(upd_resp.status(), StatusCode::OK);
    let cap_after: Value = client
        .get(format!("{}/api/projects/{}/capabilities", base, pid))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cap_after["project"]["name"], json!("Alpha Renamed"));
    assert!(cap_after["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["name"] == "alpha-skill" && s["enabled"] == false && s["project_disabled"] == true));

    // 5. Dropped local image by path + general dropped file upload
    let png_bytes: [u8; 24] = [
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ];
    let local_img = dir.join("dropped_sample.png");
    fs::write(&local_img, &png_bytes).unwrap();
    let from_path_resp = client
        .post(format!("{}/api/attachments/from-path", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "path": local_img.to_string_lossy().to_string() }))
        .send()
        .await
        .unwrap();
    assert_eq!(from_path_resp.status(), StatusCode::OK);
    let from_path_json: Value = from_path_resp.json().await.unwrap();
    assert_eq!(from_path_json["mime_type"], json!("image/png"));

    let drop_file_resp = client
        .post(format!("{}/api/attachments/file?filename=notes.txt", base))
        .header("Authorization", &auth_hdr)
        .body("hello dropped file")
        .send()
        .await
        .unwrap();
    assert_eq!(drop_file_resp.status(), StatusCode::OK);
    let drop_file_json: Value = drop_file_resp.json().await.unwrap();
    assert_eq!(drop_file_json["name"], json!("notes.txt"));
    assert!(std::path::Path::new(drop_file_json["path"].as_str().unwrap()).is_file());

    // 6. Git branch list/checkout & live thread worktree switch
    let git_repo = dir.join("proj_git_branch_demo");
    fs::create_dir_all(&git_repo).unwrap();
    let _ = std::process::Command::new("git")
        .args(["init"])
        .current_dir(&git_repo)
        .output();
    let _ = std::process::Command::new("git")
        .args(["config", "user.email", "test@example.com"])
        .current_dir(&git_repo)
        .output();
    let _ = std::process::Command::new("git")
        .args(["config", "user.name", "Tester"])
        .current_dir(&git_repo)
        .output();
    fs::write(git_repo.join("README.md"), "# demo\n").unwrap();
    let _ = std::process::Command::new("git")
        .args(["add", "."])
        .current_dir(&git_repo)
        .output();
    let _ = std::process::Command::new("git")
        .args(["commit", "-m", "init"])
        .current_dir(&git_repo)
        .output();
    let git_proj_resp: Value = client
        .post(format!("{}/api/projects", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "name": "Git Branch Demo",
            "path": git_repo.to_string_lossy().to_string(),
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let gpid = git_proj_resp["project"]["id"].as_str().unwrap().to_string();
    let co_resp = client
        .post(format!("{}/api/projects/{}/git/checkout", base, gpid))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "branch": "feat-header-switch", "create": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(co_resp.status(), StatusCode::OK);
    let br_resp: Value = client
        .get(format!("{}/api/projects/{}/git/branches", base, gpid))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(br_resp["current_branch"], json!("feat-header-switch"));
    assert!(br_resp["branches"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["name"] == "feat-header-switch" && b["current"] == true));

    let th_resp: Value = client
        .post(format!("{}/api/threads", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "provider_id": "mock-acp",
            "project_id": gpid,
            "title": "WT switch test"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = th_resp["session"]["session_id"].as_str().unwrap().to_string();
    let sw_resp = client
        .post(format!("{}/api/supervisor/sessions/{}/switch-worktree", base, sid))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "create_worktree_task": "quick-fix" }))
        .send()
        .await
        .unwrap();
    assert_eq!(sw_resp.status(), StatusCode::OK);
    let sw_json: Value = sw_resp.json().await.unwrap();
    assert!(sw_json["session"]["worktree_path"]
        .as_str()
        .unwrap_or("")
        .contains("quick-fix"));
    let back_resp: Value = client
        .post(format!("{}/api/supervisor/sessions/{}/switch-worktree", base, sid))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "worktree_path": Value::Null }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(back_resp["session"]["worktree_path"].is_null());

    // 7. Delete project cleanly
    let del_resp = client
        .delete(format!("{}/api/projects/{}", base, pid))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    let list_after: Value = client
        .get(format!("{}/api/projects", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!list_after["projects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == pid));

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn frontier_upgrades_hooks_compact_consolidate_evolve_eval_and_jobs_e2e() {
    let dir = make_temp_repo();
    fs::write(
        dir.join("registry").join("harnesses.json"),
        json!({
            "acp_providers": {
                "mock-acp": {
                    "enabled": true,
                    "label": "Rust Mock",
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

    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let token = "tok-frontier-e2e".to_string();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(token.clone()),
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
    let auth_hdr = format!("Bearer {}", token);

    // 1. Deterministic Hooks CRUD
    let hooks_init: Value = client
        .get(format!("{}/api/hooks", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(hooks_init["hooks"].as_array().unwrap().len() >= 1);

    let upsert_resp = client
        .post(format!("{}/api/hooks", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "id": "e2e_block_secret",
            "name": "Block Force Push",
            "event": "pre_tool_use",
            "enabled": true,
            "action": "block_if_match",
            "match_pattern": "git\\s+push\\s+--force",
            "reason": "禁止强制推送"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(upsert_resp.status(), StatusCode::OK);

    let del_hook_resp = client
        .delete(format!("{}/api/hooks/e2e_block_secret", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap();
    assert_eq!(del_hook_resp.status(), StatusCode::OK);

    // 2. Memory consolidation endpoint
    let _ = client
        .post(format!("{}/api/memories", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "scope": "global",
            "kind": "fact",
            "title": "UART 波特率约定",
            "content": "标准嵌入式开发板串口调试默认采用 115200 波特率。",
            "importance": 4
        }))
        .send()
        .await
        .unwrap();
    let _ = client
        .post(format!("{}/api/memories", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "scope": "global",
            "kind": "fact",
            "title": "UART 波特率约定",
            "content": "标准嵌入式开发板串口调试默认采用 115200 波特率。",
            "importance": 4
        }))
        .send()
        .await
        .unwrap();
    let cons_resp: Value = client
        .post(format!("{}/api/memories/consolidate", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cons_resp["ok"], json!(true));

    // 3. Thread prompt + Semantic Compaction + Thread-level Evolution (L2 proposal)
    let th_resp: Value = client
        .post(format!("{}/api/threads", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "provider_id": "mock-acp",
            "title": "Frontier E2E Thread"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = th_resp["session"]["session_id"].as_str().unwrap().to_string();

    let p_resp = client
        .post(format!("{}/api/supervisor/sessions/{}/prompt", base, sid))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "text": "请检查波特率配置", "queue_mode": "queue" }))
        .send()
        .await
        .unwrap();
    assert_eq!(p_resp.status(), StatusCode::OK);
    for _ in 0..40 {
        let cur: Value = client
            .get(format!("{}/api/supervisor/sessions/{}", base, sid))
            .header("Authorization", &auth_hdr)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if cur["session"]["status"] == "READY"
            && cur["events"]
                .as_array()
                .map(|a| a.iter().any(|e| e["kind"] == "turn_end"))
                .unwrap_or(false)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let compact_resp = client
        .post(format!("{}/api/supervisor/sessions/{}/compact", base, sid))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "keep_recent_turns": 2 }))
        .send()
        .await
        .unwrap();
    assert_eq!(compact_resp.status(), StatusCode::OK);
    let compact_json: Value = compact_resp.json().await.unwrap();
    assert_eq!(compact_json["compaction"]["ok"], json!(true));

    let evolve_resp = client
        .post(format!("{}/api/threads/{}/evolve", base, sid))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "dry_run": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(evolve_resp.status(), StatusCode::OK);
    let evolve_json: Value = evolve_resp.json().await.unwrap();
    assert_eq!(evolve_json["ok"], json!(true));
    assert_eq!(evolve_json["proposal"]["status"], json!("PENDING"));

    // 4. Golden Eval Suite list, run, and reports + Orchestrator jobs list + Sandbox env probe
    let suites_json: Value = client
        .get(format!("{}/api/eval/suites", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(suites_json["suites"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == "builtin_ade_smoke"));

    let run_eval_resp = client
        .post(format!("{}/api/eval/run", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "suite_id": "builtin_ade_smoke" }))
        .send()
        .await
        .unwrap();
    assert_eq!(run_eval_resp.status(), StatusCode::OK);
    let run_eval_json: Value = run_eval_resp.json().await.unwrap();
    assert_eq!(run_eval_json["report"]["passed_cases"], run_eval_json["report"]["total_cases"]);

    let reports_json: Value = client
        .get(format!("{}/api/eval/reports", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!reports_json["reports"].as_array().unwrap().is_empty());

    let jobs_json: Value = client
        .get(format!("{}/api/orchestrator/jobs", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(jobs_json["ok"], json!(true));

    let settings_json: Value = client
        .get(format!("{}/api/settings", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(settings_json["cli_probe"]["sandbox"]["sandbox_level"]
        .as_str()
        .map(|s| !s.is_empty())
        .unwrap_or(false));

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn bg_tasks_http_lifecycle_and_auth_providers_refresh() {
    let dir = make_temp_repo();
    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let token = "tok-bg-tasks-test".to_string();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(token.clone()),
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
    let auth_hdr = format!("Bearer {}", token);

    // 1. Spawn a short managed command and confirm logs & completion
    let short_cmd = if cfg!(target_os = "windows") {
        "Write-Output 'bg-http-ok'"
    } else {
        "echo bg-http-ok"
    };
    let spawn_resp: Value = client
        .post(format!("{}/api/bg-tasks", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "command": short_cmd,
            "title": "HTTP short build",
            "session_id": "thr_demo_bg"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(spawn_resp["ok"], json!(true));
    let tid = spawn_resp["task"]["task_id"].as_str().unwrap().to_string();

    let mut finished = false;
    for _ in 0..40 {
        let list_resp: Value = client
            .get(format!("{}/api/bg-tasks?session_id=thr_demo_bg", base))
            .header("Authorization", &auth_hdr)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if let Some(arr) = list_resp["tasks"].as_array() {
            if arr
                .iter()
                .any(|t| t["task_id"] == tid && t["status"] == "completed")
            {
                finished = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(finished, "expected short bg task to complete");

    let logs_resp: Value = client
        .get(format!("{}/api/bg-tasks/{}/logs?tail=50", base, tid))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(logs_resp["text"].as_str().unwrap_or("").contains("bg-http-ok"));

    // 2. Spawn a long daemon task, verify stop & clear
    let long_cmd = if cfg!(target_os = "windows") {
        "Start-Sleep -Seconds 30"
    } else {
        "sleep 30"
    };
    let d_resp: Value = client
        .post(format!("{}/api/bg-tasks", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({
            "command": long_cmd,
            "title": "Demo daemon server",
            "session_id": "thr_demo_bg",
            "is_daemon": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let d_id = d_resp["task"]["task_id"].as_str().unwrap().to_string();
    assert_eq!(d_resp["task"]["is_daemon"], json!(true));

    let stop_resp: Value = client
        .post(format!("{}/api/bg-tasks/{}/stop", base, d_id))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stop_resp["task"]["status"], json!("stopped"));

    let clear_resp: Value = client
        .post(format!("{}/api/bg-tasks/clear", base))
        .header("Authorization", &auth_hdr)
        .json(&json!({ "session_id": "thr_demo_bg" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clear_resp["removed_count"], json!(2));

    // 3. /api/auth/providers supports refresh query cleanly
    let auth_resp = client
        .get(format!("{}/api/auth/providers?refresh=true", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap();
    assert_eq!(auth_resp.status(), StatusCode::OK);

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn delegations_api_enriches_model_and_activity_from_persisted_and_live_state() {
    let cfg = json!([
        {
            "id": "model",
            "category": "model",
            "currentValue": "deepseek-v4.1-flash",
            "options": [
                { "value": "deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash" },
                { "value": "mock-fast", "name": "Mock Fast" }
            ]
        }
    ]);
    assert_eq!(
        orlo_core::supervisor::extract_model_label_from_config(&cfg).as_deref(),
        Some("DeepSeek-V4.1-Flash")
    );

    let dir = make_temp_repo();
    let (listener, _) = bind_sync("127.0.0.1:0".parse().unwrap()).unwrap();
    let token = "tok-delegations-test".to_string();
    let handle = start_on_listener(
        listener,
        ServerConfig {
            data_dir: dir.clone(),
            access_token: Some(token.clone()),
            upstream: Arc::new(StaticUpstream(None)),
            web_dist_dir: None,
            acp_manager: None,
            supervisor: None,
        },
    )
    .await
    .unwrap();
    let base = handle.base_url();
    let auth_hdr = format!("Bearer {}", token);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();

    // Seed a parent thread + child sub-session + persisted delegation_event rows
    let mut parent = orlo_core::store::SupervisorSessionRow {
        session_id: "thr_dlg_parent".to_string(),
        run_id: None,
        step_id: None,
        scope_kind: "thread".to_string(),
        title: "Delegation Parent".to_string(),
        project_id: None,
        cwd: Some(dir.to_string_lossy().to_string()),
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
        created_at: "2026-12-25T04:00:00Z".to_string(),
        updated_at: "2026-12-25T04:00:00Z".to_string(),
        closed_at: None,
    };
    orlo_core::store::save_supervisor_session(&dir, &mut parent).unwrap();

    let mut sub = parent.clone();
    sub.session_id = "sub_dlg_child_1".to_string();
    sub.scope_kind = "bot".to_string();
    sub.title = "[委派:researcher] Check README".to_string();
    sub.config_options = cfg;
    orlo_core::store::save_supervisor_session(&dir, &mut sub).unwrap();

    orlo_core::store::append_supervisor_event(
        &dir,
        "thr_dlg_parent",
        None,
        None,
        "delegation_event",
        &json!({
            "delegation_id": "dlg_test_1",
            "sub_session_id": "sub_dlg_child_1",
            "role": "researcher",
            "provider_id": "mock-acp",
            "status": "running",
            "prompt_preview": "查看 README.md 摘要"
        }),
    )
    .unwrap();
    orlo_core::store::append_supervisor_event(
        &dir,
        "thr_dlg_parent",
        None,
        None,
        "delegation_event",
        &json!({
            "delegation_id": "dlg_test_1",
            "sub_session_id": "sub_dlg_child_1",
            "role": "researcher",
            "provider_id": "mock-acp",
            "status": "completed",
            "prompt_preview": "查看 README.md 摘要",
            "result_text": "已核对仓库结构并完成汇总。",
            "duration_ms": 1820
        }),
    )
    .unwrap();

    let evs = orlo_core::store::list_recent_delegation_events(&dir, Some("thr_dlg_parent"), 10)
        .unwrap();
    assert_eq!(evs.len(), 2);

    let resp: Value = client
        .get(format!("{}/api/delegations?parent_session_id=thr_dlg_parent", base))
        .header("Authorization", &auth_hdr)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp["ok"], json!(true));
    assert_eq!(resp["total_count"], json!(1));
    assert_eq!(resp["running_count"], json!(0));
    let item = &resp["delegations"][0];
    assert_eq!(item["delegation_id"], json!("dlg_test_1"));
    assert_eq!(item["sub_session_id"], json!("sub_dlg_child_1"));
    assert_eq!(item["role"], json!("researcher"));
    assert_eq!(item["model"], json!("DeepSeek-V4.1-Flash"));
    assert_eq!(item["status"], json!("completed"));
    assert_eq!(item["duration_ms"], json!(1820));
    assert!(item["current_activity"]
        .as_str()
        .unwrap_or("")
        .contains("已核对仓库结构"));

    handle.signal_shutdown();
    let _ = fs::remove_dir_all(&dir);
}
