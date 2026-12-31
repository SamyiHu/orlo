mod embedded_webview;
mod native_dock;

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
use tauri_plugin_shell::ShellExt;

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
    if let Some(wv) = app.get_webview("main") {
        if let Ok(ep_json) = serde_json::to_string(&endpoint) {
            let js = format!(
                "window.__ORLO_API_BASE__={0}.base_url;window.__WF_API_BASE__={0}.base_url;window.__ORLO_ACCESS_TOKEN__={0}.token;window.__WF_ACCESS_TOKEN__={0}.token;window.__onBackendReady&&window.__onBackendReady({0});",
                ep_json
            );
            let _ = wv.eval(&js);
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
    if let Some(win) = app.get_window("main") {
        if let Ok(t) = win.theme() {
            return match t {
                Theme::Dark => "dark".to_string(),
                _ => "light".to_string(),
            };
        }
    }
    "light".to_string()
}

fn theme_backdrop_color(theme: &str) -> tauri::window::Color {
    if theme.eq_ignore_ascii_case("light") {
        tauri::window::Color(247, 248, 250, 255)
    } else {
        tauri::window::Color(12, 14, 19, 255)
    }
}

fn apply_window_backdrop_theme(app: &AppHandle, theme: &str) {
    let color = theme_backdrop_color(theme);
    if let Some(win) = app.get_window("main") {
        let _ = win.set_background_color(Some(color));
    }
    if let Some(wv) = app.get_webview("main") {
        let _ = wv.set_background_color(Some(color));
    }
}

#[cfg(target_os = "windows")]
fn configure_webview2_fast_restore_env() {
    const REQUIRED_FLAGS: &[&str] = &[
        "--disable-features=CalculateNativeWinOcclusion,CalculateBrowserWinOcclusion",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
    ];
    let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    let mut parts: Vec<String> = if existing.trim().is_empty() {
        Vec::new()
    } else {
        vec![existing.trim().to_string()]
    };
    for flag in REQUIRED_FLAGS {
        if !existing.contains(flag) {
            parts.push((*flag).to_string());
        }
    }
    let merged = parts.join(" ");
    if merged != existing {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
    }
}

fn apply_splash_theme(app: &AppHandle, theme: &str) {
    let target = app
        .get_webview("splash")
        .or_else(|| app.get_webview("main"));
    if let Some(wv) = target {
        let js = format!(
            "window.__setSplashTheme && window.__setSplashTheme({});",
            serde_json::to_string(theme).unwrap_or_else(|_| "\"light\"".to_string())
        );
        let _ = wv.eval(&js);
    }
}

fn reveal_main_and_close_splash(app: &AppHandle) {
    if let Some(main_win) = app.get_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    if let Some(splash_win) = app.get_window("splash") {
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

/// Safely opens an `http://` or `https://` URL in the user's system default external browser.
#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<bool, String> {
    let clean = url.trim();
    if clean.is_empty() || clean.len() > 8192 {
        return Err("无效的网址长度".to_string());
    }
    if clean.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("网址包含非法空白或控制字符".to_string());
    }
    let lower = clean.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("仅允许在外部浏览器中打开 http:// 或 https:// 网址".to_string());
    }
    #[allow(deprecated)]
    app.shell()
        .open(clean, None)
        .map_err(|e| format!("无法拉起外部浏览器: {}", e))?;
    Ok(true)
}

fn restore_and_focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let was_top = win.is_always_on_top().unwrap_or(false);
        if !was_top {
            let _ = win.set_always_on_top(true);
        }
        let _ = win.set_focus();
        if !was_top {
            let _ = win.set_always_on_top(false);
        }
        native_dock::resync_current_bounds_async(app);
        embedded_webview::resync_current_bounds_async(app);
    }
}

#[tauri::command]
fn focus_main_window(app: AppHandle) -> bool {
    restore_and_focus_main_window(&app);
    true
}

#[tauri::command]
fn send_desktop_notification(
    app: AppHandle,
    title: String,
    body: String,
    nav_target: Option<serde_json::Value>,
) -> bool {
    let mut builder = app.notification().builder().title(title).body(body);
    if let Some(nav) = nav_target {
        if !nav.is_null() {
            builder = builder.extra("nav", nav);
        }
    }
    builder.show().is_ok()
}

