use orlo_core::acp::{self, AcpEventCallback, NativeAcpManager};
use orlo_core::paths::resolve_initial_data_dir;
use orlo_core::privacy::PrivacyGate;
use orlo_core::services;
use orlo_core::store;
use orlo_core::supervisor::SupervisorManager;
use orlo_core::workflows::{self, DagEventCallback};
use orlo_server::{bind_sync, start_on_listener, ServerConfig, ServerHandle, StaticUpstream};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, RunEvent, Theme, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

/// Owned by the in-process pure-Rust Axum server.
struct AppBackendState {
    port: u16,
    token: String,
    data_dir: String,
    supervisor: Arc<SupervisorManager>,
    server_handle: Arc<Mutex<Option<ServerHandle>>>,
}

#[derive(Debug, Clone, serde::Serialize)]
struct BackendEndpoint {
    base_url: String,
    token: String,
    data_dir: String,
}

fn generate_access_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn inject_backend_endpoint(app: &AppHandle) {
    let Some(state) = app.try_state::<AppBackendState>() else {
        return;
    };
    let endpoint = BackendEndpoint {
        base_url: format!("http://127.0.0.1:{}", state.port),
        token: state.token.clone(),
        data_dir: state.data_dir.clone(),
    };
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(ep_json) = serde_json::to_string(&endpoint) {
            let js = format!(
                "window.__ORLO_API_BASE__={0}.base_url;window.__ORLO_ACCESS_TOKEN__={0}.token;window.__onBackendReady&&window.__onBackendReady({0});",
                ep_json
            );
            let _ = win.eval(&js);
        }
    }
}

fn theme_pref_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("theme.txt"))
}

fn load_theme_pref(app: &AppHandle) -> String {
    if let Some(p) = theme_pref_path(app) {
        if let Ok(raw) = std::fs::read_to_string(p) {
            let clean = raw.trim().to_lowercase();
            if clean == "light" || clean == "dark" {
                return clean;
            }
        }
    }
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(t) = win.theme() {
            return match t {
                Theme::Dark => "dark".to_string(),
                _ => "light".to_string(),
            };
        }
    }
    "light".to_string()
}

fn apply_splash_theme(app: &AppHandle, theme: &str) {
    let target = app
        .get_webview_window("splash")
        .or_else(|| app.get_webview_window("main"));
    if let Some(win) = target {
        let js = format!(
            "window.__setSplashTheme && window.__setSplashTheme({});",
            serde_json::to_string(theme).unwrap_or_else(|_| "\"light\"".to_string())
        );
        let _ = win.eval(&js);
    }
}

fn reveal_main_and_close_splash(app: &AppHandle) {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    if let Some(splash_win) = app.get_webview_window("splash") {
        let _ = splash_win.close();
    }
}

fn current_data_dir(app: &AppHandle) -> Option<String> {
    app.try_state::<AppBackendState>()
        .map(|s| s.data_dir.clone())
}

fn resolved_data_path(app: &AppHandle) -> PathBuf {
    current_data_dir(app)
        .map(PathBuf::from)
        .unwrap_or_else(resolve_initial_data_dir)
}

fn normalize_dialog_initial_dir(initial_dir: Option<String>) -> Option<PathBuf> {
    let raw = initial_dir?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = PathBuf::from(trimmed);
    if p.is_dir() {
        Some(p)
    } else {
        p.parent()
            .filter(|parent| parent.is_dir())
            .map(std::path::Path::to_path_buf)
    }
}

#[tauri::command]
async fn pick_directory(
    app: AppHandle,
    initial_dir: Option<String>,
    title: Option<String>,
) -> Option<String> {
    let mut builder = app.dialog().file();
    if let Some(t) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.set_title(t);
    }
    if let Some(dir) = normalize_dialog_initial_dir(initial_dir) {
        builder = builder.set_directory(dir);
    }
    builder.blocking_pick_folder().map(|p| p.to_string())
}

