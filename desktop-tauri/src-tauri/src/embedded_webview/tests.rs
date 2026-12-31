use super::state::{
    compute_embedded_physical_rect, download_file_name, map_key_to_cdp, parse_cdp_eval_response,
    parse_key_combo, DialogPolicyConfig, EmbeddedInner, PluginValidationCache, TabRecord,
    INIT_SCRIPT_TEMPLATE, LOCK_TOKEN_PLACEHOLDER, PLUGIN_VALIDATION_TTL,
};
use super::*;
use crate::native_dock::LogicalRect;
use orlo_core::embedded_browser::BrowserViewportConfig;
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[test]
fn validate_embedded_webview_plugin_enforces_enabled_and_manifest_opt_in() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_wv_test_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let reg = dir.join("registry");
    std::fs::create_dir_all(&reg).unwrap();
    std::fs::write(
        reg.join("tools.json"),
        serde_json::to_string_pretty(&json!({
            "tools": {
                "orlo-runtime": {
                    "enabled": true,
                    "embedded_webview": { "enabled": true }
                },
                "disabled-browser": {
                    "enabled": false,
                    "embedded_webview": { "enabled": true }
                },
                "no-optin": {
                    "enabled": true
                },
                "explicit-off": {
                    "enabled": true,
                    "embedded_webview": { "enabled": false }
                },
                "sample-browser": {
                    "enabled": true,
                    "embedded_webview": { "enabled": true }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    assert!(validate_embedded_webview_plugin(&dir, "orlo-runtime").is_err());
    assert!(validate_embedded_webview_plugin(&dir, "../evil").is_err());
    assert!(validate_embedded_webview_plugin(&dir, "disabled-browser").is_err());
    assert!(validate_embedded_webview_plugin(&dir, "no-optin").is_err());
    assert!(validate_embedded_webview_plugin(&dir, "explicit-off").is_err());
    assert_eq!(
        validate_embedded_webview_plugin(&dir, "sample-browser").unwrap(),
        "sample-browser"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn embedded_inner_space_discovery_and_tab_allocation_work() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_spaces_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let profiles = dir.join("runs").join("browser_profiles");
    std::fs::create_dir_all(profiles.join("dev")).unwrap();
    std::fs::create_dir_all(profiles.join("work_1")).unwrap();
    std::fs::create_dir_all(profiles.join("bad space name")).unwrap();

    let mut inner = EmbeddedInner::new_with_discovered_spaces(&dir);
    let st = inner.snapshot_state();
    assert_eq!(st.active_space, "default");
    assert_eq!(st.spaces, vec!["default", "dev", "work_1"]);

    let (tid1, lbl1) = inner.alloc_tab_id();
    let (tid2, lbl2) = inner.alloc_tab_id();
    assert_eq!(tid1, "tab_1");
    assert_eq!(lbl1, "wf_emb_tab_1");
    assert_eq!(tid2, "tab_2");
    assert_eq!(lbl2, "wf_emb_tab_2");
    assert_ne!(lbl1, "main");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn build_eval_wrapper_script_safely_encodes_expressions_statements_and_quotes() {
    let expr_wrap = build_eval_wrapper_script("1 + 2");
    assert!(expr_wrap.contains(r#"var __src = "1 + 2";"#));
    assert!(expr_wrap.contains("new Function('return (' + __src + ')')"));
    assert!(expr_wrap.contains("new Function(__src)"));

    let multi = "const x = \"a\\nb\";\nreturn x.length + 'ok';";
    let multi_wrap = build_eval_wrapper_script(multi);
    assert!(!multi_wrap.contains('\n'));
    assert!(multi_wrap.contains(r#"\"a\\nb\";\nreturn x.length + 'ok';"#));
    assert!(is_valid_plugin_id("sample-browser"));
    assert!(!is_valid_plugin_id("orlo-runtime"));
    assert!(!is_valid_plugin_id("../evil"));
}

#[test]
fn cdp_eval_result_parsing_handles_primitives_objects_and_exceptions() {
    assert_eq!(
        parse_cdp_eval_response(&json!({ "result": { "type": "number", "value": 42 } })),
        Ok(json!(42))
    );
    assert_eq!(
        parse_cdp_eval_response(&json!({ "result": { "type": "undefined" } })),
        Ok(json!(null))
    );
    assert_eq!(
        parse_cdp_eval_response(&json!({
            "result": { "type": "object", "value": { "ok": true, "items": [1, 2] } }
        })),
        Ok(json!({ "ok": true, "items": [1, 2] }))
    );
    assert_eq!(
        parse_cdp_eval_response(&json!({
            "result": { "type": "number", "unserializableValue": "NaN" }
        })),
        Ok(json!("NaN"))
    );
    let syntax_err = parse_cdp_eval_response(&json!({
        "exceptionDetails": {
            "text": "Uncaught",
            "exception": { "className": "SyntaxError", "description": "SyntaxError: Unexpected token 'return'" }
        }
    }));
    assert!(matches!(syntax_err, Err((true, _))));
    let runtime_err = parse_cdp_eval_response(&json!({
        "exceptionDetails": {
            "text": "Uncaught",
            "exception": { "className": "TypeError", "description": "TypeError: Cannot read properties of null" }
        }
    }));
    assert!(matches!(runtime_err, Err((false, _))));
}

fn lr(x: f64, y: f64, w: f64, h: f64) -> LogicalRect {
    LogicalRect {
        x,
        y,
        width: w,
        height: h,
        viewport_width: None,
        viewport_height: None,
    }
}

#[test]
fn compute_embedded_physical_rect_intersects_owner_client_area() {
    assert_eq!(
        compute_embedded_physical_rect(lr(100.0, 50.0, 400.0, 300.0), 1920, 1080, 1.5),
        Some((150, 75, 600, 450))
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(900.0, 500.0, 400.0, 300.0), 1000, 700, 1.0),
        Some((900, 500, 100, 200))
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(-50.0, -20.0, 300.0, 200.0), 1000, 700, 1.0),
        Some((0, 0, 250, 180))
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(10.0, 10.0, 60.0, 50.0), 1000, 700, 1.0),
        Some((10, 10, 60, 50))
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(980.0, 10.0, 400.0, 300.0), 1000, 700, 1.0),
        None
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(10.0, 10.0, 300.0, 30.0), 1000, 700, 1.0),
        None
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(2000.0, 10.0, 300.0, 300.0), 1000, 700, 1.0),
        None
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(f64::NAN, 10.0, 300.0, 300.0), 1000, 700, 1.0),
        None
    );
    assert_eq!(
        compute_embedded_physical_rect(lr(0.0, 0.0, 300.0, 300.0), 0, 700, 1.0),
        None
    );
    let mut vr = lr(100.0, 100.0, 200.0, 100.0);
    vr.viewport_width = Some(1000.0);
    vr.viewport_height = Some(700.0);
    assert_eq!(
        compute_embedded_physical_rect(vr, 2000, 1400, 1.0),
        Some((200, 200, 400, 200))
    );
}

#[test]
fn init_script_injects_session_lock_token_and_hardens_helper() {
    let token = "abc123def456";
    let script = build_init_script(token);
    assert!(!script.contains(LOCK_TOKEN_PLACEHOLDER));
    assert_eq!(script.matches("\"abc123def456\"").count(), 1);
    assert!(script.contains("if (token !== LOCK_TOKEN) return inputLocked;"));
    assert!(script.contains("if (token !== LOCK_TOKEN) return shieldPassThrough;"));
    assert!(script.contains("var R_apply = Reflect.apply;"));
    assert!(script.contains("Element.prototype.getBoundingClientRect"));
    assert!(script.contains("Document.prototype.querySelectorAll"));
    assert!(script.contains("O_freeze({"));
    assert!(script.contains("writable: false"));
    assert!(script.contains("configurable: false"));
    assert!(!script.contains("el.getBoundingClientRect()"));
    assert!(!script.contains("document.querySelectorAll("));
    assert!(script.contains("getNetworkState"));
    assert!(script.contains("getNetworkLogs"));
    assert!(script.contains("showSomMarks"));
    assert!(script.contains("hideSomMarks"));
    assert!(script.contains("shadowRoot"));
    assert!(script.contains("data-wf-emb-ui"));
    assert_eq!(INIT_SCRIPT_TEMPLATE.matches(LOCK_TOKEN_PLACEHOLDER).count(), 1);
}

#[test]
fn download_records_track_seq_history_and_state_transitions() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_dl_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let mut inner = EmbeddedInner::new_with_discovered_spaces(&dir);
    assert!(inner.snapshot_state().last_download.is_none());
    assert!(inner.snapshot_state().downloads.is_empty());

    let dest = PathBuf::from("C:/Users/me/Downloads/report.pdf");
    inner.record_download_requested("tab_1", "https://example.com/files/report.pdf", &dest, 10);
    let d1 = inner.snapshot_state().last_download.unwrap();
    assert_eq!(
        (d1.seq, d1.state.as_str(), d1.file_name.as_str()),
        (1, "started", "report.pdf")
    );
    inner.record_download_finished(
        "tab_1",
        "https://example.com/files/report.pdf",
        Some(dest.as_path()),
        true,
        20,
    );
    let d2 = inner.snapshot_state().last_download.unwrap();
    assert_eq!((d2.seq, d2.state.as_str(), d2.ts), (1, "finished", 20));
    inner.record_download_finished(
        "tab_2",
        "https://example.com/a/b/data.csv?x=1",
        None,
        false,
        30,
    );
    let st = inner.snapshot_state();
    let d3 = st.last_download.clone().unwrap();
    assert_eq!(
        (d3.seq, d3.state.as_str(), d3.file_name.as_str()),
        (2, "failed", "data.csv")
    );
    assert_eq!(st.downloads.len(), 2);
    assert_eq!(st.downloads[0].file_name, "report.pdf");
    assert_eq!(st.downloads[1].file_name, "data.csv");

    let json = serde_json::to_value(st).unwrap();
    assert_eq!(json["last_download"]["seq"], json!(2));
    assert_eq!(json["last_download"]["state"], json!("failed"));
    assert_eq!(json["downloads"].as_array().unwrap().len(), 2);
    assert_eq!(download_file_name(None, "https://example.com/"), "download");
}

#[test]
fn dialog_policy_and_recent_dialogs_queue_work() {
    let auto_pol = DialogPolicyConfig::default();
    assert_eq!(auto_pol.decide("alert", ""), (true, None));
    assert_eq!(auto_pol.decide("confirm", ""), (false, None));
    assert_eq!(auto_pol.decide("prompt", "def"), (false, None));
    assert_eq!(auto_pol.decide("beforeunload", ""), (false, None));

    let acc_pol = DialogPolicyConfig {
        mode: "accept".to_string(),
        prompt_text: Some("yes-please".to_string()),
    };
    assert_eq!(acc_pol.decide("confirm", ""), (true, None));
    assert_eq!(
        acc_pol.decide("prompt", "def"),
        (true, Some("yes-please".to_string()))
    );

    let dis_pol = DialogPolicyConfig {
        mode: "dismiss".to_string(),
        prompt_text: None,
    };
    assert_eq!(dis_pol.decide("alert", ""), (false, None));

    let dir = std::env::temp_dir().join(format!(
        "ade_emb_dlg_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let mut inner = EmbeddedInner::new_with_discovered_spaces(&dir);
    let rec = inner.record_dialog(
        "tab_1",
        "confirm",
        "https://example.com".to_string(),
        "Are you sure?".to_string(),
        String::new(),
        false,
        None,
        1234,
    );
    assert_eq!(rec.seq, 1);
    let st = inner.snapshot_state();
    assert_eq!(st.dialog_policy, "auto");
    assert_eq!(st.recent_dialogs.len(), 1);
    assert_eq!(st.recent_dialogs[0].message, "Are you sure?");
}

#[test]
fn per_tab_viewport_isolation_preserves_independent_configs() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_vp_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let mut inner = EmbeddedInner::new_with_discovered_spaces(&dir);
    for idx in 0..2 {
        let (tid, lbl) = inner.alloc_tab_id();
        let mut vp = BrowserViewportConfig::default();
        if idx == 1 {
            vp.mode = "fixed".to_string();
            vp.width = Some(390);
            vp.height = Some(844);
            vp.mobile = true;
        }
        inner.tabs.push(TabRecord {
            tab_id: tid,
            label: lbl,
            space: "default".to_string(),
            url: "https://example.com".to_string(),
            title: "t".to_string(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            console_error_count: 0,
            viewport: vp,
            measured_overflow_width: None,
            last_applied_zoom: None,
            ax_refs: HashMap::new(),
        });
    }
    inner.active_tab_id = Some("tab_1".to_string());
    assert_eq!(inner.snapshot_state().viewport.mode, "auto");
    assert_eq!(inner.tab_viewport(Some("tab_2")).mode, "fixed");
    assert_eq!(inner.tab_viewport(Some("tab_2")).width, Some(390));

    inner.active_tab_id = Some("tab_2".to_string());
    let st2 = inner.snapshot_state();
    assert_eq!(st2.viewport.mode, "fixed");
    assert_eq!(st2.viewport.width, Some(390));
    assert_eq!(st2.tabs[0].viewport.mode, "auto");
    assert_eq!(st2.tabs[1].viewport.mode, "fixed");
}

#[test]
fn embedded_inner_remove_tab_reselects_active_and_state_serializes_nav_flags() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_rm_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let mut inner = EmbeddedInner::new_with_discovered_spaces(&dir);
    for _ in 0..2 {
        let (tid, lbl) = inner.alloc_tab_id();
        inner.tabs.push(TabRecord {
            tab_id: tid,
            label: lbl,
            space: "default".to_string(),
            url: "about:blank".to_string(),
            title: "t".to_string(),
            loading: true,
            can_go_back: true,
            can_go_forward: false,
            console_error_count: 0,
            viewport: BrowserViewportConfig::default(),
            measured_overflow_width: None,
            last_applied_zoom: None,
            ax_refs: HashMap::new(),
        });
    }
    inner.active_tab_id = Some("tab_2".to_string());
    assert!(inner.remove_tab("tab_2").is_some());
    assert_eq!(inner.active_tab_id.as_deref(), Some("tab_1"));
    assert!(inner.remove_tab("tab_9").is_none());
    let json = serde_json::to_value(inner.snapshot_state()).unwrap();
    assert_eq!(json["tabs"][0]["can_go_back"], json!(true));
    assert_eq!(json["tabs"][0]["can_go_forward"], json!(false));
    assert_eq!(json["tabs"][0]["loading"], json!(true));
    assert!(json.get("last_download").is_none());
}

#[test]
fn plugin_validation_cache_reuses_results_and_invalidates_on_registry_change() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_cache_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let reg = dir.join("registry");
    std::fs::create_dir_all(&reg).unwrap();
    let write = |enabled: bool| {
        std::fs::write(
            reg.join("tools.json"),
            serde_json::to_string_pretty(&json!({
                "tools": { "sample-browser": { "enabled": enabled, "embedded_webview": { "enabled": true } } }
            }))
            .unwrap(),
        )
        .unwrap();
    };
    write(true);
    let mut cache = PluginValidationCache::default();
    let t0 = Instant::now();
    assert!(cache.validate(&dir, "sample-browser", t0).is_ok());
    write(false);
    assert!(cache
        .validate(&dir, "sample-browser", t0 + Duration::from_millis(100))
        .is_ok());
    assert!(cache
        .validate(
            &dir,
            "sample-browser",
            t0 + PLUGIN_VALIDATION_TTL + Duration::from_millis(10)
        )
        .is_err());
    assert!(cache.validate(&dir, "../evil", t0).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn map_key_to_cdp_uses_windows_virtual_key_codes() {
    assert_eq!(
        map_key_to_cdp("Enter"),
        (13, "Enter".to_string(), Some("\r".to_string()))
    );
    assert_eq!(
        map_key_to_cdp("a"),
        (65, "KeyA".to_string(), Some("a".to_string()))
    );
    assert_eq!(
        map_key_to_cdp("Z"),
        (90, "KeyZ".to_string(), Some("Z".to_string()))
    );
    assert_eq!(
        map_key_to_cdp("7"),
        (55, "Digit7".to_string(), Some("7".to_string()))
    );
    assert_eq!(map_key_to_cdp("Escape").0, 27);
    assert_eq!(map_key_to_cdp("Tab").2, None);
    assert_eq!(map_key_to_cdp("F13"), (0, String::new(), None));
}

#[test]
fn init_script_uses_nearest_scroll_and_viewport_prioritized_snapshot() {
    assert!(INIT_SCRIPT_TEMPLATE.contains("block: 'nearest', inline: 'nearest'"));
    assert!(!INIT_SCRIPT_TEMPLATE.contains("inline: 'center'"));
    assert!(INIT_SCRIPT_TEMPLATE.contains("function snapshot(maxChars, maxElements, viewportOnly)"));
    assert!(INIT_SCRIPT_TEMPLATE.contains("elements_truncated:"));
    assert!(INIT_SCRIPT_TEMPLATE.contains("in_viewport_elements:"));

    let (k1, m1, mods1) = parse_key_combo("Control+Enter");
    assert_eq!(k1, "Enter");
    assert_eq!(m1, 2);
    assert_eq!(mods1.len(), 1);
    let (k2, m2, mods2) = parse_key_combo("Ctrl+Shift+A");
    assert_eq!(k2, "A");
    assert_eq!(m2, 10);
    assert_eq!(mods2.len(), 2);
    let (k3, m3, mods3) = parse_key_combo("Backspace");
    assert_eq!(k3, "Backspace");
    assert_eq!(m3, 0);
    assert!(mods3.is_empty());
}

#[test]
fn bounds_seq_rejects_out_of_order_without_relock_and_resets_on_owner_switch() {
    let dir = std::env::temp_dir().join(format!(
        "ade_emb_seq_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let mutex = Mutex::new(EmbeddedInner::new_with_discovered_spaces(&dir));
    {
        let mut g = mutex.lock().unwrap();
        assert!(g.accept_bounds_seq(Some("plugin-a"), Some(1)));
        assert!(g.accept_bounds_seq(Some("plugin-a"), Some(5)));
        assert!(!g.accept_bounds_seq(Some("plugin-a"), Some(2)));
        let snap = g.snapshot_state();
        assert_eq!(snap.active_space, "default");
        assert_eq!(g.last_bounds_seq, 5);

        assert!(g.accept_bounds_seq(Some("plugin-b"), Some(1)));
        assert_eq!(g.last_bounds_owner.as_deref(), Some("plugin-b"));
        assert_eq!(g.last_bounds_seq, 1);
        assert!(g.accept_bounds_seq(Some("plugin-b"), Some(4)));
        assert!(!g.accept_bounds_seq(Some("plugin-b"), Some(3)));

        assert!(g.accept_bounds_seq(Some("plugin-a"), Some(1)));
        assert_eq!(g.last_bounds_owner.as_deref(), Some("plugin-a"));
        assert_eq!(g.last_bounds_seq, 1);
    }
    let _ = std::fs::remove_dir_all(&dir);
}
