//! Plugin-agnostic Tauri v2 Native Child WebView2 + COM CDP Engine (`embeddedWebview`).
//!
//! Architectural & security invariants:
//! - `capabilities/default.json` scopes Tauri IPC strictly to `"webviews": ["main"]`, so every
//!   child webview created here (`wf_emb_<tab_id>`) receives **ZERO** Tauri IPC capabilities.
//! - Every Tauri command validates `plugin_id` against `load_tools_merged(&data_dir)`, requiring
//!   an enabled non-core plugin with `embedded_webview.enabled == true`.
//! - Every URL passes `orlo_core::embedded_browser::validate_browser_url_for_server` (only
//!   `http://`, `https://`, and `about:blank`), both upfront and inside `on_navigation`.
//! - Each Space (`sanitize_space_id`) uses its own persistent `WebviewBuilder::data_directory`
//!   under `<data_dir>/runs/browser_profiles/<space>/`.
//! - Native JS dialogs (`alert`/`confirm`/`prompt`/`beforeunload`) are intercepted via
//!   `ScriptDialogOpening` so pages never freeze COM/CDP with blocking modal OS dialogs.
//! - Never enables `--remote-debugging-port` or `--enable-automation`; AI actions run via
//!   in-process Windows COM `ICoreWebView2::ExecuteScript` & `CallDevToolsProtocolMethod`.

mod actions;
#[cfg(target_os = "windows")]
mod com;
mod state;
#[cfg(test)]
mod tests;

#[allow(unused_imports)]
pub use state::{
    build_eval_wrapper_script, build_init_script, is_valid_plugin_id,
    validate_embedded_webview_plugin, DialogPolicyConfig, EmbeddedDialogInfo, EmbeddedDownloadInfo,
    EmbeddedWebviewState, EmbeddedWebviewTab,
};

use crate::native_dock::{main_owner_client_metrics, LogicalRect};
use orlo_core::embedded_browser::{
    compute_auto_fit_zoom, compute_fixed_fit_zoom, sanitize_space_id,
    validate_browser_url_for_server, BrowserActReq, BrowserErrorCode, BrowserFuture,
    BrowserOpenTabReq, BrowserScreenshotReq, BrowserSetViewportReq, BrowserSnapshotReq,
    EmbeddedBrowserHost,
};
use serde_json::{json, Value};
use state::{
    compute_embedded_physical_rect, now_ms, EmbeddedInner, PluginValidationCache, TabRecord,
    DEFAULT_TAB_RECT, EMBEDDED_EVENT_NAME, MAX_EMBEDDED_TABS,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Rect, Size};

type ShieldRefs = Arc<tokio::sync::Mutex<HashMap<String, usize>>>;

async fn exec_script_on(wv: &tauri::Webview, script: &str) -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    {
        com::exec_script_json(wv, script).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (wv, script);
        Err(BrowserErrorCode::Unsupported.err("当前平台暂不支持 WebView2 脚本执行"))
    }
}

/// Decrements the per-webview pass-through refcount and disables the page shield pass-through
/// only on the 1 -> 0 transition (serialized under the async mutex to keep toggle ordering).
async fn shield_release_and_sync(
    refs: ShieldRefs,
    app: AppHandle,
    label: String,
    release_js: String,
) {
    let mut map = refs.lock().await;
    let reached_zero = match map.get_mut(&label) {
        Some(c) => {
            *c = c.saturating_sub(1);
            *c == 0
        }
        None => false,
    };
    if reached_zero {
        map.remove(&label);
        if let Some(wv) = app.get_webview(&label) {
            let _ = exec_script_on(&wv, &release_js).await;
        }
    }
}

/// RAII guard for a transient shield pass-through. `release().await` on the normal path; if the
/// owning future is dropped/cancelled, `Drop` schedules the release so the refcount never leaks.
pub(super) struct ShieldPassGuard {
    refs: ShieldRefs,
    app: AppHandle,
    label: String,
    release_js: String,
    armed: bool,
}

impl ShieldPassGuard {
    pub(super) async fn release(mut self) {
        self.armed = false;
        shield_release_and_sync(
            Arc::clone(&self.refs),
            self.app.clone(),
            self.label.clone(),
            self.release_js.clone(),
        )
        .await;
    }
}

impl Drop for ShieldPassGuard {
    fn drop(&mut self) {
        if self.armed {
            self.armed = false;
            tauri::async_runtime::spawn(shield_release_and_sync(
                Arc::clone(&self.refs),
                self.app.clone(),
                std::mem::take(&mut self.label),
                std::mem::take(&mut self.release_js),
            ));
        }
    }
}

enum OpenPlan {
    Reuse {
        tab_id: String,
        label: String,
    },
    Create {
        tab_id: String,
        label: String,
        init_rect: LogicalRect,
    },
}

pub struct EmbeddedWebviewManager {
    pub(super) app: AppHandle,
    pub(super) data_dir: PathBuf,
    pub(super) self_server_port: Option<u16>,
    inner: Mutex<EmbeddedInner>,
    /// Page helper rendered with the per-session lock token.
    init_script: String,
    /// JSON string literal of the per-session lock token (never exposed via state/events).
    pub(super) lock_token_json: String,
    shield_refs: ShieldRefs,
    plugin_cache: Mutex<PluginValidationCache>,
    /// Serializes child WebView2 creation (`main_win.add_child` / `wait_with_pump`) so
    /// concurrent `open_tab` calls never overlap nested Win32 message pumps on the UI thread.
    create_lock: tokio::sync::Mutex<()>,
    /// `(space, url)` popup requests from `on_new_window`, opened as managed tabs by a worker.
    popup_tx: tokio::sync::mpsc::UnboundedSender<(String, String)>,
}

impl EmbeddedWebviewManager {
    pub fn new(app: AppHandle, data_dir: PathBuf, self_server_port: Option<u16>) -> Arc<Self> {
        let inner = EmbeddedInner::new_with_discovered_spaces(&data_dir);
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let lock_token_json = serde_json::to_string(&token).unwrap_or_else(|_| "\"\"".to_string());
        let (popup_tx, mut popup_rx) =
            tokio::sync::mpsc::unbounded_channel::<(String, String)>();
        let mgr = Arc::new(Self {
            app,
            data_dir,
            self_server_port,
            inner: Mutex::new(inner),
            init_script: build_init_script(&token),
            lock_token_json,
            shield_refs: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            plugin_cache: Mutex::new(PluginValidationCache::default()),
            create_lock: tokio::sync::Mutex::new(()),
            popup_tx,
        });
        let weak = Arc::downgrade(&mgr);
        tauri::async_runtime::spawn(async move {
            while let Some((space, url)) = popup_rx.recv().await {
                let Some(m) = weak.upgrade() else { break };
                if let Err(e) = m.open_tab(Some(space), Some(url), None, true, true).await {
                    eprintln!("[embedded_webview] popup -> managed tab failed: {}", e);
                }
            }
        });
        mgr
    }