#[tauri::command]
async fn pick_file(
    app: AppHandle,
    initial_dir: Option<String>,
    title: Option<String>,
    accept: Option<Vec<String>>,
) -> Option<String> {
    let mut builder = app.dialog().file();
    if let Some(t) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.set_title(t);
    }
    if let Some(dir) = normalize_dialog_initial_dir(initial_dir) {
        builder = builder.set_directory(dir);
    }
    if let Some(exts) = accept {
        let cleaned: Vec<String> = exts
            .into_iter()
            .map(|e| e.trim().trim_start_matches('.').to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        if !cleaned.is_empty() {
            let ext_refs: Vec<&str> = cleaned.iter().map(String::as_str).collect();
            let filter_label = format!(
                "匹配文件 ({})",
                ext_refs
                    .iter()
                    .map(|e| format!("*.{}", e))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            builder = builder.add_filter(filter_label, &ext_refs);
        }
    }
    builder.blocking_pick_file().map(|p| p.to_string())
}

#[tauri::command]
fn open_data_dir(app: AppHandle) -> bool {
    if let Some(dir) = current_data_dir(&app) {
        #[cfg(target_os = "windows")]
        {
            return Command::new("explorer").arg(dir).spawn().is_ok();
        }
    }
    false
}

#[tauri::command]
fn send_desktop_notification(app: AppHandle, title: String, body: String) -> bool {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .is_ok()
}

#[tauri::command]
fn save_theme_pref(app: AppHandle, theme: String) -> bool {
    let clean = theme.trim().to_lowercase();
    if clean != "light" && clean != "dark" {
        return false;
    }
    if let Some(p) = theme_pref_path(&app) {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        return std::fs::write(p, clean).is_ok();
    }
    false
}

#[tauri::command]
fn window_start_dragging(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.start_dragging();
    }
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
    std::thread::spawn(move || {
        let _ = services::trim_all_processes(None);
    });
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let is_max = win.is_maximized().unwrap_or(false);
        if is_max {
            let _ = win.unmaximize();
            return false;
        } else {
            let _ = win.maximize();
            return true;
        }
    }
    false
}

#[tauri::command]
fn get_backend_endpoint(app: AppHandle) -> Option<BackendEndpoint> {
    let state = app.try_state::<AppBackendState>()?;
    Some(BackendEndpoint {
        base_url: format!("http://127.0.0.1:{}", state.port),
        token: state.token.clone(),
        data_dir: state.data_dir.clone(),
    })
}

#[tauri::command]
fn trim_memory() -> services::MemoryTrimReport {
    services::trim_all_processes(None)
}

#[tauri::command]
fn native_perf_stats(app: AppHandle) -> services::NativePerfStats {
    let data_dir = current_data_dir(&app);
    services::collect_perf_stats(data_dir.as_deref(), None)
}

#[tauri::command]
fn native_storage_cleanup(
    app: AppHandle,
    days: Option<u64>,
) -> Result<services::NativeCleanupReport, String> {
    let data_dir = current_data_dir(&app).ok_or_else(|| "数据目录尚未就绪".to_string())?;
    Ok(services::cleanup_old_storage(
        &data_dir,
        days.unwrap_or(14),
    ))
}

#[tauri::command]
fn native_fs_browse(
    app: AppHandle,
    path: Option<String>,
) -> Result<services::NativeFsBrowseResult, String> {
    let data_dir = current_data_dir(&app);
    services::browse_fs(path, data_dir.as_deref())
}

#[tauri::command]
fn native_list_projects(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    store::list_projects(&dir)
}

#[tauri::command]
async fn native_list_threads(
    app: AppHandle,
    scope_kind: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some(st) = app.try_state::<AppBackendState>() {
        return st
            .supervisor
            .list_threads(Some(scope_kind.as_deref().unwrap_or("thread")), None, 120)
            .await
            .map_err(|e| e.message);
    }
    let dir = resolved_data_path(&app);
    let sc = scope_kind.unwrap_or_else(|| "thread".to_string());
    tokio::task::spawn_blocking(move || store::list_threads(&dir, &sc))
        .await
        .map_err(|e| format!("native_list_threads join error: {}", e))?
}