#[tauri::command]
fn save_theme_pref(app: AppHandle, theme: String) -> bool {
    let clean = theme.trim().to_lowercase();
    if clean != "light" && clean != "dark" {
        return false;
    }
    apply_window_backdrop_theme(&app, &clean);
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
    if let Some(win) = app.get_window("main") {
        let _ = win.start_dragging();
    }
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    native_dock::hide_for_host_minimize(&app);
    embedded_webview::hide_for_host_minimize(&app);
    if let Some(win) = app.get_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> bool {
    if let Some(win) = app.get_window("main") {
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
    native_dock::hide_for_host_minimize(&app);
    embedded_webview::hide_for_host_minimize(&app);
    if let Some(win) = app.get_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    native_dock::detach_all(&app, false, false);
    embedded_webview::hide_all_for_host(&app);
    app.exit(0);
}

// NOTE: every native_window_dock_* command is `async` and runs its Win32 work via
// `native_dock::run_serialized` (blocking pool + global op lock). Synchronous Tauri commands
// execute on the UI thread, and cross-process window calls on the docked (owned) external
// window could otherwise freeze the whole app.
#[tauri::command]
async fn native_window_dock_probe(
    app: AppHandle,
    plugin_id: String,
) -> Result<native_dock::NativeWindowDockStatus, String> {
    let dir = resolved_data_path(&app);
    native_dock::run_serialized(move || native_dock::probe_status(&app, &dir, &plugin_id)).await?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn native_window_dock_attach(
    app: AppHandle,
    plugin_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
    launch_if_needed: Option<bool>,
    locked: Option<bool>,
) -> Result<native_dock::NativeWindowDockStatus, String> {
    let dir = resolved_data_path(&app);
    let rect = native_dock::LogicalRect {
        x,
        y,
        width,
        height,
        viewport_width,
        viewport_height,
    };
    native_dock::attach_and_dock(
        app,
        dir,
        plugin_id,
        rect,
        launch_if_needed.unwrap_or(true),
        locked.unwrap_or(false),
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn native_window_dock_sync(
    app: AppHandle,
    plugin_id: String,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
    visible: bool,
) -> Result<native_dock::NativeWindowDockStatus, String> {
    let dir = resolved_data_path(&app);
    let rect = match (x, y, width, height) {
        (Some(x), Some(y), Some(width), Some(height)) => Some(native_dock::LogicalRect {
            x,
            y,
            width,
            height,
            viewport_width,
            viewport_height,
        }),
        _ => None,
    };
    native_dock::run_serialized(move || {
        native_dock::sync_bounds(&app, &dir, &plugin_id, rect, visible)
    })
    .await?
}

#[tauri::command]
async fn native_window_dock_set_locked(
    app: AppHandle,
    plugin_id: String,
    locked: bool,
) -> Result<native_dock::NativeWindowDockStatus, String> {
    let dir = resolved_data_path(&app);
    native_dock::run_serialized(move || native_dock::set_locked(&app, &dir, &plugin_id, locked))
        .await?
}

#[tauri::command]
async fn native_window_dock_detach(
    app: AppHandle,
    plugin_id: Option<String>,
    restore_focus: Option<bool>,
    hide_target: Option<bool>,
) -> Result<native_dock::NativeWindowDockStatus, String> {
    let dir = resolved_data_path(&app);
    native_dock::run_serialized(move || {
        native_dock::detach(
            &app,
            &dir,
            plugin_id.as_deref(),
            restore_focus.unwrap_or(true),
            hide_target.unwrap_or(false),
            true,
        )
    })
    .await?
}

#[tauri::command]
async fn native_window_dock_ensure_host_fit(
    app: AppHandle,
    plugin_id: String,
    extra_width_logical: f64,
    viewport_width: Option<f64>,
) -> Result<native_dock::NativeHostFitResult, String> {
    let dir = resolved_data_path(&app);
    native_dock::run_serialized(move || {
        native_dock::ensure_host_fit(&app, &dir, &plugin_id, extra_width_logical, viewport_width)
    })
    .await?
}

fn require_embedded_mgr(
    app: &AppHandle,
    plugin_id: &str,
) -> Result<Arc<embedded_webview::EmbeddedWebviewManager>, String> {
    let mgr = app
        .try_state::<Arc<embedded_webview::EmbeddedWebviewManager>>()
        .map(|s| Arc::clone(&*s))
        .ok_or_else(|| "内置浏览器服务尚未就绪".to_string())?;
    mgr.validate_plugin(plugin_id)?;
    Ok(mgr)
}

#[tauri::command]
async fn embedded_webview_status(
    app: AppHandle,
    plugin_id: String,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    Ok(mgr.status_snapshot())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn embedded_webview_open_tab(
    app: AppHandle,
    plugin_id: String,
    space: Option<String>,
    url: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
    activate: Option<bool>,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    let rect = match (x, y, width, height) {
        (Some(x), Some(y), Some(width), Some(height)) => Some(native_dock::LogicalRect {
            x,
            y,
            width,
            height,
            viewport_width,
            viewport_height,
        }),
        _ => None,
    };
    mgr.open_tab(space, url, rect, activate.unwrap_or(true), true)
        .await
}

#[tauri::command]
async fn embedded_webview_switch_tab(
    app: AppHandle,
    plugin_id: String,
    tab_id: String,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.switch_tab(&tab_id)
}

#[tauri::command]
async fn embedded_webview_close_tab(
    app: AppHandle,
    plugin_id: String,
    tab_id: String,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.close_tab(&tab_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn embedded_webview_switch_space(
    app: AppHandle,
    plugin_id: String,
    space: String,
    url: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    let rect = match (x, y, width, height) {
        (Some(x), Some(y), Some(width), Some(height)) => Some(native_dock::LogicalRect {
            x,
            y,
            width,
            height,
            viewport_width,
            viewport_height,
        }),
        _ => None,
    };
    mgr.switch_space(&space, url, rect).await
}

#[tauri::command]
async fn embedded_webview_navigate(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    url: String,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.navigate(tab_id.as_deref(), &url).await
}

#[tauri::command]
async fn embedded_webview_history(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    direction: String,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.history(tab_id.as_deref(), &direction).await
}

/// Called every animation frame by the plugin host: `async` so it runs off the main thread, and
/// `validate_plugin` is served from an mtime-keyed cache (no per-frame disk read / JSON parse).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn embedded_webview_sync_bounds(
    app: AppHandle,
    plugin_id: String,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    viewport_width: Option<f64>,
    viewport_height: Option<f64>,
    visible: bool,
    seq: Option<u64>,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    let rect = match (x, y, width, height) {
        (Some(x), Some(y), Some(width), Some(height)) => Some(native_dock::LogicalRect {
            x,
            y,
            width,
            height,
            viewport_width,
            viewport_height,
        }),
        _ => None,
    };
    Ok(mgr.sync_bounds_with_seq(Some(&plugin_id), rect, visible, seq))
}

#[tauri::command]
async fn embedded_webview_set_locked(
    app: AppHandle,
    plugin_id: String,
    locked: bool,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.set_locked(locked).await
}

#[tauri::command]
async fn embedded_webview_hide_all(
    app: AppHandle,
    plugin_id: String,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    if !embedded_webview::is_valid_plugin_id(&plugin_id) {
        return Err(format!("非法的插件 ID 或保留核心引擎: {}", plugin_id));
    }
    let mgr = app
        .try_state::<Arc<embedded_webview::EmbeddedWebviewManager>>()
        .map(|s| Arc::clone(&*s))
        .ok_or_else(|| "内置浏览器服务尚未就绪".to_string())?;
    mgr.hide_all_internal();
    Ok(mgr.status_snapshot())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn embedded_webview_snapshot(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    max_chars: Option<usize>,
    max_elements: Option<usize>,
    viewport_only: Option<bool>,
    include_frames: Option<bool>,
    include_ax_tree: Option<bool>,
    som: Option<bool>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.snapshot(orlo_core::embedded_browser::BrowserSnapshotReq {
        tab_id,
        max_chars,
        max_elements,
        viewport_only,
        include_frames,
        include_ax_tree,
        som,
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn embedded_webview_act(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    action: Option<String>,
    target_ref: Option<String>,
    selector: Option<String>,
    text: Option<String>,
    key: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    delta_y: Option<f64>,
    timeout_ms: Option<u64>,
    idle_ms: Option<u64>,
    actions: Option<Vec<orlo_core::embedded_browser::BrowserActStep>>,
    snapshot_after: Option<bool>,
    delay_ms: Option<u64>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.act(orlo_core::embedded_browser::BrowserActReq {
        tab_id,
        action: action.unwrap_or_default(),
        target_ref,
        selector,
        text,
        key,
        x,
        y,
        delta_y,
        timeout_ms,
        idle_ms,
        actions,
        snapshot_after,
        delay_ms,
        ..Default::default()
    })
    .await
}

#[tauri::command]
async fn embedded_webview_eval(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    script: String,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.eval(tab_id.as_deref(), &script).await
}

#[tauri::command]
async fn embedded_webview_console(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    clear: Option<bool>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.console(tab_id.as_deref(), clear.unwrap_or(false)).await
}

#[tauri::command]
async fn embedded_webview_network(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    clear: Option<bool>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.network(tab_id.as_deref(), clear.unwrap_or(false)).await
}

#[tauri::command]
async fn embedded_webview_set_viewport(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    mode: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    device_scale_factor: Option<f64>,
    mobile: Option<bool>,
    auto_fit: Option<bool>,
    reset: Option<bool>,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.set_viewport(orlo_core::embedded_browser::BrowserSetViewportReq {
        tab_id,
        mode,
        width,
        height,
        device_scale_factor,
        mobile,
        auto_fit,
        reset,
    })
    .await
}

#[tauri::command]
async fn embedded_webview_screenshot(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    device_scale_factor: Option<f64>,
    mobile: Option<bool>,
    full_page: Option<bool>,
    som: Option<bool>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.screenshot(orlo_core::embedded_browser::BrowserScreenshotReq {
        tab_id,
        width,
        height,
        device_scale_factor,
        mobile,
        full_page,
        som,
    })
    .await
}

#[tauri::command]
async fn embedded_webview_picker(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
    active: bool,
) -> Result<embedded_webview::EmbeddedWebviewState, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.set_picker(tab_id.as_deref(), active).await
}

#[tauri::command]
async fn embedded_webview_poll_picked(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.poll_picked(tab_id.as_deref()).await
}

#[tauri::command]
async fn embedded_webview_devtools(
    app: AppHandle,
    plugin_id: String,
    tab_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let mgr = require_embedded_mgr(&app, &plugin_id)?;
    mgr.open_devtools(tab_id.as_deref()).await
}

#[tauri::command]
fn is_frameless_window(app: AppHandle) -> bool {
    if let Some(win) = app.get_window("main") {
        return !win.is_decorated().unwrap_or(true);
    }
    false
}

#[tauri::command]
fn app_ready(app: AppHandle) {
    inject_backend_endpoint(&app);
    reveal_main_and_close_splash(&app);
}

fn dispatch_drag_drop_to_main_webview(wv: &tauri::Webview<tauri::Wry>, ev: &DragDropEvent) {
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
    if let Ok(js_payload) = serde_json::to_string(&payload) {
        let script = format!(
            "window.dispatchEvent(new CustomEvent('wf:native-drag',{{detail:{}}}));",
            js_payload
        );
        let _ = wv.eval(&script);
    }
}

pub fn run() {
    orlo_core::process_guard::init_process_guard();
    #[cfg(target_os = "windows")]
    configure_webview2_fast_restore_env();
    let acp_mgr = Arc::new(NativeAcpManager::new());

    let app = tauri::Builder::default()
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                        native_dock::resync_current_bounds_async(window.app_handle());
                        embedded_webview::resync_current_bounds_async(window.app_handle());
                    }
                    WindowEvent::Focused(true) => {
                        native_dock::resync_current_bounds_async(window.app_handle());
                        embedded_webview::resync_current_bounds_async(window.app_handle());
                    }
                    WindowEvent::Destroyed => {
                        native_dock::detach_all(window.app_handle(), false, false);
                        embedded_webview::hide_all_for_host(window.app_handle());
                    }
                    WindowEvent::DragDrop(ev) => {
                        if let Some(wv) = window.app_handle().get_webview("main") {
                            dispatch_drag_drop_to_main_webview(&wv, ev);
                        }
                    }
                    _ => {}
                }
            }
        })
        .on_webview_event(|webview, event| {
            // Under Tauri v2 `unstable` multi-webview, child webviews (including `main`)
            // receive OS drops via `WebviewEvent::DragDrop` instead of `WindowEvent::DragDrop`.
            // Guard strictly on `label() == "main"` so embedded browser webviews never get host paths.
            if webview.label() == "main" {
                if let tauri::WebviewEvent::DragDrop(ev) = event {
                    dispatch_drag_drop_to_main_webview(webview, ev);
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
                native_dock::resync_current_bounds_async(app);
                embedded_webview::resync_current_bounds_async(app);
            }
        }))
        .manage(acp_mgr.clone())
        .manage(native_dock::NativeDockState::default())
        // Only the primary Studio webview (`main`) may invoke app commands. Embedded browser
        // child webviews (`emb_*`) must never reach privileged IPC such as
        // `get_backend_endpoint` (master token) or `native_execute_graph_dag`, even if a
        // navigation guard is ever bypassed (defence in depth for the L2 human gate).
        .invoke_handler({
            let inner: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
                Box::new(tauri::generate_handler![
            pick_directory,
            pick_file,
            open_data_dir,
            open_external_url,
            focus_main_window,
            send_desktop_notification,
            save_theme_pref,
            window_start_dragging,
            window_minimize,
            window_toggle_maximize,
            window_close,
            quit_app,
            is_frameless_window,
            app_ready,
            get_backend_endpoint,
            trim_memory,
            native_window_dock_probe,
            native_window_dock_attach,
            native_window_dock_sync,
            native_window_dock_set_locked,
            native_window_dock_detach,
            native_window_dock_ensure_host_fit,
            embedded_webview_status,
            embedded_webview_open_tab,
            embedded_webview_switch_tab,
            embedded_webview_close_tab,
            embedded_webview_switch_space,
            embedded_webview_navigate,
            embedded_webview_history,
            embedded_webview_sync_bounds,
            embedded_webview_set_locked,
            embedded_webview_hide_all,
            embedded_webview_snapshot,
            embedded_webview_act,
            embedded_webview_eval,
            embedded_webview_console,
            embedded_webview_network,
            embedded_webview_set_viewport,
            embedded_webview_screenshot,
            embedded_webview_picker,
            embedded_webview_poll_picked,
            embedded_webview_devtools,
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
            ]);
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                if invoke.message.webview_ref().label() != "main" {
                    invoke
                        .resolver
                        .reject("forbidden: app commands are restricted to the main Studio webview");
                    return true;
                }
                inner(invoke)
            }
        })
        .setup(move |app| {
            native_dock::register_main_owner_hwnd(app.handle());
            let initial_theme = load_theme_pref(app.handle());
            apply_splash_theme(app.handle(), &initial_theme);
            apply_window_backdrop_theme(app.handle(), &initial_theme);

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
            let emb_mgr = embedded_webview::EmbeddedWebviewManager::new(
                app.handle().clone(),
                data_dir.clone(),
                Some(bound_addr.port()),
            );
            app.manage(emb_mgr.clone());
            let upstream = Arc::new(StaticUpstream(None));
            let server_cfg = ServerConfig {
                data_dir,
                access_token: Some(token),
                upstream,
                web_dist_dir: None,
                acp_manager: Some(acp_mgr.clone()),
                supervisor: Some(supervisor),
                embedded_browser: Some(emb_mgr),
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
                        if let Some(win) = app.get_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                            native_dock::resync_current_bounds_async(app);
                            embedded_webview::resync_current_bounds_async(app);
                        }
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(win) = app.get_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                            native_dock::resync_current_bounds_async(app);
                            embedded_webview::resync_current_bounds_async(app);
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

            let app_for_notif = app.handle().clone();
            let _ = app.notification().on_action(move |performed| {
                let nav_val = performed
                    .notification()
                    .and_then(|n| n.extra().get("nav").cloned())
                    .unwrap_or(serde_json::Value::Null);
                let app_on_main = app_for_notif.clone();
                let app_fallback = app_for_notif.clone();
                let nav_for_main = nav_val.clone();
                if app_for_notif
                    .run_on_main_thread(move || {
                        restore_and_focus_main_window(&app_on_main);
                        if let Some(wv) = app_on_main.get_webview("main") {
                            if let Ok(nav_json) = serde_json::to_string(&nav_for_main) {
                                let js = format!(
                                    "if(window.__onDesktopNotificationClick){{window.__onDesktopNotificationClick({0});}}else{{window.dispatchEvent(new CustomEvent('wf:notification-navigate',{{detail:{0}}}));}}",
                                    nav_json
                                );
                                let _ = wv.eval(&js);
                            }
                        }
                    })
                    .is_err()
                {
                    restore_and_focus_main_window(&app_fallback);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Orlo Tauri v2 application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            native_dock::detach_all(app_handle, false, false);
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