    /// Poison-tolerant state lock (a panicked holder never wedges the browser).
    pub(self) fn lock_inner(&self) -> MutexGuard<'_, EmbeddedInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_js(&self, locked: bool) -> String {
        format!(
            "window.__wf_emb && window.__wf_emb.setInputLocked({}, {})",
            locked, self.lock_token_json
        )
    }

    fn passthrough_js(&self, pass: bool) -> String {
        format!(
            "window.__wf_emb && window.__wf_emb.setShieldPassThrough({}, {})",
            pass, self.lock_token_json
        )
    }

    pub fn validate_plugin(&self, plugin_id: &str) -> Result<String, String> {
        self.plugin_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .validate(&self.data_dir, plugin_id, Instant::now())
    }

    pub fn status_snapshot(&self) -> EmbeddedWebviewState {
        self.lock_inner().snapshot_state()
    }

    pub(super) fn emit_event(&self, kind: &str, tab_id: Option<&str>) {
        let status = self.status_snapshot();
        let _ = self.app.emit(
            EMBEDDED_EVENT_NAME,
            json!({
                "kind": kind,
                "tab_id": tab_id,
                "status": status,
            }),
        );
    }

    /// Offloads `app.emit` onto the async runtime for synchronous WebView2 COM callbacks so
    /// nested `wait_with_pump` message loops on the UI thread never contend on Tauri's webview map.
    fn emit_event_async(&self, kind: &'static str, tab_id: Option<&str>) {
        let status = self.status_snapshot();
        let app = self.app.clone();
        let tid = tab_id.map(str::to_string);
        tauri::async_runtime::spawn(async move {
            let _ = app.emit(
                EMBEDDED_EVENT_NAME,
                json!({
                    "kind": kind,
                    "tab_id": tid,
                    "status": status,
                }),
            );
        });
    }

    fn emit_host_panel_event(
        &self,
        kind: &str,
        reveal: bool,
        force: bool,
        reason: &str,
        tab_id: Option<&str>,
        plugin_id: Option<&str>,
    ) {
        let status = self.status_snapshot();
        let target_tid = tab_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(status.active_tab_id.as_deref());
        let tab_url = target_tid
            .and_then(|tid| status.tabs.iter().find(|t| t.tab_id == tid))
            .map(|t| t.url.clone())
            .filter(|u| !u.trim().is_empty());
        let clean_pid = plugin_id
            .map(str::trim)
            .filter(|s| !s.is_empty() && is_valid_plugin_id(s));
        let _ = self.app.emit(
            EMBEDDED_EVENT_NAME,
            json!({
                "kind": kind,
                "reveal": reveal,
                "force": force,
                "reason": reason,
                "tab_id": target_tid,
                "url": tab_url,
                "plugin_id": clean_pid,
                "status": status,
            }),
        );
    }

    pub fn set_panel_visibility_from_host(
        &self,
        visible: bool,
        tab_id: Option<&str>,
        plugin_id: Option<&str>,
    ) -> Result<Value, String> {
        if visible {
            if let Some(tid) = tab_id.map(str::trim).filter(|s| !s.is_empty()) {
                let _ = self.switch_tab(tid)?;
            }
            let st = self.status_snapshot();
            self.emit_host_panel_event(
                "ai_reveal",
                true,
                true,
                "explicit_show",
                st.active_tab_id.as_deref(),
                plugin_id,
            );
            Ok(json!({
                "ok": true,
                "visible": true,
                "panel_action": "show",
                "status": st,
            }))
        } else {
            self.hide_all_internal();
            self.emit_host_panel_event("ai_hide", false, true, "explicit_hide", None, plugin_id);
            let st = self.status_snapshot();
            Ok(json!({
                "ok": true,
                "visible": false,
                "panel_action": "hide",
                "status": st,
            }))
        }
    }

    /// Returns `((px, py, pw, ph), owner_visible)` or `None` when the rect must be hidden.
    fn compute_physical_bounds(&self, rect: LogicalRect) -> Option<((i32, i32, u32, u32), bool)> {
        let (client_w, client_h, scale, owner_vis) = main_owner_client_metrics(&self.app)?;
        let bounds = compute_embedded_physical_rect(rect, client_w, client_h, scale)?;
        Some((bounds, owner_vis))
    }

    fn default_rect_for_owner(&self) -> LogicalRect {
        if let Some((cw, ch, scale, _)) = main_owner_client_metrics(&self.app) {
            let s = if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            };
            let logical_cw = (cw as f64) / s;
            let logical_ch = (ch as f64) / s;
            return LogicalRect {
                x: 0.0,
                y: 0.0,
                width: logical_cw.clamp(320.0, 1280.0),
                height: logical_ch.clamp(240.0, 800.0),
                viewport_width: Some(logical_cw),
                viewport_height: Some(logical_ch),
            };
        }
        DEFAULT_TAB_RECT
    }

    pub(super) fn current_slot_css_size(&self) -> (f64, f64) {
        let Some((_, _, scale, _)) = main_owner_client_metrics(&self.app) else {
            return (0.0, 0.0);
        };
        let safe_s = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };
        let last_rect = self.lock_inner().last_rect;
        if let Some(r) = last_rect {
            if let Some(((_, _, pw, ph), _)) = self.compute_physical_bounds(r) {
                return ((pw as f64) / safe_s, (ph as f64) / safe_s);
            }
        }
        (0.0, 0.0)
    }

    pub(super) fn apply_visibility_and_bounds(&self) {
        let scale = main_owner_client_metrics(&self.app)
            .map(|(_, _, s, _)| if s.is_finite() && s > 0.0 { s } else { 1.0 })
            .unwrap_or(1.0);
        let (
            active_tab_id,
            active_label,
            all_labels,
            last_rect,
            want_visible,
            vp_snapshot,
            active_overflow,
            prev_zoom,
            prev_applied_active,
            prev_applied_bounds,
            prev_applied_visible,
        ) = {
            let g = self.lock_inner();
            let active = g.active_tab();
            let active_id = active.map(|t| t.tab_id.clone());
            let active_lbl = active.map(|t| t.label.clone());
            let overflow = active.and_then(|t| t.measured_overflow_width);
            let pzoom = active.and_then(|t| t.last_applied_zoom);
            let vp = active
                .map(|t| t.viewport.clone())
                .unwrap_or_else(|| g.default_viewport.clone());
            let all: Vec<String> = g.tabs.iter().map(|t| t.label.clone()).collect();
            (
                active_id,
                active_lbl,
                all,
                g.last_rect,
                g.visible,
                vp,
                overflow,
                pzoom,
                g.last_applied_active.clone(),
                g.last_applied_bounds,
                g.last_applied_visible,
            )
        };

        let bounds_opt = last_rect.and_then(|r| self.compute_physical_bounds(r));
        let can_show = want_visible && bounds_opt.map(|(_, vis)| vis).unwrap_or(false);
        let next_phys_bounds = bounds_opt.map(|(b, _)| b);

        let mut target_zoom = 1.0;
        let mut slot_dims: Option<(u32, u32)> = None;
        if let Some(((_, _, pw, ph), _)) = bounds_opt {
            let slot_css_w = (pw as f64) / scale;
            let slot_css_h = (ph as f64) / scale;
            slot_dims = Some((
                slot_css_w.round().max(1.0) as u32,
                slot_css_h.round().max(1.0) as u32,
            ));
            target_zoom = if vp_snapshot.mode == "fixed" {
                if vp_snapshot.auto_fit {
                    vp_snapshot
                        .width
                        .map(|tw| compute_fixed_fit_zoom(slot_css_w, tw))
                        .unwrap_or(1.0)
                } else {
                    1.0
                }
            } else if vp_snapshot.auto_fit {
                active_overflow
                    .map(|sw| compute_auto_fit_zoom(slot_css_w, sw))
                    .unwrap_or(1.0)
            } else {
                1.0
            };
        }

        let need_zoom_update = active_tab_id.is_some()
            && prev_zoom
                .map(|z| (z - target_zoom).abs() > 0.005)
                .unwrap_or(target_zoom != 1.0);

        {
            let mut g = self.lock_inner();
            if let Some((sw, sh)) = slot_dims {
                g.default_viewport.slot_width = Some(sw);
                g.default_viewport.slot_height = Some(sh);
                for tab in &mut g.tabs {
                    tab.viewport.slot_width = Some(sw);
                    tab.viewport.slot_height = Some(sh);
                }
            }
            if let Some(ref tid) = active_tab_id {
                if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == *tid) {
                    tab.viewport.effective_zoom = target_zoom;
                    if need_zoom_update {
                        tab.last_applied_zoom = Some(target_zoom);
                    }
                }
            }
            g.last_applied_active = active_label.clone();
            g.last_applied_bounds = if can_show { next_phys_bounds } else { None };
            g.last_applied_visible = can_show;
        }

        if can_show
            && prev_applied_visible
            && prev_applied_active == active_label
            && !need_zoom_update
        {
            if prev_applied_bounds == next_phys_bounds {
                return;
            }
            if let (Some(ref lbl), Some((px, py, pw, ph))) = (&active_label, next_phys_bounds) {
                if let Some(wv) = self.app.get_webview(lbl) {
                    let _ = wv.set_bounds(Rect {
                        position: Position::Physical(PhysicalPosition::new(px, py)),
                        size: Size::Physical(PhysicalSize::new(pw, ph)),
                    });
                }
            }
            return;
        }

        for lbl in &all_labels {
            let Some(wv) = self.app.get_webview(lbl) else {
                continue;
            };
            let is_active = active_label.as_deref() == Some(lbl.as_str());
            if is_active && can_show {
                if let Some((px, py, pw, ph)) = next_phys_bounds {
                    let _ = wv.set_bounds(Rect {
                        position: Position::Physical(PhysicalPosition::new(px, py)),
                        size: Size::Physical(PhysicalSize::new(pw, ph)),
                    });
                }
                #[cfg(target_os = "windows")]
                if need_zoom_update {
                    com::set_zoom_factor_now(&wv, target_zoom);
                }
                let _ = wv.show();
            } else {
                let _ = wv.hide();
            }
        }
    }

    fn spawn_viewport_reconcile(&self, tab_id: String, reset_zoom_first: bool, delay_ms: u64) {
        let gen = {
            let mut g = self.lock_inner();
            g.resize_probe_gen = g.resize_probe_gen.wrapping_add(1);
            g.resize_probe_gen
        };
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            let Some(mgr) = app
                .try_state::<Arc<EmbeddedWebviewManager>>()
                .map(|s| Arc::clone(&*s))
            else {
                return;
            };
            let (gen_ok, vp, overflow_w) = {
                let g = mgr.lock_inner();
                let tab_opt = g.tabs.iter().find(|t| t.tab_id == tab_id);
                let ov = tab_opt.and_then(|t| t.measured_overflow_width);
                let vp = tab_opt
                    .map(|t| t.viewport.clone())
                    .unwrap_or_else(|| g.default_viewport.clone());
                (g.resize_probe_gen == gen, vp, ov)
            };
            if !gen_ok {
                return;
            }
            if vp.mode == "fixed" {
                if let Ok((_, wv)) = mgr.webview_for(Some(&tab_id)) {
                    let (slot_w, _) = mgr.current_slot_css_size();
                    let _ = mgr
                        .apply_viewport_to_webview(&wv, &vp, slot_w, overflow_w)
                        .await;
                }
            } else if vp.auto_fit {
                mgr.probe_and_auto_fit_tab(&tab_id, reset_zoom_first).await;
            }
        });
    }

    pub fn resync_current_bounds(&self) {
        let empty = self.lock_inner().tabs.is_empty();
        if empty {
            return;
        }
        self.apply_visibility_and_bounds();
    }

    pub fn hide_all_internal(&self) {
        {
            let mut g = self.lock_inner();
            g.visible = false;
            g.picker_active = false;
        }
        self.apply_visibility_and_bounds();
    }

    pub fn sync_bounds_with_seq(
        &self,
        plugin_id: Option<&str>,
        rect: Option<LogicalRect>,
        visible: bool,
        seq: Option<u64>,
    ) -> EmbeddedWebviewState {
        let prev_slot_w = {
            let mut g = self.lock_inner();
            if !g.accept_bounds_seq(plugin_id, seq) {
                return g.snapshot_state();
            }
            let prev = g.default_viewport.slot_width;
            if let Some(r) = rect {
                g.last_rect = Some(r);
            }
            g.visible = visible;
            prev
        };
        self.apply_visibility_and_bounds();
        if visible {
            let maybe_reprobe = {
                let g = self.lock_inner();
                let vp = g.tab_viewport(None);
                if vp.mode == "auto" && vp.auto_fit {
                    let cur_w = g.default_viewport.slot_width;
                    let changed = match (prev_slot_w, cur_w) {
                        (Some(a), Some(b)) => a.abs_diff(b) > 24,
                        (None, Some(_)) => true,
                        _ => false,
                    };
                    if changed {
                        g.active_tab_id.clone()
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(tid) = maybe_reprobe {
                self.spawn_viewport_reconcile(tid, false, 180);
            }
        }
        self.status_snapshot()
    }

    pub async fn open_tab(
        self: &Arc<Self>,
        space: Option<String>,
        url: Option<String>,
        rect: Option<LogicalRect>,
        activate: bool,
        new_tab: bool,
    ) -> Result<EmbeddedWebviewState, String> {
        let target_space = match space.as_deref() {
            Some(s) => sanitize_space_id(s).map_err(|e| BrowserErrorCode::InvalidInput.err(e))?,
            None => self.lock_inner().active_space.clone(),
        };
        let requested_url = url.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let safe_url = match requested_url {
            Some(u) => validate_browser_url_for_server(u, self.self_server_port)
                .map_err(|e| BrowserErrorCode::InvalidInput.err(e))?,
            None => "about:blank".to_string(),
        };

        let plan = {
            let mut g = self.lock_inner();
            if let Some(r) = rect {
                g.last_rect = Some(r);
                g.visible = true;
            }
            g.spaces.insert(target_space.clone());
            let existing = if new_tab {
                None
            } else {
                g.tabs
                    .iter()
                    .find(|t| t.space == target_space)
                    .map(|t| (t.tab_id.clone(), t.label.clone()))
            };
            match existing {
                Some((tid, lbl)) => {
                    if activate {
                        g.active_space = target_space.clone();
                        g.active_tab_id = Some(tid.clone());
                    }
                    OpenPlan::Reuse {
                        tab_id: tid,
                        label: lbl,
                    }
                }
                None => {
                    if !cfg!(target_os = "windows") {
                        return Err(BrowserErrorCode::Unsupported
                            .err("内置原生子 WebView2 仅支持 Windows 桌面端"));
                    }
                    if g.tabs.len() >= MAX_EMBEDDED_TABS {
                        return Err(BrowserErrorCode::InvalidInput.err(format!(
                            "已达到内置浏览器标签页上限（{}），请先关闭部分标签页",
                            MAX_EMBEDDED_TABS
                        )));
                    }
                    let (tid, lbl) = g.alloc_tab_id();
                    let r = rect.or(g.last_rect);
                    let inherited_vp = g.default_viewport.clone();
                    let title = if safe_url == "about:blank" {
                        "新标签页".to_string()
                    } else {
                        safe_url.clone()
                    };
                    g.tabs.push(TabRecord {
                        tab_id: tid.clone(),
                        label: lbl.clone(),
                        space: target_space.clone(),
                        url: safe_url.clone(),
                        title,
                        loading: true,
                        can_go_back: false,
                        can_go_forward: false,
                        console_error_count: 0,
                        viewport: inherited_vp,
                        measured_overflow_width: None,
                        last_applied_zoom: None,
                        ax_refs: HashMap::new(),
                    });
                    OpenPlan::Create {
                        tab_id: tid,
                        label: lbl,
                        init_rect: r.unwrap_or(DEFAULT_TAB_RECT),
                    }
                }
            }
        };

        let (tab_id, label, init_rect) = match plan {
            OpenPlan::Reuse { tab_id, label } => {
                if requested_url.is_some() {
                    self.wait_for_webview(&tab_id, &label, Duration::from_secs(10))
                        .await?;
                    self.navigate(Some(&tab_id), &safe_url).await?;
                }
                self.apply_visibility_and_bounds();
                self.emit_event("tabs_changed", Some(&tab_id));
                return Ok(self.status_snapshot());
            }
            OpenPlan::Create {
                tab_id,
                label,
                init_rect,
            } => (tab_id, label, init_rect),
        };

        let need_default_rect = rect.is_none() && self.lock_inner().last_rect.is_none();
        let init_rect = if need_default_rect {
            let r = self.default_rect_for_owner();
            let mut g = self.lock_inner();
            let chosen = g.last_rect.unwrap_or(r);
            g.last_rect = Some(chosen);
            chosen
        } else {
            init_rect
        };
        self.emit_event("tabs_changed", Some(&tab_id));
        let create_res = {
            let _create_guard = self.create_lock.lock().await;
            self.create_tab_webview(&tab_id, &label, &target_space, &safe_url, init_rect)
                .await
        };
        if let Err(e) = create_res {
            self.lock_inner().remove_tab(&tab_id);
            self.emit_event("tabs_changed", None);
            return Err(e);
        }

        let still_open = {
            let mut g = self.lock_inner();
            let exists = match g.tabs.iter_mut().find(|t| t.tab_id == tab_id) {
                Some(tab) => {
                    if safe_url == "about:blank" {
                        tab.loading = false;
                    }
                    true
                }
                None => false,
            };
            if exists && (activate || g.active_tab_id.is_none()) {
                g.active_space = target_space.clone();
                g.active_tab_id = Some(tab_id.clone());
            }
            exists
        };
        if !still_open {
            if let Some(wv) = self.app.get_webview(&label) {
                let _ = wv.close();
            }
            return Err(BrowserErrorCode::TabNotFound.err("标签页在创建过程中已被关闭"));
        }

        #[cfg(target_os = "windows")]
        {
            self.install_history_listener(&tab_id, &label);
            self.install_script_dialog_handler(&tab_id, &label);
        }
        self.reassert_lock_state(&tab_id).await;
        self.apply_visibility_and_bounds();
        self.emit_event("tabs_changed", Some(&tab_id));
        Ok(self.status_snapshot())
    }

    async fn wait_for_webview(
        &self,
        tab_id: &str,
        label: &str,
        timeout: Duration,
    ) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.app.get_webview(label).is_some() {
                return Ok(());
            }
            let exists = self.lock_inner().tabs.iter().any(|t| t.tab_id == tab_id);
            if !exists {
                return Err(BrowserErrorCode::TabNotFound.err(format!("未找到标签页: {}", tab_id)));
            }
            if Instant::now() >= deadline {
                return Err(
                    BrowserErrorCode::NotReady.err("标签页 WebView 仍在创建中，请稍后重试")
                );
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn create_tab_webview(
        self: &Arc<Self>,
        tab_id: &str,
        label: &str,
        space: &str,
        safe_url: &str,
        init_rect: LogicalRect,
    ) -> Result<(), String> {
        let (px, py, pw, ph) = self
            .compute_physical_bounds(init_rect)
            .map(|(b, _)| b)
            .unwrap_or((400, 80, 600, 600));
        let parsed_url = url::Url::parse(safe_url).map_err(|e| {
            BrowserErrorCode::InvalidInput.err(format!("URL 解析失败 '{}': {}", safe_url, e))
        })?;
        let profile_dir = self
            .data_dir
            .join("runs")
            .join("browser_profiles")
            .join(space);
        let _ = std::fs::create_dir_all(&profile_dir);

        let app_for_spawn = self.app.clone();
        let label_for_spawn = label.to_string();
        let init_script = self.init_script.clone();
        let weak_load = Arc::downgrade(self);
        let weak_dl = Arc::downgrade(self);
        let tid_load = tab_id.to_string();
        let tid_dl = tab_id.to_string();
        let popup_tx = self.popup_tx.clone();
        let popup_space = space.to_string();
        let blocked_port = self.self_server_port;

        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let main_win = app_for_spawn
                .get_window("main")
                .ok_or_else(|| BrowserErrorCode::NotReady.err("无法获取主窗口实例"))?;
            let builder = tauri::webview::WebviewBuilder::<tauri::Wry>::new(
                label_for_spawn.clone(),
                tauri::WebviewUrl::External(parsed_url),
            )
            .data_directory(profile_dir)
            .initialization_script(init_script)
            .on_navigation(move |nav_url| {
                validate_browser_url_for_server(nav_url.as_str(), blocked_port).is_ok()
            })
            .on_new_window(move |new_url, _features| {
                if let Ok(safe) = validate_browser_url_for_server(new_url.as_str(), blocked_port) {
                    if safe != "about:blank" {
                        let _ = popup_tx.send((popup_space.clone(), safe));
                    }
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .on_download(move |_wv, event| {
                if let Some(mgr) = weak_dl.upgrade() {
                    mgr.handle_download_event(&tid_dl, event);
                }
                true
            })
            .on_page_load(move |_wv, payload| {
                let Some(mgr) = weak_load.upgrade() else {
                    return;
                };
                let finished = matches!(payload.event(), tauri::webview::PageLoadEvent::Finished);
                mgr.handle_page_load(&tid_load, payload.url().to_string(), finished);
            });

            let wv = main_win
                .add_child(
                    builder,
                    Position::Physical(PhysicalPosition::new(px, py)),
                    Size::Physical(PhysicalSize::new(pw, ph)),
                )
                .map_err(|e| {
                    BrowserErrorCode::Internal.err(format!("创建内置子 WebView2 失败: {}", e))
                })?;
            let _ = wv.hide();
            Ok(())
        })
        .await
        .map_err(|e| BrowserErrorCode::Internal.err(format!("创建子 WebView2 任务异常: {}", e)))?
    }

    fn handle_page_load(self: &Arc<Self>, tab_id: &str, url: String, finished: bool) {
        {
            let mut g = self.lock_inner();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tab_id) {
                tab.url = url;
                tab.loading = !finished;
                if finished {
                    tab.measured_overflow_width = None;
                }
            }
        }
        self.emit_event_async("page_load", Some(tab_id));
        if finished {
            let mgr = Arc::clone(self);
            let tid = tab_id.to_string();
            tauri::async_runtime::spawn(async move {
                mgr.refresh_tab_metadata(&tid).await;
                mgr.reassert_lock_state(&tid).await;
                let vp = mgr.lock_inner().tab_viewport(Some(&tid));
                if vp.mode == "fixed" {
                    if let Ok((_, wv)) = mgr.webview_for(Some(&tid)) {
                        let (slot_w, _) = mgr.current_slot_css_size();
                        let _ = mgr.apply_viewport_to_webview(&wv, &vp, slot_w, None).await;
                    }
                } else if vp.auto_fit {
                    mgr.probe_and_auto_fit_tab(&tid, true).await;
                }
                mgr.emit_event("page_load", Some(&tid));
            });
        }
    }

    fn handle_download_event(&self, tab_id: &str, event: tauri::webview::DownloadEvent<'_>) {
        let ts = now_ms();
        let changed = {
            let mut g = self.lock_inner();
            match event {
                tauri::webview::DownloadEvent::Requested { url, destination } => {
                    g.record_download_requested(tab_id, url.as_str(), destination.as_path(), ts);
                    true
                }
                tauri::webview::DownloadEvent::Finished { url, path, success } => {
                    g.record_download_finished(tab_id, url.as_str(), path.as_deref(), success, ts);
                    true
                }
                _ => false,
            }
        };
        if changed {
            self.emit_event_async("download", Some(tab_id));
        }
    }

    #[cfg(target_os = "windows")]
    fn install_history_listener(self: &Arc<Self>, tab_id: &str, label: &str) {
        let Some(wv) = self.app.get_webview(label) else {
            return;
        };
        let weak = Arc::downgrade(self);
        let tid = tab_id.to_string();
        let _ = com::register_history_listener(
            &wv,
            Box::new(move |back, fwd| {
                if let Some(m) = weak.upgrade() {
                    m.on_history_changed(&tid, back, fwd);
                }
            }),
        );
    }

    #[cfg(target_os = "windows")]
    fn install_script_dialog_handler(self: &Arc<Self>, tab_id: &str, label: &str) {
        let Some(wv) = self.app.get_webview(label) else {
            return;
        };
        let weak = Arc::downgrade(self);
        let tid = tab_id.to_string();
        let _ = com::register_script_dialog_handler(
            &wv,
            Box::new(move |kind, uri, message, default_text| {
                let Some(m) = weak.upgrade() else {
                    return (kind == "alert", None);
                };
                let ts = now_ms();
                let (accepted, resp_text) = {
                    let mut g = m.lock_inner();
                    let (acc, text) = g.dialog_policy.decide(kind, &default_text);
                    g.record_dialog(
                        &tid,
                        kind,
                        uri,
                        message,
                        default_text,
                        acc,
                        text.clone(),
                        ts,
                    );
                    (acc, text)
                };
                m.emit_event_async("dialog", Some(&tid));
                (accepted, resp_text)
            }),
        );
    }

    #[cfg(target_os = "windows")]
    fn on_history_changed(self: &Arc<Self>, tab_id: &str, can_back: bool, can_fwd: bool) {
        let changed = {
            let mut g = self.lock_inner();
            match g.tabs.iter_mut().find(|t| t.tab_id == tab_id) {
                Some(tab) => {
                    let c = tab.can_go_back != can_back || tab.can_go_forward != can_fwd;
                    tab.can_go_back = can_back;
                    tab.can_go_forward = can_fwd;
                    c
                }
                None => return,
            }
        };
        if changed {
            self.emit_event_async("history_changed", Some(tab_id));
        }
        let mgr = Arc::clone(self);
        let tid = tab_id.to_string();
        tauri::async_runtime::spawn(async move {
            mgr.refresh_tab_metadata(&tid).await;
            mgr.emit_event("history_changed", Some(&tid));
        });
    }

    async fn reassert_lock_state(&self, tab_id: &str) {
        let locked = self.lock_inner().locked;
        if !locked {
            return;
        }
        let Ok((_, wv)) = self.webview_for(Some(tab_id)) else {
            return;
        };
        let _ = self.exec_script_raw(&wv, &self.lock_js(true)).await;
        let refs = self
            .shield_refs
            .lock()
            .await
            .get(wv.label())
            .copied()
            .unwrap_or(0);
        if refs > 0 {
            let _ = self.exec_script_raw(&wv, &self.passthrough_js(true)).await;
        }
    }

    pub(super) async fn acquire_shield_passthrough(&self, wv: &tauri::Webview) -> ShieldPassGuard {
        let label = wv.label().to_string();
        let mut map = self.shield_refs.lock().await;
        let count = map.entry(label.clone()).or_insert(0);
        *count += 1;
        let first = *count == 1;
        let guard = ShieldPassGuard {
            refs: Arc::clone(&self.shield_refs),
            app: self.app.clone(),
            label,
            release_js: self.passthrough_js(false),
            armed: true,
        };
        if first {
            let js = format!(
                "window.__wf_emb && (window.__wf_emb.setInputLocked(true, {t}), window.__wf_emb.setShieldPassThrough(true, {t}))",
                t = self.lock_token_json
            );
            let _ = self.exec_script_raw(wv, &js).await;
        }
        drop(map);
        guard
    }

    pub fn switch_tab(&self, tab_id: &str) -> Result<EmbeddedWebviewState, String> {
        let tid = tab_id.trim();
        if tid.is_empty() {
            return Err(BrowserErrorCode::InvalidInput.err("tab_id 不能为空"));
        }
        {
            let mut g = self.lock_inner();
            let Some(tab) = g.tabs.iter().find(|t| t.tab_id == tid) else {
                return Err(BrowserErrorCode::TabNotFound.err(format!("未找到标签页: {}", tid)));
            };
            g.active_space = tab.space.clone();
            g.active_tab_id = Some(tid.to_string());
            g.picker_active = false;
        }
        self.apply_visibility_and_bounds();
        self.spawn_viewport_reconcile(tid.to_string(), false, 40);
        self.emit_event("tabs_changed", Some(tid));
        Ok(self.status_snapshot())
    }

    pub fn close_tab(&self, tab_id: &str) -> Result<EmbeddedWebviewState, String> {
        let tid = tab_id.trim();
        if tid.is_empty() {
            return Err(BrowserErrorCode::InvalidInput.err("tab_id 不能为空"));
        }
        let label_to_close = {
            let mut g = self.lock_inner();
            let Some(removed) = g.remove_tab(tid) else {
                return Err(BrowserErrorCode::TabNotFound.err(format!("未找到标签页: {}", tid)));
            };
            removed.label
        };

        if let Some(wv) = self.app.get_webview(&label_to_close) {
            let _ = wv.close();
        }
        self.apply_visibility_and_bounds();
        self.emit_event("tabs_changed", None);
        Ok(self.status_snapshot())
    }

    pub async fn switch_space(
        self: &Arc<Self>,
        space: &str,
        url: Option<String>,
        rect: Option<LogicalRect>,
    ) -> Result<EmbeddedWebviewState, String> {
        let clean_space =
            sanitize_space_id(space).map_err(|e| BrowserErrorCode::InvalidInput.err(e))?;
        let existing_tab = {
            let mut g = self.lock_inner();
            g.spaces.insert(clean_space.clone());
            g.active_space = clean_space.clone();
            g.picker_active = false;
            if let Some(r) = rect {
                g.last_rect = Some(r);
            }
            let found = g
                .tabs
                .iter()
                .rev()
                .find(|t| t.space == clean_space)
                .map(|t| (t.tab_id.clone(), t.label.clone()));
            g.active_tab_id = found.as_ref().map(|(tid, _)| tid.clone());
            found
        };

        if let Some((tid, label)) = existing_tab {
            if let Some(u) = url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                self.wait_for_webview(&tid, &label, Duration::from_secs(10))
                    .await?;
                let _ = self.navigate(Some(&tid), u).await?;
            }
            self.apply_visibility_and_bounds();
            self.emit_event("space_changed", Some(&tid));
            Ok(self.status_snapshot())
        } else {
            self.open_tab(Some(clean_space), url, rect, true, true).await
        }
    }

    fn resolve_webview_for_tab(&self, tab_id: Option<&str>) -> Result<(String, String), String> {
        let g = self.lock_inner();
        match g.resolve_tab(tab_id) {
            Some(tab) => Ok((tab.tab_id.clone(), tab.label.clone())),
            None => match tab_id.map(str::trim).filter(|s| !s.is_empty()) {
                Some(tid) => {
                    Err(BrowserErrorCode::TabNotFound.err(format!("未找到标签页: {}", tid)))
                }
                None => Err(BrowserErrorCode::TabNotFound
                    .err("当前没有已打开的内置浏览器标签页，请先打开标签页")),
            },
        }
    }

    pub(super) fn webview_for(&self, tab_id: Option<&str>) -> Result<(String, tauri::Webview), String> {
        let (tid, label) = self.resolve_webview_for_tab(tab_id)?;
        let wv = self.app.get_webview(&label).ok_or_else(|| {
            BrowserErrorCode::NotReady.err(format!(
                "标签页 '{}' 对应的 WebView 实例尚未就绪或已失效",
                tid
            ))
        })?;
        Ok((tid, wv))
    }

    pub async fn navigate(
        &self,
        tab_id: Option<&str>,
        raw_url: &str,
    ) -> Result<EmbeddedWebviewState, String> {
        let safe_url = validate_browser_url_for_server(raw_url, self.self_server_port)
            .map_err(|e| BrowserErrorCode::InvalidInput.err(e))?;
        let parsed = url::Url::parse(&safe_url).map_err(|e| {
            BrowserErrorCode::InvalidInput.err(format!("URL 解析失败 '{}': {}", safe_url, e))
        })?;
        let (tid, wv) = self.webview_for(tab_id)?;
        wv.navigate(parsed)
            .map_err(|e| BrowserErrorCode::Internal.err(format!("导航失败: {}", e)))?;
        {
            let mut g = self.lock_inner();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                let strip_fragment = |u: &str| u.split('#').next().unwrap_or("").to_string();
                let same_document =
                    safe_url.contains('#') && strip_fragment(&tab.url) == strip_fragment(&safe_url);
                tab.url = safe_url;
                tab.loading = !same_document;
            }
        }
        self.emit_event("navigation", Some(&tid));
        Ok(self.status_snapshot())
    }

    pub async fn history(
        &self,
        tab_id: Option<&str>,
        direction: &str,
    ) -> Result<EmbeddedWebviewState, String> {
        let dir = direction.trim().to_ascii_lowercase();
        let (tid, wv) = self.webview_for(tab_id)?;
        match dir.as_str() {
            "reload" => {
                wv.reload()
                    .map_err(|e| BrowserErrorCode::Internal.err(format!("刷新失败: {}", e)))?;
                let mut g = self.lock_inner();
                if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                    tab.loading = true;
                }
            }
            "back" | "forward" => {
                #[cfg(target_os = "windows")]
                {
                    com::navigate_history(&wv, dir == "back").await?;
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = wv;
                    return Err(BrowserErrorCode::Unsupported.err("仅支持 Windows WebView2"));
                }
            }
            other => {
                return Err(BrowserErrorCode::InvalidInput.err(format!(
                    "不支持的历史方向 '{}'（仅支持 back / forward / reload）",
                    other
                )));
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        self.refresh_tab_metadata(&tid).await;
        self.emit_event("navigation", Some(&tid));
        Ok(self.status_snapshot())
    }

    pub async fn set_locked(&self, locked: bool) -> Result<EmbeddedWebviewState, String> {
        let labels: Vec<String> = {
            let mut g = self.lock_inner();
            g.locked = locked;
            g.tabs.iter().map(|t| t.label.clone()).collect()
        };
        let js = self.lock_js(locked);
        for lbl in labels {
            if let Some(wv) = self.app.get_webview(&lbl) {
                let _ = self.exec_script_raw(&wv, &js).await;
            }
        }
        self.emit_event("lock_changed", None);
        Ok(self.status_snapshot())
    }

    pub(super) async fn exec_script_raw(
        &self,
        wv: &tauri::Webview,
        script: &str,
    ) -> Result<Value, String> {
        exec_script_on(wv, script).await
    }

    pub(super) async fn call_cdp_raw(
        &self,
        wv: &tauri::Webview,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        #[cfg(target_os = "windows")]
        {
            let pstr = serde_json::to_string(&params).unwrap_or_else(|_| "{}".to_string());
            com::call_cdp(wv, method, &pstr).await
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (wv, method, params);
            Err(BrowserErrorCode::Unsupported.err("当前平台暂不支持 WebView2 COM CDP"))
        }
    }

    async fn refresh_tab_metadata(&self, tab_id: &str) {
        let Ok((_, wv)) = self.webview_for(Some(tab_id)) else {
            return;
        };
        let meta = self
            .exec_script_raw(
                &wv,
                "window.__wf_emb ? window.__wf_emb.getMeta() : { url: location.href, title: document.title || '', console_error_count: 0 }",
            )
            .await
            .ok();
        #[cfg(target_os = "windows")]
        let flags = com::query_history_flags(&wv).await.ok();
        #[cfg(not(target_os = "windows"))]
        let flags: Option<(bool, bool)> = None;

        let mut g = self.lock_inner();
        if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tab_id) {
            if let Some((can_back, can_fwd)) = flags {
                tab.can_go_back = can_back;
                tab.can_go_forward = can_fwd;
            }
            if let Some(m) = meta.as_ref().and_then(|v| v.as_object()) {
                if !tab.loading {
                    if let Some(u) = m
                        .get("url")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        tab.url = u.to_string();
                    }
                    if let Some(t) = m.get("title").and_then(|v| v.as_str()) {
                        if !t.trim().is_empty() {
                            tab.title = t.trim().to_string();
                        }
                    }
                }
                if let Some(ec) = m.get("console_error_count").and_then(|v| v.as_u64()) {
                    tab.console_error_count = ec as u32;
                }
            }
        }
    }
}