#[tauri::command]
fn native_list_run_summaries(
    app: AppHandle,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::list_run_summaries(&dir, limit.unwrap_or(40))
}

#[tauri::command]
fn native_list_memories(
    app: AppHandle,
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    include_invalidated: Option<bool>,
    limit: Option<usize>,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::list_memories(
        &dir,
        scope,
        project_id,
        kind,
        include_invalidated.unwrap_or(false),
        limit.unwrap_or(120),
    )
}

#[tauri::command]
fn native_list_proposals(app: AppHandle) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::list_proposals(&dir)
}

#[tauri::command]
async fn native_rename_thread(
    app: AppHandle,
    session_id: String,
    title: String,
) -> Result<serde_json::Value, String> {
    if let Some(st) = app.try_state::<AppBackendState>() {
        return st
            .supervisor
            .rename_session(&session_id, &title)
            .await
            .map_err(|e| e.message);
    }
    let dir = resolved_data_path(&app);
    store::rename_thread(&dir, &session_id, &title)
}

#[tauri::command]
async fn native_delete_thread(
    app: AppHandle,
    session_id: String,
) -> Result<serde_json::Value, String> {
    if let Some(st) = app.try_state::<AppBackendState>() {
        return st
            .supervisor
            .delete_session(&session_id)
            .await
            .map_err(|e| e.message);
    }
    let dir = resolved_data_path(&app);
    store::delete_thread(&dir, &session_id)
}

#[tauri::command]
fn native_delete_memory(app: AppHandle, memory_id: String) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::delete_memory(&dir, &memory_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn native_create_memory(
    app: AppHandle,
    title: String,
    content: String,
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    tags: Option<Vec<String>>,
    importance: Option<i64>,
    supersede_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::create_memory(
        &dir,
        title,
        content,
        scope,
        project_id,
        kind,
        tags,
        importance,
        supersede_id,
    )
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn native_update_memory(
    app: AppHandle,
    memory_id: String,
    title: Option<String>,
    content: Option<String>,
    scope: Option<String>,
    project_id: Option<String>,
    kind: Option<String>,
    tags: Option<Vec<String>>,
    importance: Option<i64>,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::update_memory(
        &dir,
        &memory_id,
        title,
        content,
        scope,
        project_id,
        kind,
        tags,
        importance,
    )
}

#[tauri::command]
fn native_invalidate_memory(app: AppHandle, memory_id: String) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::invalidate_memory(&dir, &memory_id)
}

#[tauri::command]
fn native_restore_memory(app: AppHandle, memory_id: String) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::restore_memory(&dir, &memory_id)
}

#[tauri::command]
fn native_extract_session_memory(
    app: AppHandle,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    store::extract_session_memory(&dir, &session_id)
}

#[tauri::command]
fn native_privacy_sanitize(app: AppHandle, text: String) -> String {
    let dir = resolved_data_path(&app);
    let gate = PrivacyGate::from_data_dir(&dir);
    gate.sanitize_text(&text)
}

#[tauri::command]
fn native_list_acp_providers(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    acp::list_providers_json(&dir)
}

#[tauri::command]
async fn native_test_acp_provider(app: AppHandle, provider_id: String) -> serde_json::Value {
    if let Some(st) = app.try_state::<AppBackendState>() {
        return st.supervisor.test_provider(&provider_id).await;
    }
    let dir = resolved_data_path(&app);
    acp::test_provider(&dir, &provider_id).await
}

#[tauri::command]
async fn native_acp_start_session(
    app: AppHandle,
    acp_mgr: tauri::State<'_, Arc<NativeAcpManager>>,
    session_id: String,
    provider_id: String,
    cwd: Option<String>,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    let emit_app = app.clone();
    let cb: AcpEventCallback = Arc::new(move |evt_name, payload| {
        let _ = emit_app.emit(evt_name, payload);
    });
    acp_mgr
        .start_session(Some(cb), &dir, session_id, &provider_id, cwd)
        .await
}

#[tauri::command]
async fn native_acp_prompt(
    acp_mgr: tauri::State<'_, Arc<NativeAcpManager>>,
    session_id: String,
    text: String,
) -> Result<serde_json::Value, String> {
    acp_mgr.send_prompt(&session_id, &text).await
}

#[tauri::command]
async fn native_acp_close_session(
    acp_mgr: tauri::State<'_, Arc<NativeAcpManager>>,
    session_id: String,
) -> Result<bool, String> {
    Ok(acp_mgr.close_session(&session_id).await)
}

#[tauri::command]
fn native_list_graphs(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    workflows::list_graphs(&dir)
}

#[tauri::command]
fn native_list_bots(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    workflows::list_bots(&dir)
}

#[tauri::command]
fn native_get_orchestrator_catalog(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    workflows::get_orchestrator_catalog(&dir)
}

#[tauri::command]
fn native_list_locks(app: AppHandle) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    workflows::list_locks(&dir)
}

#[tauri::command]
fn native_read_logs(app: AppHandle, limit: Option<usize>) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    workflows::read_recent_logs(&dir, limit.unwrap_or(200))
}

#[tauri::command]
fn native_clear_logs(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    workflows::clear_logs(&dir)
}

#[tauri::command]
fn native_get_overview(app: AppHandle) -> serde_json::Value {
    let dir = resolved_data_path(&app);
    workflows::get_native_overview(&dir)
}

#[tauri::command]
async fn native_execute_graph_dag(
    app: AppHandle,
    graph_id: String,
) -> Result<serde_json::Value, String> {
    let dir = resolved_data_path(&app);
    let emit_app = app.clone();
    let cb: DagEventCallback = Arc::new(move |evt_name, payload| {
        let _ = emit_app.emit(evt_name, payload);
    });
    workflows::execute_graph_dag(Some(cb), &dir, &graph_id).await
}

#[tauri::command]
fn window_close(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    std::thread::spawn(move || {
        let _ = services::trim_all_processes(None);
    });
}

#[tauri::command]
fn is_frameless_window(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        return !win.is_decorated().unwrap_or(true);
    }
    false
}

#[tauri::command]
fn app_ready(app: AppHandle) {
    inject_backend_endpoint(&app);
    reveal_main_and_close_splash(&app);
    // Once startup warm-up & first-frame asset loading settle, trim cold OS startup pages
    // so steady-state resident working set stays lean (~35–60 MB instead of ~130 MB).
    static POST_BOOT_TRIMMED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if !POST_BOOT_TRIMMED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(10));
            let _ = services::trim_all_processes(None);
        });
    }
}