impl EmbeddedBrowserHost for EmbeddedWebviewManager {
    fn status(&self) -> BrowserFuture<'_> {
        let st = self.status_snapshot();
        Box::pin(async move {
            serde_json::to_value(st).map_err(|e| format!("序列化浏览器状态失败: {}", e))
        })
    }

    fn open_tab(&self, req: BrowserOpenTabReq) -> BrowserFuture<'_> {
        let app = self.app.clone();
        let should_reveal = req.reveal.unwrap_or(true);
        let plugin_id = req.plugin_id.clone();
        Box::pin(async move {
            let mgr = app
                .try_state::<Arc<EmbeddedWebviewManager>>()
                .map(|s| Arc::clone(&*s))
                .ok_or_else(|| BrowserErrorCode::NotReady.err("内置浏览器管理器尚未初始化"))?;
            let st = mgr
                .open_tab(
                    req.space,
                    req.url,
                    None,
                    req.activate.unwrap_or(true),
                    req.new_tab.unwrap_or(false),
                )
                .await?;
            if should_reveal {
                mgr.emit_host_panel_event(
                    "ai_reveal",
                    true,
                    true,
                    "open_tab",
                    st.active_tab_id.as_deref(),
                    plugin_id.as_deref(),
                );
            }
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn switch_tab(&self, tab_id: &str) -> BrowserFuture<'_> {
        let tid = tab_id.to_string();
        Box::pin(async move {
            let st = EmbeddedWebviewManager::switch_tab(self, &tid)?;
            self.emit_host_panel_event(
                "ai_reveal",
                true,
                false,
                "switch_tab",
                st.active_tab_id.as_deref(),
                None,
            );
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn close_tab(&self, tab_id: &str) -> BrowserFuture<'_> {
        let tid = tab_id.to_string();
        Box::pin(async move {
            let st = EmbeddedWebviewManager::close_tab(self, &tid)?;
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn switch_space(&self, space: &str, url: Option<&str>) -> BrowserFuture<'_> {
        let app = self.app.clone();
        let sp = space.to_string();
        let u = url.map(String::from);
        Box::pin(async move {
            let mgr = app
                .try_state::<Arc<EmbeddedWebviewManager>>()
                .map(|s| Arc::clone(&*s))
                .ok_or_else(|| BrowserErrorCode::NotReady.err("内置浏览器管理器尚未初始化"))?;
            let st = mgr.switch_space(&sp, u, None).await?;
            mgr.emit_host_panel_event(
                "ai_reveal",
                true,
                false,
                "switch_space",
                st.active_tab_id.as_deref(),
                None,
            );
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn navigate(&self, tab_id: Option<&str>, url: &str) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        let u = url.to_string();
        Box::pin(async move {
            let st = EmbeddedWebviewManager::navigate(self, tid.as_deref(), &u).await?;
            self.emit_host_panel_event(
                "ai_reveal",
                true,
                true,
                "navigate",
                st.active_tab_id.as_deref(),
                None,
            );
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn history(&self, tab_id: Option<&str>, direction: &str) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        let dir = direction.to_string();
        Box::pin(async move {
            let st = EmbeddedWebviewManager::history(self, tid.as_deref(), &dir).await?;
            self.emit_host_panel_event(
                "ai_reveal",
                true,
                false,
                "history",
                st.active_tab_id.as_deref(),
                None,
            );
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn snapshot(&self, req: BrowserSnapshotReq) -> BrowserFuture<'_> {
        Box::pin(async move { EmbeddedWebviewManager::snapshot(self, req).await })
    }

    fn act(&self, req: BrowserActReq) -> BrowserFuture<'_> {
        let explicit_reveal = req.reveal;
        let plugin_id = req.plugin_id.clone();
        Box::pin(async move {
            let val = EmbeddedWebviewManager::act(self, req).await?;
            if explicit_reveal != Some(false) {
                self.emit_host_panel_event(
                    "ai_reveal",
                    true,
                    explicit_reveal == Some(true),
                    "act",
                    val.get("tab_id").and_then(|v| v.as_str()),
                    plugin_id.as_deref(),
                );
            }
            Ok(val)
        })
    }

    fn eval(&self, tab_id: Option<&str>, script: &str) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        let sc = script.to_string();
        Box::pin(async move { EmbeddedWebviewManager::eval(self, tid.as_deref(), &sc).await })
    }

    fn console(&self, tab_id: Option<&str>, clear: bool) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        Box::pin(async move { EmbeddedWebviewManager::console(self, tid.as_deref(), clear).await })
    }

    fn network(&self, tab_id: Option<&str>, clear: bool) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        Box::pin(async move { EmbeddedWebviewManager::network(self, tid.as_deref(), clear).await })
    }

    fn set_viewport(&self, req: BrowserSetViewportReq) -> BrowserFuture<'_> {
        let app = self.app.clone();
        Box::pin(async move {
            let mgr = app
                .try_state::<Arc<EmbeddedWebviewManager>>()
                .map(|s| Arc::clone(&*s))
                .ok_or_else(|| BrowserErrorCode::NotReady.err("内置浏览器管理器尚未初始化"))?;
            let st = mgr.set_viewport(req).await?;
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn screenshot(&self, req: BrowserScreenshotReq) -> BrowserFuture<'_> {
        Box::pin(async move { EmbeddedWebviewManager::screenshot(self, req).await })
    }

    fn set_panel_visibility(&self, visible: bool, tab_id: Option<&str>) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        Box::pin(async move {
            EmbeddedWebviewManager::set_panel_visibility_from_host(
                self,
                visible,
                tid.as_deref(),
                None,
            )
        })
    }

    fn set_panel_visibility_for_plugin(
        &self,
        visible: bool,
        tab_id: Option<&str>,
        plugin_id: Option<&str>,
    ) -> BrowserFuture<'_> {
        let tid = tab_id.map(String::from);
        let pid = plugin_id.map(String::from);
        Box::pin(async move {
            EmbeddedWebviewManager::set_panel_visibility_from_host(
                self,
                visible,
                tid.as_deref(),
                pid.as_deref(),
            )
        })
    }
}

pub fn resync_current_bounds_async(app: &AppHandle) {
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(mgr) = app_clone.try_state::<Arc<EmbeddedWebviewManager>>() {
            mgr.resync_current_bounds();
        }
    });
}

pub fn hide_all_for_host(app: &AppHandle) {
    if let Some(mgr) = app.try_state::<Arc<EmbeddedWebviewManager>>() {
        mgr.hide_all_internal();
    }
}

pub fn hide_for_host_minimize(app: &AppHandle) {
    if let Some(mgr) = app.try_state::<Arc<EmbeddedWebviewManager>>() {
        let labels: Vec<String> = mgr
            .lock_inner()
            .tabs
            .iter()
            .map(|t| t.label.clone())
            .collect();
        for lbl in labels {
            if let Some(wv) = app.get_webview(&lbl) {
                let _ = wv.hide();
            }
        }
    }
}