pub fn run() {
    orlo_core::process_guard::init_process_guard();
    let acp_mgr = Arc::new(NativeAcpManager::new());

    let app = tauri::Builder::default()
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(ev) = event {
                let payload = match ev {
                    DragDropEvent::Enter { paths, position } => {
                        let list: Vec<String> = paths
                            .iter()
                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                            .collect();
                        serde_json::json!({
                            "kind": "enter",
                            "paths": list,
                            "x": position.x,
                            "y": position.y,
                        })
                    }
                    DragDropEvent::Over { position } => serde_json::json!({
                        "kind": "over",
                        "paths": [],
                        "x": position.x,
                        "y": position.y,
                    }),
                    DragDropEvent::Leave => serde_json::json!({
                        "kind": "leave",
                        "paths": [],
                    }),
                    DragDropEvent::Drop { paths, position } => {
                        let list: Vec<String> = paths
                            .iter()
                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                            .collect();
                        serde_json::json!({
                            "kind": "drop",
                            "paths": list,
                            "x": position.x,
                            "y": position.y,
                        })
                    }
                    _ => return,
                };
                if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                    if let Ok(js_payload) = serde_json::to_string(&payload) {
                        let script = format!(
                            "window.dispatchEvent(new CustomEvent('wf:native-drag',{{detail:{}}}));",
                            js_payload
                        );
                        let _ = wv.eval(&script);
                    }
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .manage(acp_mgr.clone())
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            pick_file,
            open_data_dir,
            send_desktop_notification,
            save_theme_pref,
            window_start_dragging,
            window_minimize,
            window_toggle_maximize,
            window_close,
            is_frameless_window,
            app_ready,
            get_backend_endpoint,
            trim_memory,
            native_perf_stats,
            native_storage_cleanup,
            native_fs_browse,
            native_list_projects,
            native_list_threads,
            native_list_run_summaries,
            native_list_memories,
            native_list_proposals,
            native_rename_thread,
            native_delete_thread,
            native_delete_memory,
            native_create_memory,
            native_update_memory,
            native_invalidate_memory,
            native_restore_memory,
            native_extract_session_memory,
            native_privacy_sanitize,
            native_list_acp_providers,
            native_test_acp_provider,
            native_acp_start_session,
            native_acp_prompt,
            native_acp_close_session,
            native_list_graphs,
            native_list_bots,
            native_get_orchestrator_catalog,
            native_list_locks,
            native_read_logs,
            native_clear_logs,
            native_get_overview,
            native_execute_graph_dag
        ])
        .setup(move |app| {
            let initial_theme = load_theme_pref(app.handle());
            apply_splash_theme(app.handle(), &initial_theme);

            // Synchronously bind the in-process pure-Rust Axum server before webview readiness
            // so `get_backend_endpoint` never races with the first frame.
            let data_dir = resolve_initial_data_dir();
            let token = generate_access_token();
            let (std_listener, bound_addr) =
                bind_sync("127.0.0.1:0".parse().expect("valid loopback addr"))
                    .expect("failed to bind in-process orlo-server");
            let (sup_events_tx, _) = tokio::sync::broadcast::channel(256);
            let supervisor = SupervisorManager::new(data_dir.clone(), sup_events_tx);
            let server_handle_slot: Arc<Mutex<Option<ServerHandle>>> = Arc::new(Mutex::new(None));
            app.manage(AppBackendState {
                port: bound_addr.port(),
                token: token.clone(),
                data_dir: data_dir.to_string_lossy().to_string(),
                supervisor: supervisor.clone(),
                server_handle: server_handle_slot.clone(),
            });
            let upstream = Arc::new(StaticUpstream(None));
            let server_cfg = ServerConfig {
                data_dir,
                access_token: Some(token),
                upstream,
                web_dist_dir: None,
                acp_manager: Some(acp_mgr.clone()),
                supervisor: Some(supervisor),
            };
            tauri::async_runtime::spawn(async move {
                match start_on_listener(std_listener, server_cfg).await {
                    Ok(handle) => {
                        if let Ok(mut guard) = server_handle_slot.lock() {
                            *guard = Some(handle);
                        }
                    }
                    Err(err) => {
                        eprintln!("Failed to start in-process orlo-server: {}", err);
                    }
                }
            });
            inject_backend_endpoint(app.handle());

            // System tray setup
            let open_item =
                MenuItem::with_id(app, "open", "打开 Orlo", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("Orlo")
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Orlo Tauri v2 application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            if let Some(st) = app_handle.try_state::<AppBackendState>() {
                if let Ok(mut guard) = st.server_handle.lock() {
                    if let Some(handle) = guard.take() {
                        handle.signal_shutdown();
                    }
                }
                st.supervisor.shutdown_all_blocking();
            }
            if let Some(mgr) = app_handle.try_state::<Arc<NativeAcpManager>>() {
                mgr.shutdown_all_blocking();
            }
        }
    });
}
