//! Windows-native UIA, PrintWindow/GDI capture, IME-safe clipboard input, and SendInput
//! implementation of [`DesktopUseHost`].
//!
//! All `IUIAutomation` COM objects and cached `@uN` elements stay strictly inside one dedicated
//! `COINIT_MULTITHREADED` (MTA) worker thread running with `PerMonitorV2` DPI awareness, avoiding
//! STA UI-thread deadlocks and cross-monitor DPI drift.

use super::{
    detect_high_risk_keyword, is_blocked_desktop_process, is_protected_hwnd,
    load_extra_high_risk_keywords, norm_point_to_phys, phys_rect_to_norm,
    render_desktop_capture_png, CaptureRenderOptions, DesktopActReq, DesktopActStep,
    DesktopBindReq, DesktopDialogInfo, DesktopErrorCode, DesktopReadTextReq,
    DesktopScreenshotReq, DesktopSnapshotReq, DesktopUiNode, DesktopUseHost, DesktopWindowInfo,
    NORM_MAX,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use windows::core::{BOOL, BSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HGLOBAL, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetWindowDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTextPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, TreeScope_Descendants, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ClassNamePropertyId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_CustomControlTypeId, UIA_DataItemControlTypeId, UIA_DocumentControlTypeId,
    UIA_EditControlTypeId, UIA_ExpandCollapsePatternId, UIA_GroupControlTypeId,
    UIA_HeaderItemControlTypeId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId,
    UIA_InvokePatternId, UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId,
    UIA_IsPasswordPropertyId, UIA_ListItemControlTypeId, UIA_MenuBarControlTypeId,
    UIA_MenuItemControlTypeId, UIA_NamePropertyId, UIA_RadioButtonControlTypeId,
    UIA_SelectionItemPatternId, UIA_SliderControlTypeId, UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId, UIA_StatusBarControlTypeId, UIA_TabItemControlTypeId,
    UIA_TableControlTypeId, UIA_TextControlTypeId, UIA_TextPatternId, UIA_TogglePatternId,
    UIA_ToolBarControlTypeId, UIA_TreeItemControlTypeId, UIA_ValuePatternId, UIA_CONTROLTYPE_ID,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, RegisterHotKey, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
    KEYBDINPUT, KEYEVENTF_KEYUP, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
    VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12,
    VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8, VK_F9, VK_HOME, VK_LEFT, VK_LWIN, VK_MENU,
    VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetClassNameW, GetForegroundWindow, GetMessageW, GetSystemMetrics,
    GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindow, IsWindowVisible, SendMessageTimeoutW, SetForegroundWindow, ShowWindow,
    WindowFromPoint, GA_ROOTOWNER, GWL_EXSTYLE, GW_OWNER, MSG, SMTO_ABORTIFHUNG, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE, WM_GETTEXT,
    WM_GETTEXTLENGTH, WM_HOTKEY, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

const CF_UNICODETEXT_FMT: u32 = 13;
const PW_RENDERFULLCONTENT_FLAG: u32 = 0x0000_0002;
const HOTKEY_EMERGENCY_ID: i32 = 0x4ADE;
const WM_GETOBJECT_MSG: u32 = 0x003D;
const OBJID_CLIENT_VAL: isize = -4;

#[link(name = "user32")]
extern "system" {
    fn PrintWindow(hwnd: HWND, hdc_blt: windows::Win32::Graphics::Gdi::HDC, n_flags: u32) -> i32;
    fn GetDpiForWindow(hwnd: HWND) -> u32;
    fn SetThreadDpiAwarenessContext(dpi_context: isize) -> isize;
    fn EnumChildWindows(
        hwnd_parent: HWND,
        lp_enum_func: unsafe extern "system" fn(HWND, LPARAM) -> BOOL,
        lparam: LPARAM,
    ) -> BOOL;
    fn BringWindowToTop(hwnd: HWND) -> BOOL;
    fn AttachThreadInput(id_attach: u32, id_attach_to: u32, f_attach: i32) -> BOOL;
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
}

const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;

enum WorkerCmd {
    Status(mpsc::Sender<Result<Value, String>>),
    ListWindows {
        include_minimized: bool,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    Bind {
        req: DesktopBindReq,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    Unbind(mpsc::Sender<Result<Value, String>>),
    Snapshot {
        req: DesktopSnapshotReq,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    ReadText {
        req: DesktopReadTextReq,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    Act {
        req: DesktopActReq,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    Screenshot {
        req: DesktopScreenshotReq,
        reply: mpsc::Sender<Result<Value, String>>,
    },
}

struct BoundTarget {
    hwnd: isize,
    pid: u32,
}

struct CachedUiaEntry {
    element: IUIAutomationElement,
    node: DesktopUiNode,
    rect_phys: [i32; 4],
}

struct WorkerState {
    data_dir: PathBuf,
    emergency_stopped: Arc<AtomicBool>,
    uia: IUIAutomation,
    cache_req: IUIAutomationCacheRequest,
    bound: Option<BoundTarget>,
    elements: HashMap<String, CachedUiaEntry>,
    last_nodes: Vec<DesktopUiNode>,
    last_action_norm: Option<[i32; 2]>,
    action_count: u64,
}

pub struct Win32DesktopHost {
    emergency_stopped: Arc<AtomicBool>,
    tx: Mutex<Option<mpsc::SyncSender<WorkerCmd>>>,
    data_dir: PathBuf,
}

impl Win32DesktopHost {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            emergency_stopped: Arc::new(AtomicBool::new(false)),
            tx: Mutex::new(None),
            data_dir,
        }
    }

    fn ensure_worker(&self) -> Result<mpsc::SyncSender<WorkerCmd>, String> {
        let mut guard = self
            .tx
            .lock()
            .map_err(|_| DesktopErrorCode::DesktopError.err("desktop worker lock poisoned"))?;
        if let Some(ref tx) = *guard {
            return Ok(tx.clone());
        }
        let (tx, rx) = mpsc::sync_channel::<WorkerCmd>(32);
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let data_dir = self.data_dir.clone();
        let emergency = Arc::clone(&self.emergency_stopped);

        // Lightweight global Ctrl+Alt+Esc emergency-stop hotkey thread (best-effort;
        // GetAsyncKeyState check in worker also acts as an unconditional fallback).
        let hk_flag = Arc::clone(&emergency);
        let _ = std::thread::Builder::new()
            .name("ade-cu-hotkey".to_string())
            .spawn(move || unsafe {
                if RegisterHotKey(
                    None,
                    HOTKEY_EMERGENCY_ID,
                    MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                    VK_ESCAPE.0 as u32,
                )
                .is_ok()
                {
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                        if msg.message == WM_HOTKEY && msg.wParam.0 as i32 == HOTKEY_EMERGENCY_ID {
                            hk_flag.store(true, Ordering::SeqCst);
                        }
                    }
                }
            });

        std::thread::Builder::new()
            .name("ade-cu-uia-mta".to_string())
            .spawn(move || {
                unsafe {
                    let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                }
                let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                let com_owned = hr.is_ok();
                let init_res = (|| -> Result<WorkerState, String> {
                    let uia: IUIAutomation = unsafe {
                        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                            .map_err(|e| DesktopErrorCode::DesktopError.err(format!("CoCreateInstance(CUIAutomation): {}", e)))?
                    };
                    let cache_req = unsafe {
                        let req = uia
                            .CreateCacheRequest()
                            .map_err(|e| DesktopErrorCode::DesktopError.err(format!("CreateCacheRequest: {}", e)))?;
                        for prop in [
                            UIA_ControlTypePropertyId,
                            UIA_NamePropertyId,
                            UIA_AutomationIdPropertyId,
                            UIA_ClassNamePropertyId,
                            UIA_IsEnabledPropertyId,
                            UIA_IsPasswordPropertyId,
                            UIA_IsOffscreenPropertyId,
                            UIA_BoundingRectanglePropertyId,
                        ] {
                            let _ = req.AddProperty(prop);
                        }
                        req
                    };
                    Ok(WorkerState {
                        data_dir,
                        emergency_stopped: emergency,
                        uia,
                        cache_req,
                        bound: None,
                        elements: HashMap::new(),
                        last_nodes: Vec::new(),
                        last_action_norm: None,
                        action_count: 0,
                    })
                })();

                match init_res {
                    Ok(mut state) => {
                        let _ = init_tx.send(Ok(()));
                        while let Ok(cmd) = rx.recv() {
                            match cmd {
                                WorkerCmd::Status(reply) => {
                                    let _ = reply.send(state.handle_status());
                                }
                                WorkerCmd::ListWindows {
                                    include_minimized,
                                    reply,
                                } => {
                                    let _ = reply.send(state.handle_list_windows(include_minimized));
                                }
                                WorkerCmd::Bind { req, reply } => {
                                    let _ = reply.send(state.handle_bind(req));
                                }
                                WorkerCmd::Unbind(reply) => {
                                    let _ = reply.send(state.handle_unbind());
                                }
                                WorkerCmd::Snapshot { req, reply } => {
                                    let _ = reply.send(state.handle_snapshot(req));
                                }
                                WorkerCmd::ReadText { req, reply } => {
                                    let _ = reply.send(state.handle_read_text(req));
                                }
                                WorkerCmd::Act { req, reply } => {
                                    let _ = reply.send(state.handle_act(req));
                                }
                                WorkerCmd::Screenshot { req, reply } => {
                                    let _ = reply.send(state.handle_screenshot(req));
                                }
                            }
                        }
                    }
                    Err(e) => {
                        let _ = init_tx.send(Err(e));
                    }
                }
                if com_owned {
                    unsafe {
                        CoUninitialize();
                    }
                }
            })
            .map_err(|e| DesktopErrorCode::DesktopError.err(format!("spawn UIA worker: {}", e)))?;

        match init_rx.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(())) => {
                *guard = Some(tx.clone());
                Ok(tx)
            }
            Ok(Err(e)) => Err(e),
            Err(_) => Err(DesktopErrorCode::Timeout.err("UIA MTA worker initialization timed out")),
        }
    }

    fn dispatch(&self, make_cmd: impl FnOnce(mpsc::Sender<Result<Value, String>>) -> WorkerCmd) -> Result<Value, String> {
        let tx = self.ensure_worker()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(make_cmd(reply_tx))
            .map_err(|_| DesktopErrorCode::DesktopError.err("desktop worker channel closed"))?;
        reply_rx
            .recv_timeout(Duration::from_secs(45))
            .map_err(|_| DesktopErrorCode::Timeout.err("desktop operation timed out"))?
    }
}

impl DesktopUseHost for Win32DesktopHost {
    fn status(&self) -> Result<Value, String> {
        self.dispatch(WorkerCmd::Status)
    }

    fn list_windows(&self, include_minimized: bool) -> Result<Value, String> {
        self.dispatch(|reply| WorkerCmd::ListWindows {
            include_minimized,
            reply,
        })
    }

    fn bind_window(&self, req: DesktopBindReq) -> Result<Value, String> {
        self.dispatch(|reply| WorkerCmd::Bind { req, reply })
    }

    fn unbind_window(&self) -> Result<Value, String> {
        self.dispatch(WorkerCmd::Unbind)
    }

    fn set_emergency_stop(&self, stopped: bool) -> Result<Value, String> {
        self.emergency_stopped.store(stopped, Ordering::SeqCst);
        Ok(json!({
            "ok": true,
            "emergency_stopped": stopped,
        }))
    }

    fn snapshot(&self, req: DesktopSnapshotReq) -> Result<Value, String> {
        self.dispatch(|reply| WorkerCmd::Snapshot { req, reply })
    }

    fn read_text(&self, req: DesktopReadTextReq) -> Result<Value, String> {
        self.dispatch(|reply| WorkerCmd::ReadText { req, reply })
    }

    fn act(&self, req: DesktopActReq) -> Result<Value, String> {
        self.dispatch(|reply| WorkerCmd::Act { req, reply })
    }

    fn screenshot(&self, req: DesktopScreenshotReq) -> Result<Value, String> {
        self.dispatch(|reply| WorkerCmd::Screenshot { req, reply })
    }
}

// ============================================================================
// Low-level Win32 Helpers (Self-Exclusion, Window Metadata, Capture, Input)
// ============================================================================

fn hwnd_from_isize(h: isize) -> HWND {
    HWND(h as *mut c_void)
}

fn isize_from_hwnd(h: HWND) -> isize {
    h.0 as isize
}

fn read_window_title(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize]).trim().to_string()
}

fn read_window_class(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize]).trim().to_string()
}

fn read_window_pid(hwnd: HWND) -> u32 {
    let mut pid: u32 = 0;
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid
}

fn read_process_name(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 512];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || size == 0 {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..size as usize]);
        std::path::Path::new(&full)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&full)
            .to_string()
    }
}

fn read_window_rect_phys(hwnd: HWND) -> Option<[i32; 4]> {
    let mut rc = RECT::default();
    unsafe {
        if GetWindowRect(hwnd, &mut rc).is_err() {
            return None;
        }
    }
    let w = rc.right - rc.left;
    let h = rc.bottom - rc.top;
    if w <= 0 || h <= 0 {
        return None;
    }
    Some([rc.left, rc.top, w, h])
}

fn is_hwnd_forbidden(hwnd: HWND) -> bool {
    let h_val = isize_from_hwnd(hwnd);
    if h_val == 0 || is_protected_hwnd(h_val) {
        return true;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOTOWNER) };
    let root_val = isize_from_hwnd(root);
    if root_val != 0 && is_protected_hwnd(root_val) {
        return true;
    }
    let pid = read_window_pid(hwnd);
    if pid == 0 || pid == std::process::id() {
        return true;
    }
    let exe = read_process_name(pid);
    let cls = read_window_class(hwnd);
    is_blocked_desktop_process(&exe, &cls)
}

fn window_info_for_hwnd(hwnd: HWND, bound_hwnd: Option<isize>) -> Option<DesktopWindowInfo> {
    let h_val = isize_from_hwnd(hwnd);
    if h_val == 0 || unsafe { !IsWindow(Some(hwnd)).as_bool() } {
        return None;
    }
    let pid = read_window_pid(hwnd);
    let process_name = read_process_name(pid);
    let class_name = read_window_class(hwnd);
    let title = read_window_title(hwnd);
    let is_minimized = unsafe { IsIconic(hwnd).as_bool() };
    let rect_phys = read_window_rect_phys(hwnd).unwrap_or([0, 0, 0, 0]);
    let dpi = unsafe {
        let d = GetDpiForWindow(hwnd);
        if d == 0 { 96 } else { d }
    };
    let fg = unsafe { GetForegroundWindow() };
    Some(DesktopWindowInfo {
        window_id: format!("hwnd_{}", h_val),
        hwnd: h_val,
        pid,
        process_name,
        class_name,
        title,
        rect_phys,
        dpi,
        is_minimized,
        is_foreground: isize_from_hwnd(fg) == h_val,
        is_bound: bound_hwnd == Some(h_val),
    })
}

fn enumerate_visible_top_windows(
    include_minimized: bool,
    bound_hwnd: Option<isize>,
) -> Vec<DesktopWindowInfo> {
    struct EnumCtx {
        include_minimized: bool,
        bound_hwnd: Option<isize>,
        out: Vec<DesktopWindowInfo>,
    }

    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut EnumCtx);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let minimized = IsIconic(hwnd).as_bool();
        if minimized && !ctx.include_minimized {
            return BOOL(1);
        }
        if is_hwnd_forbidden(hwnd) {
            return BOOL(1);
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & WS_EX_TOOLWINDOW.0) != 0 && (ex_style & WS_EX_APPWINDOW.0) == 0 {
            return BOOL(1);
        }
        let title = read_window_title(hwnd);
        if title.is_empty() {
            return BOOL(1);
        }
        let cls = read_window_class(hwnd);
        if matches!(
            cls.as_str(),
            "IME" | "MSCTFIME UI" | "Progman" | "WorkerW" | "Shell_TrayWnd" | "Windows.UI.Core.CoreWindow"
        ) {
            return BOOL(1);
        }
        if !minimized {
            let Some([_, _, w, h]) = read_window_rect_phys(hwnd) else {
                return BOOL(1);
            };
            if w < 80 || h < 60 {
                return BOOL(1);
            }
        }
        if let Some(info) = window_info_for_hwnd(hwnd, ctx.bound_hwnd) {
            ctx.out.push(info);
        }
        BOOL(1)
    }

    let mut ctx = EnumCtx {
        include_minimized,
        bound_hwnd,
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut EnumCtx as isize));
    }
    ctx.out
}

/// Finds visible owned popups / modal dialogs belonging to the bound target's PID
/// (excluding the bound main window itself and invisible/tooltip/IME shadow windows).
fn find_owned_popups(bound_hwnd: isize, bound_pid: u32) -> Vec<(HWND, String, String, [i32; 4])> {
    struct PopupCtx {
        bound_hwnd: isize,
        bound_pid: u32,
        out: Vec<(HWND, String, String, [i32; 4])>,
    }

    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut PopupCtx);
        let h_val = isize_from_hwnd(hwnd);
        if h_val == ctx.bound_hwnd || !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return BOOL(1);
        }
        if is_hwnd_forbidden(hwnd) {
            return BOOL(1);
        }
        let pid = read_window_pid(hwnd);
        if pid != ctx.bound_pid {
            return BOOL(1);
        }
        let owner = GetWindow(hwnd, GW_OWNER).map(isize_from_hwnd).unwrap_or(0);
        let cls = read_window_class(hwnd);
        if matches!(
            cls.as_str(),
            "IME" | "MSCTFIME UI" | "tooltips_class32" | "SysShadow" | "TaskListThumbnailWnd"
        ) {
            return BOOL(1);
        }
        let is_dialog = cls == "#32770" || owner == ctx.bound_hwnd;
        if !is_dialog {
            return BOOL(1);
        }
        let Some(rect) = read_window_rect_phys(hwnd) else {
            return BOOL(1);
        };
        if rect[2] < 40 || rect[3] < 30 {
            return BOOL(1);
        }
        let title = read_window_title(hwnd);
        ctx.out.push((hwnd, title, cls, rect));
        BOOL(1)
    }

    let mut ctx = PopupCtx {
        bound_hwnd,
        bound_pid,
        out: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut PopupCtx as isize));
    }
    ctx.out
}

/// Sends a bounded non-blocking `WM_GETOBJECT(OBJID_CLIENT)` ping to `root_hwnd` and any
/// Chromium/Electron/WebView2 child render widget windows to awaken lazy Accessibility trees.
fn wake_lazy_accessibility(root_hwnd: HWND) {
    let mut targets: Vec<HWND> = vec![root_hwnd];
    unsafe extern "system" fn child_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let out = &mut *(lparam.0 as *mut Vec<HWND>);
        let cls = read_window_class(hwnd);
        if cls.starts_with("Chrome_") || cls.starts_with("Intermediate") || cls.contains("WebView") {
            out.push(hwnd);
        }
        BOOL(1)
    }
    unsafe {
        let _ = EnumChildWindows(root_hwnd, child_cb, LPARAM(&mut targets as *mut Vec<HWND> as isize));
        for h in targets.into_iter().take(6) {
            let mut _res: usize = 0;
            let _ = SendMessageTimeoutW(
                h,
                WM_GETOBJECT_MSG,
                WPARAM(0),
                LPARAM(OBJID_CLIENT_VAL),
                SMTO_ABORTIFHUNG,
                120,
                Some(&mut _res),
            );
        }
    }
}

/// Maps UIA control type to `(role_str, is_primary_interactive)`.
/// Primary interactive roles (Tier 1) are always kept; hybrid web/custom roles (Tier 2:
/// `group`, `text`, `custom`, `image`) are kept when named/meaningful and compact so Electron,
/// Vue/React, and Qt apps (e.g. EDA/IDE tools) expose menus, tabs, toolbars, and panels cleanly.
fn control_type_to_role(ct: UIA_CONTROLTYPE_ID, _in_dialog: bool) -> Option<(&'static str, bool)> {
    match ct {
        x if x == UIA_ButtonControlTypeId => Some(("button", true)),
        x if x == UIA_EditControlTypeId => Some(("edit", true)),
        x if x == UIA_ComboBoxControlTypeId => Some(("combobox", true)),
        x if x == UIA_MenuItemControlTypeId => Some(("menuitem", true)),
        x if x == UIA_MenuBarControlTypeId => Some(("menubar", true)),
        x if x == UIA_TabItemControlTypeId => Some(("tabitem", true)),
        x if x == UIA_CheckBoxControlTypeId => Some(("checkbox", true)),
        x if x == UIA_RadioButtonControlTypeId => Some(("radiobutton", true)),
        x if x == UIA_ListItemControlTypeId => Some(("listitem", true)),
        x if x == UIA_TreeItemControlTypeId => Some(("treeitem", true)),
        x if x == UIA_DataItemControlTypeId => Some(("dataitem", true)),
        x if x == UIA_DocumentControlTypeId => Some(("document", true)),
        x if x == UIA_HyperlinkControlTypeId => Some(("hyperlink", true)),
        x if x == UIA_SliderControlTypeId => Some(("slider", true)),
        x if x == UIA_SpinnerControlTypeId => Some(("spinner", true)),
        x if x == UIA_SplitButtonControlTypeId => Some(("splitbutton", true)),
        x if x == UIA_StatusBarControlTypeId => Some(("statusbar", true)),
        x if x == UIA_ToolBarControlTypeId => Some(("toolbar", true)),
        x if x == UIA_HeaderItemControlTypeId => Some(("headeritem", true)),
        x if x == UIA_TableControlTypeId => Some(("table", true)),
        // Tier 2 hybrid Electron / Vue / React / Qt controls
        x if x == UIA_GroupControlTypeId => Some(("group", false)),
        x if x == UIA_CustomControlTypeId => Some(("custom", false)),
        x if x == UIA_TextControlTypeId => Some(("text", false)),
        x if x == UIA_ImageControlTypeId => Some(("image", false)),
        _ => None,
    }
}

fn is_pure_accelerator_hint(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() == 3 && b[0] == b'(' && b[2] == b')' && b[1].is_ascii_alphanumeric()
}

fn is_workspace_canvas_aid(aid: &str) -> bool {
    let low = aid.to_ascii_lowercase();
    low.contains("canvas")
        || low.contains("svg")
        || low.contains("work-space")
        || low.contains("workspace")
        || low.contains("viewport")
        || low.contains("editor")
}

fn check_emergency_hotkey_pressed(flag: &AtomicBool) -> bool {
    if flag.load(Ordering::SeqCst) {
        return true;
    }
    unsafe {
        let ctrl = GetAsyncKeyState(VK_CONTROL.0 as i32) < 0;
        let alt = GetAsyncKeyState(VK_MENU.0 as i32) < 0;
        let esc = GetAsyncKeyState(VK_ESCAPE.0 as i32) < 0;
        if ctrl && alt && esc {
            flag.store(true, Ordering::SeqCst);
            return true;
        }
    }
    false
}

/// Captures a single HWND into a top-down RGBA byte buffer using `PrintWindow(PW_RENDERFULLCONTENT)`
/// with a `GetWindowDC` + `BitBlt` fallback if the surface comes back empty.
fn capture_single_hwnd_rgba(hwnd: HWND) -> Result<(Vec<u8>, u32, u32, [i32; 4]), String> {
    if unsafe { IsIconic(hwnd).as_bool() } {
        return Err(DesktopErrorCode::InvalidInput
            .err("target window is minimized; send action='focus' before capturing"));
    }
    let rect = read_window_rect_phys(hwnd)
        .ok_or_else(|| DesktopErrorCode::WindowNotFound.err("failed to query target window rect"))?;
    let w = rect[2].max(1) as u32;
    let h = rect[3].max(1) as u32;

    unsafe {
        let win_dc = GetWindowDC(Some(hwnd));
        if win_dc.is_invalid() {
            return Err(DesktopErrorCode::DesktopError.err("GetWindowDC failed"));
        }
        let mem_dc = CreateCompatibleDC(Some(win_dc));
        if mem_dc.is_invalid() {
            let _ = ReleaseDC(Some(hwnd), win_dc);
            return Err(DesktopErrorCode::DesktopError.err("CreateCompatibleDC failed"));
        }

        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w as i32,
            biHeight: -(h as i32), // Top-down DIB row order
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        };

        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let hbm = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0);
        let Ok(hbm) = hbm else {
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(Some(hwnd), win_dc);
            return Err(DesktopErrorCode::DesktopError.err("CreateDIBSection failed"));
        };
        if bits_ptr.is_null() {
            let _ = DeleteObject(hbm.into());
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(Some(hwnd), win_dc);
            return Err(DesktopErrorCode::DesktopError.err("DIB section buffer was null"));
        }

        let old_obj = SelectObject(mem_dc, hbm.into());
        let pw_ok = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT_FLAG) != 0;

        let byte_len = (w as usize) * (h as usize) * 4;
        let raw_slice = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);

        // Check if PrintWindow produced any non-zero RGB pixel; otherwise fall back to BitBlt
        let has_content = pw_ok
            && raw_slice
                .chunks_exact(4)
                .step_by(17)
                .any(|p| p[0] != 0 || p[1] != 0 || p[2] != 0);
        if !has_content {
            let _ = BitBlt(mem_dc, 0, 0, w as i32, h as i32, Some(win_dc), 0, 0, SRCCOPY);
        }

        let raw_after = std::slice::from_raw_parts(bits_ptr as *const u8, byte_len);
        let mut rgba = vec![0u8; byte_len];
        for (dst, src) in rgba.chunks_exact_mut(4).zip(raw_after.chunks_exact(4)) {
            dst[0] = src[2]; // R
            dst[1] = src[1]; // G
            dst[2] = src[0]; // B
            dst[3] = 255; // Opaque alpha
        }

        let _ = SelectObject(mem_dc, old_obj);
        let _ = DeleteObject(hbm.into());
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(Some(hwnd), win_dc);
        Ok((rgba, w, h, rect))
    }
}

/// Captures the bound window and composites any visible overlapping owned modal dialog on top.
fn capture_bound_with_popups(
    bound_hwnd: HWND,
    bound_pid: u32,
) -> Result<(Vec<u8>, u32, u32, [i32; 4]), String> {
    let (mut rgba, w, h, win_rect) = capture_single_hwnd_rgba(bound_hwnd)?;
    let popups = find_owned_popups(isize_from_hwnd(bound_hwnd), bound_pid);
    for (p_hwnd, _, _, p_rect) in popups {
        if let Ok((p_rgba, pw, ph, _)) = capture_single_hwnd_rgba(p_hwnd) {
            let off_x = p_rect[0] - win_rect[0];
            let off_y = p_rect[1] - win_rect[1];
            for py in 0..ph as i32 {
                let dy = off_y + py;
                if dy < 0 || dy >= h as i32 {
                    continue;
                }
                for px in 0..pw as i32 {
                    let dx = off_x + px;
                    if dx < 0 || dx >= w as i32 {
                        continue;
                    }
                    let si = ((py as u32 * pw + px as u32) * 4) as usize;
                    let di = ((dy as u32 * w + dx as u32) * 4) as usize;
                    rgba[di..di + 4].copy_from_slice(&p_rgba[si..si + 4]);
                }
            }
        }
    }
    Ok((rgba, w, h, win_rect))
}

fn verify_screen_point_belongs_to_pid(px: i32, py: i32, expected_pid: u32) -> Result<(), String> {
    let pt_hwnd = unsafe { WindowFromPoint(POINT { x: px, y: py }) };
    if isize_from_hwnd(pt_hwnd) == 0 {
        return Err(DesktopErrorCode::ForbiddenTarget
            .err("target screen point does not resolve to any window"));
    }
    if is_hwnd_forbidden(pt_hwnd) {
        return Err(DesktopErrorCode::ForbiddenTarget
            .err("target screen point is covered by Orlo or a protected system window"));
    }
    let root = unsafe { GetAncestor(pt_hwnd, GA_ROOTOWNER) };
    let pid_direct = read_window_pid(pt_hwnd);
    let pid_root = if isize_from_hwnd(root) != 0 {
        read_window_pid(root)
    } else {
        0
    };
    if pid_direct != expected_pid && pid_root != expected_pid {
        return Err(DesktopErrorCode::ForbiddenTarget.err(format!(
            "target point ({}, {}) is occluded by another process (pid={}, expected={})",
            px, py, pid_direct, expected_pid
        )));
    }
    Ok(())
}

fn phys_to_virtual_desk_abs(px: i32, py: i32) -> (i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2);
        let ax = (((px - vx) as i64 * 65535) / (vw - 1) as i64).clamp(0, 65535) as i32;
        let ay = (((py - vy) as i64 * 65535) / (vh - 1) as i64).clamp(0, 65535) as i32;
        (ax, ay)
    }
}

fn send_mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) {
    let inp = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        let _ = SendInput(&[inp], std::mem::size_of::<INPUT>() as i32);
    }
}

fn send_vk(vk: VIRTUAL_KEY, key_up: bool) {
    let inp = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if key_up { KEYEVENTF_KEYUP } else { Default::default() },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        let _ = SendInput(&[inp], std::mem::size_of::<INPUT>() as i32);
    }
}

fn parse_virtual_key(tok: &str) -> Option<VIRTUAL_KEY> {
    let up = tok.trim().to_ascii_uppercase();
    match up.as_str() {
        "CTRL" | "CONTROL" => Some(VK_CONTROL),
        "ALT" | "MENU" => Some(VK_MENU),
        "SHIFT" => Some(VK_SHIFT),
        "WIN" | "META" | "SUPER" => Some(VK_LWIN),
        "ENTER" | "RETURN" => Some(VK_RETURN),
        "ESC" | "ESCAPE" => Some(VK_ESCAPE),
        "TAB" => Some(VK_TAB),
        "SPACE" => Some(VK_SPACE),
        "BACKSPACE" | "BACK" => Some(VK_BACK),
        "DELETE" | "DEL" => Some(VK_DELETE),
        "UP" | "ARROWUP" => Some(VK_UP),
        "DOWN" | "ARROWDOWN" => Some(VK_DOWN),
        "LEFT" | "ARROWLEFT" => Some(VK_LEFT),
        "RIGHT" | "ARROWRIGHT" => Some(VK_RIGHT),
        "HOME" => Some(VK_HOME),
        "END" => Some(VK_END),
        "PAGEUP" | "PGUP" => Some(VK_PRIOR),
        "PAGEDOWN" | "PGDN" => Some(VK_NEXT),
        "F1" => Some(VK_F1),
        "F2" => Some(VK_F2),
        "F3" => Some(VK_F3),
        "F4" => Some(VK_F4),
        "F5" => Some(VK_F5),
        "F6" => Some(VK_F6),
        "F7" => Some(VK_F7),
        "F8" => Some(VK_F8),
        "F9" => Some(VK_F9),
        "F10" => Some(VK_F10),
        "F11" => Some(VK_F11),
        "F12" => Some(VK_F12),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_uppercase() || b.is_ascii_digit() {
                Some(VIRTUAL_KEY(b as u16))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn send_key_chord(chord: &str) -> Result<(), String> {
    let parts: Vec<&str> = chord
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return Err(DesktopErrorCode::InvalidInput.err("empty key chord"));
    }
    let mut keys = Vec::with_capacity(parts.len());
    for p in parts {
        let vk = parse_virtual_key(p)
            .ok_or_else(|| DesktopErrorCode::InvalidInput.err(format!("unsupported key '{}'", p)))?;
        keys.push(vk);
    }
    for &vk in &keys {
        send_vk(vk, false);
        std::thread::sleep(Duration::from_millis(12));
    }
    for &vk in keys.iter().rev() {
        send_vk(vk, true);
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn read_clipboard_unicode() -> Option<Vec<u16>> {
    unsafe {
        if OpenClipboard(None).is_err() {
            return None;
        }
        let mut saved: Option<Vec<u16>> = None;
        if let Ok(handle) = GetClipboardData(CF_UNICODETEXT_FMT) {
            let hglobal = HGLOBAL(handle.0);
            let ptr = GlobalLock(hglobal) as *const u16;
            if !ptr.is_null() {
                let mut len = 0usize;
                while *ptr.add(len) != 0 && len < 1_000_000 {
                    len += 1;
                }
                let mut v = Vec::with_capacity(len + 1);
                v.extend_from_slice(std::slice::from_raw_parts(ptr, len));
                v.push(0);
                saved = Some(v);
                let _ = GlobalUnlock(hglobal);
            }
        }
        let _ = CloseClipboard();
        saved
    }
}

fn write_clipboard_unicode(utf16_nul: &[u16]) -> bool {
    unsafe {
        for _ in 0..5 {
            if OpenClipboard(None).is_ok() {
                let _ = EmptyClipboard();
                let byte_len = utf16_nul.len() * 2;
                if let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, byte_len) {
                    let dst = GlobalLock(hmem) as *mut u16;
                    if !dst.is_null() {
                        std::ptr::copy_nonoverlapping(utf16_nul.as_ptr(), dst, utf16_nul.len());
                        let _ = GlobalUnlock(hmem);
                        let _ = SetClipboardData(CF_UNICODETEXT_FMT, Some(HANDLE(hmem.0)));
                        let _ = CloseClipboard();
                        return true;
                    }
                }
                let _ = CloseClipboard();
                return false;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        false
    }
}

/// IME-safe clipboard-transactional text paste: backs up the user's clipboard, optionally clears
/// the focused control, pastes UTF-16 text via `Ctrl+V`, then restores the previous clipboard.
fn paste_text_via_clipboard_transaction(text: &str, clear_first: bool) -> Result<(), String> {
    let backup = read_clipboard_unicode();
    let mut payload: Vec<u16> = text.encode_utf16().collect();
    payload.push(0);
    if !write_clipboard_unicode(&payload) {
        return Err(DesktopErrorCode::DesktopError.err("failed to open Windows clipboard for IME-safe fill"));
    }
    if clear_first {
        let _ = send_key_chord("Ctrl+A");
        std::thread::sleep(Duration::from_millis(20));
        let _ = send_key_chord("Backspace");
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = send_key_chord("Ctrl+V");
    std::thread::sleep(Duration::from_millis(45));
    if let Some(orig) = backup {
        let _ = write_clipboard_unicode(&orig);
    }
    Ok(())
}

fn read_hwnd_wm_gettext(hwnd: HWND, max_chars: usize) -> Option<String> {
    let mut len_res: usize = 0;
    let ok = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_GETTEXTLENGTH,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            500,
            Some(&mut len_res),
        )
    };
    if ok.0 == 0 || len_res == 0 {
        return None;
    }
    let cap = len_res.min(max_chars.min(65535)) + 1;
    let mut buf = vec![0u16; cap];
    let mut copied: usize = 0;
    let ok2 = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_GETTEXT,
            WPARAM(cap),
            LPARAM(buf.as_mut_ptr() as isize),
            SMTO_ABORTIFHUNG,
            800,
            Some(&mut copied),
        )
    };
    if ok2.0 == 0 || copied == 0 {
        return None;
    }
    let actual = copied.min(buf.len().saturating_sub(1));
    Some(String::from_utf16_lossy(&buf[..actual]))
}

// ============================================================================
// WorkerState Handlers
// ============================================================================

impl WorkerState {
    fn require_bound(&mut self) -> Result<(HWND, u32, [i32; 4]), String> {
        let Some(ref b) = self.bound else {
            return Err(DesktopErrorCode::WindowNotBound
                .err("no target window bound; call orlo_desktop_windows(action='bind') first"));
        };
        let hwnd = hwnd_from_isize(b.hwnd);
        if unsafe { !IsWindow(Some(hwnd)).as_bool() } {
            self.bound = None;
            self.elements.clear();
            return Err(DesktopErrorCode::WindowNotFound
                .err("bound window has been closed; bind a new window"));
        }
        if is_hwnd_forbidden(hwnd) {
            self.bound = None;
            self.elements.clear();
            return Err(DesktopErrorCode::ForbiddenTarget
                .err("bound window is now protected/forbidden"));
        }
        let rect = read_window_rect_phys(hwnd).unwrap_or([0, 0, 1, 1]);
        Ok((hwnd, b.pid, rect))
    }

    fn bring_target_foreground(&self, hwnd: HWND, expected_pid: u32) -> Result<(), String> {
        unsafe {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                std::thread::sleep(Duration::from_millis(90));
            }
            let fg_before = GetForegroundWindow();
            let fg_tid = if isize_from_hwnd(fg_before) != 0 {
                GetWindowThreadProcessId(fg_before, None)
            } else {
                0
            };
            let cur_tid = GetCurrentThreadId();
            let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(fg_tid, cur_tid, 1).as_bool();
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            if attached {
                let _ = AttachThreadInput(fg_tid, cur_tid, 0);
            }
        }
        let deadline = Instant::now() + Duration::from_millis(200);
        loop {
            let fg = unsafe { GetForegroundWindow() };
            if isize_from_hwnd(fg) != 0 && read_window_pid(fg) == expected_pid {
                return Ok(());
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
            unsafe {
                let _ = BringWindowToTop(hwnd);
                let _ = SetForegroundWindow(hwnd);
            }
        }
        let fg = unsafe { GetForegroundWindow() };
        if isize_from_hwnd(fg) != 0 && is_hwnd_forbidden(fg) {
            return Err(DesktopErrorCode::ForbiddenTarget
                .err("refusing foreground input while a protected window is active"));
        }
        Ok(())
    }

    fn handle_status(&mut self) -> Result<Value, String> {
        let bound_info = if let Some(ref b) = self.bound {
            let hwnd = hwnd_from_isize(b.hwnd);
            if unsafe { IsWindow(Some(hwnd)).as_bool() } && !is_hwnd_forbidden(hwnd) {
                window_info_for_hwnd(hwnd, Some(b.hwnd))
            } else {
                self.bound = None;
                self.elements.clear();
                None
            }
        } else {
            None
        };
        Ok(json!({
            "ok": true,
            "supported": true,
            "engine": "rust-win32-uia",
            "platform": "windows",
            "emergency_stopped": check_emergency_hotkey_pressed(&self.emergency_stopped),
            "bound": bound_info,
            "cached_nodes": self.last_nodes.len(),
            "last_action_norm": self.last_action_norm,
            "action_count": self.action_count,
        }))
    }

    fn handle_list_windows(&self, include_minimized: bool) -> Result<Value, String> {
        let bound_hwnd = self.bound.as_ref().map(|b| b.hwnd);
        let windows = enumerate_visible_top_windows(include_minimized, bound_hwnd);
        let count = windows.len();
        Ok(json!({
            "ok": true,
            "windows": windows,
            "count": count,
            "emergency_stopped": check_emergency_hotkey_pressed(&self.emergency_stopped),
        }))
    }

    fn handle_bind(&mut self, req: DesktopBindReq) -> Result<Value, String> {
        if let Some(ref proc_name) = req.process_name {
            if is_blocked_desktop_process(proc_name, "") {
                return Err(DesktopErrorCode::ForbiddenTarget
                    .err(format!("process '{}' is blocked for desktop automation", proc_name)));
            }
        }
        let explicit_hwnd = req.hwnd.or_else(|| {
            req.window_id
                .as_deref()
                .and_then(|s| s.trim().strip_prefix("hwnd_"))
                .and_then(|n| n.parse::<isize>().ok())
        });

        let target_hwnd = if let Some(h) = explicit_hwnd {
            let hwnd = hwnd_from_isize(h);
            if unsafe { !IsWindow(Some(hwnd)).as_bool() } {
                return Err(DesktopErrorCode::WindowNotFound
                    .err(format!("window handle {} does not exist", h)));
            }
            if is_hwnd_forbidden(hwnd) {
                return Err(DesktopErrorCode::ForbiddenTarget
                    .err("cannot bind Orlo itself or a protected security window"));
            }
            hwnd
        } else {
            let title_q = req
                .title_contains
                .as_deref()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            let proc_q = req
                .process_name
                .as_deref()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            if title_q.is_none() && proc_q.is_none() {
                return Err(DesktopErrorCode::InvalidInput
                    .err("provide hwnd, window_id, process_name, or title_contains to bind"));
            }
            let candidates = enumerate_visible_top_windows(true, None);
            let found = candidates.into_iter().find(|w| {
                let proc_ok = proc_q
                    .as_ref()
                    .map(|q| w.process_name.to_ascii_lowercase().contains(q))
                    .unwrap_or(true);
                let title_ok = title_q
                    .as_ref()
                    .map(|q| w.title.to_ascii_lowercase().contains(q))
                    .unwrap_or(true);
                proc_ok && title_ok
            });
            let Some(win) = found else {
                return Err(DesktopErrorCode::WindowNotFound
                    .err("no matching desktop window found"));
            };
            hwnd_from_isize(win.hwnd)
        };

        let Some(info) = window_info_for_hwnd(target_hwnd, Some(isize_from_hwnd(target_hwnd))) else {
            return Err(DesktopErrorCode::WindowNotFound.err("target window disappeared"));
        };
        self.bound = Some(BoundTarget {
            hwnd: info.hwnd,
            pid: info.pid,
        });
        self.elements.clear();
        self.last_nodes.clear();
        self.last_action_norm = None;

        Ok(json!({
            "ok": true,
            "bound": info,
            "emergency_stopped": check_emergency_hotkey_pressed(&self.emergency_stopped),
        }))
    }

    fn handle_unbind(&mut self) -> Result<Value, String> {
        self.bound = None;
        self.elements.clear();
        self.last_nodes.clear();
        self.last_action_norm = None;
        Ok(json!({ "ok": true, "bound": Value::Null }))
    }

    fn collect_uia_snapshot(
        &mut self,
        bound_hwnd: HWND,
        bound_pid: u32,
        win_rect: [i32; 4],
        max_nodes: usize,
        include_offscreen: bool,
    ) -> Result<(Vec<DesktopUiNode>, Vec<DesktopDialogInfo>), String> {
        let extra_kw = load_extra_high_risk_keywords(&self.data_dir);
        let popups = find_owned_popups(isize_from_hwnd(bound_hwnd), bound_pid);
        let mut dialogs = Vec::new();
        for (p_hwnd, p_title, p_cls, p_rect) in &popups {
            let (norm_r, _) = phys_rect_to_norm(*p_rect, win_rect);
            dialogs.push(DesktopDialogInfo {
                hwnd: isize_from_hwnd(*p_hwnd),
                title: p_title.clone(),
                class_name: p_cls.clone(),
                rect_norm: norm_r,
            });
        }

        let true_cond = unsafe {
            self.uia
                .CreateTrueCondition()
                .map_err(|e| DesktopErrorCode::DesktopError.err(format!("CreateTrueCondition: {}", e)))?
        };

        struct RawCandidate {
            element: IUIAutomationElement,
            role: &'static str,
            is_primary: bool,
            in_dialog: bool,
            name: String,
            automation_id: Option<String>,
            class_name: Option<String>,
            value: Option<String>,
            enabled: bool,
            is_password: bool,
            rect_phys: [i32; 4],
            rect_norm: [i32; 4],
            center_norm: [i32; 2],
            high_risk: Option<String>,
        }

        let mut candidates: Vec<RawCandidate> = Vec::new();

        // Walk active owned modal dialogs first, then main bound window
        let mut scan_roots: Vec<(HWND, bool)> = popups.iter().map(|(h, _, _, _)| (*h, true)).collect();
        scan_roots.push((bound_hwnd, false));

        for (root_hwnd, in_dialog) in scan_roots {
            wake_lazy_accessibility(root_hwnd);
            let Ok(root_el) = (unsafe { self.uia.ElementFromHandle(root_hwnd) }) else {
                continue;
            };
            // Chromium/Electron apps build their AXTree asynchronously after the first UIA query.
            // Retry briefly if the initial pass sees only the outer window shell (< 5 elements).
            let mut arr_opt = unsafe {
                root_el
                    .FindAllBuildCache(TreeScope_Descendants, &true_cond, &self.cache_req)
                    .ok()
            };
            if !in_dialog {
                for wait_ms in [200u64, 260u64] {
                    let cur_len = arr_opt
                        .as_ref()
                        .map(|a| unsafe { a.Length().unwrap_or(0) })
                        .unwrap_or(0);
                    if cur_len >= 6 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(wait_ms));
                    wake_lazy_accessibility(root_hwnd);
                    arr_opt = unsafe {
                        root_el
                            .FindAllBuildCache(TreeScope_Descendants, &true_cond, &self.cache_req)
                            .ok()
                    };
                }
            }
            let Some(arr) = arr_opt else {
                continue;
            };
            let len = unsafe { arr.Length().unwrap_or(0) };
            for i in 0..len {
                let Ok(el) = (unsafe { arr.GetElement(i) }) else {
                    continue;
                };
                let Ok(ct) = (unsafe { el.CachedControlType() }) else {
                    continue;
                };
                let Some((role, is_primary)) = control_type_to_role(ct, in_dialog) else {
                    continue;
                };
                let offscreen = unsafe { el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false) };
                if offscreen && !include_offscreen {
                    continue;
                }
                let enabled = unsafe { el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
                let is_password =
                    unsafe { el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(false) };
                let name = unsafe {
                    el.CachedName()
                        .map(|b| b.to_string().trim().chars().take(120).collect::<String>())
                        .unwrap_or_default()
                };
                let automation_id = unsafe {
                    el.CachedAutomationId()
                        .ok()
                        .map(|b| b.to_string().trim().chars().take(80).collect::<String>())
                        .filter(|s| !s.is_empty())
                };
                let class_name = unsafe {
                    el.CachedClassName()
                        .ok()
                        .map(|b| b.to_string().trim().chars().take(80).collect::<String>())
                        .filter(|s| !s.is_empty())
                };
                let br = unsafe { el.CachedBoundingRectangle().unwrap_or_default() };
                let bw = br.right - br.left;
                let bh = br.bottom - br.top;
                if bw <= 0 || bh <= 0 {
                    continue;
                }
                let rect_phys = [br.left, br.top, bw, bh];
                let (rect_norm, center_norm) = phys_rect_to_norm(rect_phys, win_rect);

                if is_primary {
                    if name.is_empty()
                        && automation_id.is_none()
                        && !matches!(role, "edit" | "document" | "combobox" | "statusbar")
                    {
                        continue;
                    }
                } else if !in_dialog {
                    let is_canvas = automation_id
                        .as_deref()
                        .map(is_workspace_canvas_aid)
                        .unwrap_or(false);
                    if !is_canvas {
                        if name.is_empty()
                            || name.chars().count() > 80
                            || is_pure_accelerator_hint(&name)
                            || name.contains("要获取缺失的图片说明")
                        {
                            continue;
                        }
                        // Skip giant full-window wrapper divs/panes
                        if rect_norm[2] >= 880 && rect_norm[3] >= 880 {
                            continue;
                        }
                    }
                } else if name.is_empty() && automation_id.is_none() {
                    continue;
                }

                let value = if is_password {
                    Some("***".to_string())
                } else if matches!(role, "edit" | "combobox" | "statusbar") {
                    unsafe {
                        el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                            .ok()
                            .and_then(|vp| vp.CurrentValue().ok())
                            .map(|b| b.to_string().trim().chars().take(120).collect::<String>())
                            .filter(|s| !s.is_empty())
                    }
                } else {
                    None
                };

                let high_risk = detect_high_risk_keyword(&name, automation_id.as_deref(), &extra_kw);
                candidates.push(RawCandidate {
                    element: el,
                    role,
                    is_primary,
                    in_dialog,
                    name,
                    automation_id,
                    class_name,
                    value,
                    enabled,
                    is_password,
                    rect_phys,
                    rect_norm,
                    center_norm,
                    high_risk,
                });
            }
        }

        // Deduplicate nested wrapper + inner text pairs with identical name & near-identical rect
        let mut deduped: Vec<RawCandidate> = Vec::with_capacity(candidates.len());
        for cand in candidates {
            let norm_name = cand.name.to_ascii_lowercase();
            if !norm_name.is_empty() {
                if let Some(pos) = deduped.iter().position(|existing| {
                    existing.in_dialog == cand.in_dialog
                        && existing.name.to_ascii_lowercase() == norm_name
                        && (existing.rect_norm[0] - cand.rect_norm[0]).abs() <= 10
                        && (existing.rect_norm[1] - cand.rect_norm[1]).abs() <= 10
                        && (existing.rect_norm[2] - cand.rect_norm[2]).abs() <= 18
                        && (existing.rect_norm[3] - cand.rect_norm[3]).abs() <= 18
                }) {
                    let keep_new = (!deduped[pos].is_primary && cand.is_primary)
                        || (deduped[pos].is_primary == cand.is_primary
                            && (cand.rect_norm[2] as i64 * cand.rect_norm[3] as i64)
                                < (deduped[pos].rect_norm[2] as i64 * deduped[pos].rect_norm[3] as i64));
                    if keep_new {
                        deduped[pos] = cand;
                    }
                    continue;
                }
            }
            deduped.push(cand);
        }

        // Prioritize dialog nodes -> Tier 1 interactive -> Tier 2 hybrid named controls,
        // sorted cleanly in top-to-bottom visual reading order within each tier.
        deduped.sort_by_key(|c| {
            let tier = if c.in_dialog {
                0
            } else if c.is_primary {
                1
            } else {
                2
            };
            (tier, c.rect_norm[1] / 20, c.rect_norm[0])
        });

        let mut nodes = Vec::new();
        let mut elem_map: HashMap<String, CachedUiaEntry> = HashMap::new();
        let mut next_idx: usize = 1;
        for c in deduped.into_iter().take(max_nodes) {
            let ref_id = format!("@u{}", next_idx);
            next_idx += 1;
            let node = DesktopUiNode {
                ref_id: ref_id.clone(),
                role: c.role.to_string(),
                name: c.name,
                automation_id: c.automation_id,
                class_name: c.class_name,
                value: c.value,
                enabled: c.enabled,
                is_password: c.is_password,
                in_dialog: c.in_dialog,
                rect_norm: c.rect_norm,
                center_norm: c.center_norm,
                high_risk: c.high_risk,
            };
            elem_map.insert(
                ref_id,
                CachedUiaEntry {
                    element: c.element,
                    node: node.clone(),
                    rect_phys: c.rect_phys,
                },
            );
            nodes.push(node);
        }

        self.elements = elem_map;
        self.last_nodes = nodes.clone();
        Ok((nodes, dialogs))
    }

    fn handle_snapshot(&mut self, req: DesktopSnapshotReq) -> Result<Value, String> {
        let (bound_hwnd, bound_pid, win_rect) = self.require_bound()?;
        let max_nodes = req.max_nodes.unwrap_or(220).clamp(10, 400);
        let include_offscreen = req.include_offscreen.unwrap_or(false);
        let (nodes, dialogs) =
            self.collect_uia_snapshot(bound_hwnd, bound_pid, win_rect, max_nodes, include_offscreen)?;
        let win_info = window_info_for_hwnd(bound_hwnd, Some(isize_from_hwnd(bound_hwnd)));
        let mut out = json!({
            "ok": true,
            "window": win_info,
            "active_dialogs": dialogs,
            "nodes": nodes,
            "node_count": nodes.len(),
            "emergency_stopped": check_emergency_hotkey_pressed(&self.emergency_stopped),
        });

        if req.som == Some(true) || req.grid == Some(true) {
            if let Ok((rgba, w, h, _)) = capture_bound_with_popups(bound_hwnd, bound_pid) {
                if let Ok(saved) = render_desktop_capture_png(
                    &self.data_dir,
                    &rgba,
                    w,
                    h,
                    CaptureRenderOptions {
                        crop_norm: None,
                        max_dim: 1280,
                        som_nodes: if req.som == Some(true) {
                            Some(&self.last_nodes)
                        } else {
                            None
                        },
                        highlight_ref: None,
                        grid: req.grid == Some(true),
                        last_action_norm: self.last_action_norm,
                    },
                ) {
                    out["screenshot"] = serde_json::to_value(saved).unwrap_or(Value::Null);
                }
            }
        }
        Ok(out)
    }

    fn handle_read_text(&mut self, req: DesktopReadTextReq) -> Result<Value, String> {
        let (bound_hwnd, bound_pid, win_rect) = self.require_bound()?;
        if self.elements.is_empty() {
            let _ = self.collect_uia_snapshot(bound_hwnd, bound_pid, win_rect, 160, false);
        }
        let tail_lines = req.tail_lines.unwrap_or(120).clamp(1, 1000);
        let max_chars = req.max_chars.unwrap_or(12000).clamp(100, 32000);

        let resolved_ref = if let Some(tref) = req.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            tref.to_string()
        } else if let Some(aid) = req.automation_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let low = aid.to_ascii_lowercase();
            self.last_nodes
                .iter()
                .find(|n| {
                    n.automation_id
                        .as_deref()
                        .map(|a| a.to_ascii_lowercase().contains(&low))
                        .unwrap_or(false)
                })
                .map(|n| n.ref_id.clone())
                .ok_or_else(|| DesktopErrorCode::ElementNotFound.err(format!("no control matching automation_id '{}'", aid)))?
        } else if let Some(cls) = req.class_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let low = cls.to_ascii_lowercase();
            self.last_nodes
                .iter()
                .find(|n| {
                    n.class_name
                        .as_deref()
                        .map(|c| c.to_ascii_lowercase().contains(&low))
                        .unwrap_or(false)
                })
                .map(|n| n.ref_id.clone())
                .ok_or_else(|| DesktopErrorCode::ElementNotFound.err(format!("no control matching class_name '{}'", cls)))?
        } else {
            // Default to largest non-password document / edit / list control (typically Build/Flash Output pane)
            self.last_nodes
                .iter()
                .filter(|n| {
                    !n.is_password && matches!(n.role.as_str(), "document" | "edit" | "statusbar")
                })
                .max_by_key(|n| (n.rect_norm[2] as i64) * (n.rect_norm[3] as i64))
                .map(|n| n.ref_id.clone())
                .ok_or_else(|| DesktopErrorCode::ElementNotFound.err("no readable text/log control found in snapshot"))?
        };

        let entry = self
            .elements
            .get(&resolved_ref)
            .ok_or_else(|| DesktopErrorCode::ElementNotFound.err(format!("unknown target_ref '{}'; run orlo_desktop_snapshot first", resolved_ref)))?;
        if entry.node.is_password {
            return Err(DesktopErrorCode::ForbiddenTarget
                .err(format!("refusing to read password control {}", resolved_ref)));
        }

        // 1. UIA TextPattern
        let mut extracted: Option<(String, &'static str)> = unsafe {
            entry
                .element
                .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                .ok()
                .and_then(|tp| tp.DocumentRange().ok())
                .and_then(|range| range.GetText((max_chars * 2).min(120_000) as i32).ok())
                .map(|b| (b.to_string(), "uia_text_pattern"))
        };

        // 2. UIA ValuePattern
        if extracted.as_ref().map(|(s, _)| s.is_empty()).unwrap_or(true) {
            extracted = unsafe {
                entry
                    .element
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .ok()
                    .and_then(|vp| vp.CurrentValue().ok())
                    .map(|b| (b.to_string(), "uia_value_pattern"))
            };
        }

        // 3. Native HWND WM_GETTEXT (works reliably on Keil / MFC / classic Win32 Edit & RichEdit)
        if extracted.as_ref().map(|(s, _)| s.is_empty()).unwrap_or(true) {
            if let Ok(ctrl_hwnd) = unsafe { entry.element.CurrentNativeWindowHandle() } {
                if isize_from_hwnd(ctrl_hwnd) != 0 {
                    if let Some(txt) = read_hwnd_wm_gettext(ctrl_hwnd, max_chars * 2) {
                        extracted = Some((txt, "win32_wm_gettext"));
                    }
                }
            }
        }

        // 4. Descendant text / list-item name join fallback
        if extracted.as_ref().map(|(s, _)| s.is_empty()).unwrap_or(true) {
            if let Ok(cond) = unsafe { self.uia.CreateTrueCondition() } {
                if let Ok(arr) = unsafe {
                    entry
                        .element
                        .FindAllBuildCache(TreeScope_Descendants, &cond, &self.cache_req)
                } {
                    let len = unsafe { arr.Length().unwrap_or(0) }.min(400);
                    let mut parts = Vec::new();
                    for i in 0..len {
                        if let Ok(ch) = unsafe { arr.GetElement(i) } {
                            if let Ok(nm) = unsafe { ch.CachedName() } {
                                let s = nm.to_string();
                                if !s.trim().is_empty() {
                                    parts.push(s);
                                }
                            }
                        }
                    }
                    if !parts.is_empty() {
                        extracted = Some((parts.join("\n"), "uia_subtree_names"));
                    }
                }
            }
        }

        let (raw_text, source) = extracted.unwrap_or_else(|| (entry.node.name.clone(), "uia_name"));
        let normalized = raw_text.replace("\r\n", "\n").replace('\r', "\n");
        let lines: Vec<&str> = normalized.lines().collect();
        let total_lines = lines.len();
        let sliced = if lines.len() > tail_lines {
            &lines[lines.len() - tail_lines..]
        } else {
            &lines[..]
        };
        let joined = sliced.join("\n");
        let truncated_chars = joined.chars().count() > max_chars;
        let final_text: String = if truncated_chars {
            let skip = joined.chars().count().saturating_sub(max_chars);
            joined.chars().skip(skip).collect()
        } else {
            joined
        };

        Ok(json!({
            "ok": true,
            "target_ref": resolved_ref,
            "control_name": entry.node.name,
            "role": entry.node.role,
            "source": source,
            "total_lines": total_lines,
            "line_count": sliced.len(),
            "truncated": total_lines > tail_lines || truncated_chars,
            "text": final_text,
        }))
    }

    fn handle_screenshot(&mut self, req: DesktopScreenshotReq) -> Result<Value, String> {
        let (bound_hwnd, bound_pid, _win_rect) = self.require_bound()?;
        let (rgba, w, h, win_rect) = capture_bound_with_popups(bound_hwnd, bound_pid)?;
        let saved = render_desktop_capture_png(
            &self.data_dir,
            &rgba,
            w,
            h,
            CaptureRenderOptions {
                crop_norm: req.crop_norm,
                max_dim: req.max_dim.unwrap_or(1280),
                som_nodes: if req.som == Some(true) {
                    Some(&self.last_nodes)
                } else {
                    None
                },
                highlight_ref: None,
                grid: req.grid == Some(true),
                last_action_norm: if req.show_last_action != Some(false) {
                    self.last_action_norm
                } else {
                    None
                },
            },
        )?;
        Ok(json!({
            "ok": true,
            "filename": saved.filename,
            "preview_url": saved.preview_url,
            "width": saved.width,
            "height": saved.height,
            "bytes": saved.bytes,
            "crop_norm": saved.crop_norm,
            "window": window_info_for_hwnd(bound_hwnd, Some(isize_from_hwnd(bound_hwnd))),
            "window_rect_phys": win_rect,
            "last_action_norm": self.last_action_norm,
        }))
    }

    fn handle_act(&mut self, req: DesktopActReq) -> Result<Value, String> {
        if check_emergency_hotkey_pressed(&self.emergency_stopped) {
            return Err(DesktopErrorCode::EmergencyStopped
                .err("desktop automation halted by emergency stop (Ctrl+Alt+Esc or UI stop)"));
        }
        let steps = req.normalized_steps()?;
        let (bound_hwnd, bound_pid, mut win_rect) = self.require_bound()?;
        let before_title = read_window_title(bound_hwnd);
        let before_node_count = self.last_nodes.len();
        let initial_dialogs: HashSet<isize> = find_owned_popups(isize_from_hwnd(bound_hwnd), bound_pid)
            .into_iter()
            .map(|(h, _, _, _)| isize_from_hwnd(h))
            .collect();
        let delay_ms = req.delay_ms.unwrap_or(60).min(2000);
        let confirm_high_risk = req.confirm_high_risk == Some(true);

        let mut results: Vec<Value> = Vec::new();
        let mut short_circuited_reason: Option<String> = None;

        for (idx, step) in steps.iter().enumerate() {
            if check_emergency_hotkey_pressed(&self.emergency_stopped) {
                return Err(DesktopErrorCode::EmergencyStopped.err(format!(
                    "aborted before step {} due to emergency stop",
                    idx
                )));
            }

            let act = step.action.trim().to_ascii_lowercase();
            // Short-circuit if a new modal popup appeared during a multi-step sequence
            if idx > 0 && !matches!(act.as_str(), "wait_ui" | "sleep") {
                let current_popups = find_owned_popups(isize_from_hwnd(bound_hwnd), bound_pid);
                let has_new_dialog = current_popups
                    .iter()
                    .any(|(h, _, _, _)| !initial_dialogs.contains(&isize_from_hwnd(*h)));
                if has_new_dialog {
                    short_circuited_reason = Some("dialog_opened".to_string());
                    break;
                }
            }

            // Refresh window rect before each step
            if let Some(r) = read_window_rect_phys(bound_hwnd) {
                win_rect = r;
            }

            // High-risk guard on target_ref before executing any click/invoke/toggle/select
            if let Some(tref) = step.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(entry) = self.elements.get(tref) {
                    if let Some(ref kw) = entry.node.high_risk {
                        if !confirm_high_risk {
                            let target_node = entry.node.clone();
                            let preview_url = capture_bound_with_popups(bound_hwnd, bound_pid)
                                .ok()
                                .and_then(|(rgba, w, h, _)| {
                                    render_desktop_capture_png(
                                        &self.data_dir,
                                        &rgba,
                                        w,
                                        h,
                                        CaptureRenderOptions {
                                            crop_norm: None,
                                            max_dim: 960,
                                            som_nodes: Some(&self.last_nodes),
                                            highlight_ref: Some(&target_node.ref_id),
                                            grid: false,
                                            last_action_norm: Some(target_node.center_norm),
                                        },
                                    )
                                    .ok()
                                })
                                .map(|s| s.preview_url);
                            return Ok(json!({
                                "ok": false,
                                "code": DesktopErrorCode::HighRiskConfirmationRequired.as_str(),
                                "error": format!(
                                    "High-risk desktop control '{}' ({}) matched '{}'; human approval with confirm_high_risk=true is required.",
                                    target_node.name, target_node.ref_id, kw
                                ),
                                "matched_keyword": kw,
                                "failed_step": idx,
                                "executed": results.len(),
                                "results": results,
                                "target": target_node,
                                "preview_url": preview_url,
                            }));
                        }
                    }
                }
            }

            let step_res = self.execute_single_step(idx, step, bound_hwnd, bound_pid, win_rect)?;
            self.action_count += 1;
            results.push(step_res);

            if idx + 1 < steps.len() && delay_ms > 0 {
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
        }

        let after_title = read_window_title(bound_hwnd);
        let after_popups = find_owned_popups(isize_from_hwnd(bound_hwnd), bound_pid);
        let after_dialog_hwnds: HashSet<isize> =
            after_popups.iter().map(|(h, _, _, _)| isize_from_hwnd(*h)).collect();
        let new_dialogs: Vec<String> = after_popups
            .iter()
            .filter(|(h, _, _, _)| !initial_dialogs.contains(&isize_from_hwnd(*h)))
            .map(|(_, t, c, _)| if t.is_empty() { c.clone() } else { t.clone() })
            .collect();
        let closed_count = initial_dialogs.difference(&after_dialog_hwnds).count();

        let snap_val = if req.snapshot_after != Some(false) {
            let (nodes, dialogs) =
                self.collect_uia_snapshot(bound_hwnd, bound_pid, win_rect, 140, false)?;
            json!({
                "window": window_info_for_hwnd(bound_hwnd, Some(isize_from_hwnd(bound_hwnd))),
                "active_dialogs": dialogs,
                "nodes": nodes,
                "node_count": nodes.len(),
            })
        } else {
            Value::Null
        };

        let after_node_count = self.last_nodes.len();
        Ok(json!({
            "ok": true,
            "executed": results.len(),
            "short_circuited": short_circuited_reason.is_some(),
            "reason": short_circuited_reason,
            "results": results,
            "last_action_norm": self.last_action_norm,
            "diff": {
                "window_title_changed": before_title != after_title,
                "before_title": before_title,
                "after_title": after_title,
                "new_dialogs": new_dialogs,
                "closed_dialog_count": closed_count,
                "node_count_delta": after_node_count as i64 - before_node_count as i64,
            },
            "snapshot": snap_val,
        }))
    }

    fn execute_single_step(
        &mut self,
        idx: usize,
        step: &DesktopActStep,
        bound_hwnd: HWND,
        bound_pid: u32,
        win_rect: [i32; 4],
    ) -> Result<Value, String> {
        let act = step.action.trim().to_ascii_lowercase();
        let prefer_bg = step.prefer_background.unwrap_or(true);

        match act.as_str() {
            "focus" => {
                self.bring_target_foreground(bound_hwnd, bound_pid)?;
                Ok(json!({ "step": idx, "action": "focus", "mode": "win32_foreground", "ok": true }))
            }
            "sleep" => {
                let total = step.timeout_ms.unwrap_or(300).min(5000);
                let start = Instant::now();
                while start.elapsed() < Duration::from_millis(total) {
                    if check_emergency_hotkey_pressed(&self.emergency_stopped) {
                        return Err(DesktopErrorCode::EmergencyStopped.err("aborted during sleep"));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Ok(json!({ "step": idx, "action": "sleep", "ms": total, "ok": true }))
            }
            "wait_ui" => {
                let needle = step
                    .text
                    .as_deref()
                    .or(step.target_ref.as_deref())
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| DesktopErrorCode::InvalidInput.err("wait_ui requires text or target_ref"))?;
                let timeout = Duration::from_millis(step.timeout_ms.unwrap_or(3000).clamp(100, 15000));
                let start = Instant::now();
                loop {
                    if check_emergency_hotkey_pressed(&self.emergency_stopped) {
                        return Err(DesktopErrorCode::EmergencyStopped.err("aborted during wait_ui"));
                    }
                    let cur_rect = read_window_rect_phys(bound_hwnd).unwrap_or(win_rect);
                    let (nodes, dialogs) =
                        self.collect_uia_snapshot(bound_hwnd, bound_pid, cur_rect, 140, false)?;
                    let matched = nodes.iter().any(|n| {
                        n.ref_id.eq_ignore_ascii_case(&needle)
                            || n.name.to_ascii_lowercase().contains(&needle)
                            || n.value
                                .as_deref()
                                .map(|v| v.to_ascii_lowercase().contains(&needle))
                                .unwrap_or(false)
                    }) || dialogs
                        .iter()
                        .any(|d| d.title.to_ascii_lowercase().contains(&needle));
                    if matched {
                        return Ok(json!({
                            "step": idx,
                            "action": "wait_ui",
                            "matched": needle,
                            "elapsed_ms": start.elapsed().as_millis() as u64,
                            "ok": true,
                        }));
                    }
                    if start.elapsed() >= timeout {
                        return Err(DesktopErrorCode::Timeout.err(format!(
                            "wait_ui timed out after {}ms waiting for '{}'",
                            timeout.as_millis(),
                            needle
                        )));
                    }
                    std::thread::sleep(Duration::from_millis(120));
                }
            }
            "invoke" | "click" | "dblclick" | "right_click" | "toggle" | "select" | "expand" => {
                let has_xy = step.x.is_some() && step.y.is_some();
                if let Some(tref) = step.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let entry = self.elements.get(tref).ok_or_else(|| {
                        DesktopErrorCode::ElementNotFound.err(format!(
                            "unknown target_ref '{}' at step {}; run orlo_desktop_snapshot first",
                            tref, idx
                        ))
                    })?;
                    let center_norm = entry.node.center_norm;
                    let phys_cx = entry.rect_phys[0] + entry.rect_phys[2] / 2;
                    let phys_cy = entry.rect_phys[1] + entry.rect_phys[3] / 2;

                    // Background-first UIA Pattern execution (zero physical cursor theft)
                    if prefer_bg && !matches!(act.as_str(), "dblclick" | "right_click") && !has_xy {
                        let pattern_ok = unsafe {
                            match act.as_str() {
                                "toggle" => entry
                                    .element
                                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                                    .and_then(|p| p.Toggle())
                                    .is_ok(),
                                "select" => entry
                                    .element
                                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                                        UIA_SelectionItemPatternId,
                                    )
                                    .and_then(|p| p.Select())
                                    .is_ok(),
                                "expand" => entry
                                    .element
                                    .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                                        UIA_ExpandCollapsePatternId,
                                    )
                                    .and_then(|p| p.Expand())
                                    .is_ok(),
                                _ => entry
                                    .element
                                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                                    .and_then(|p| p.Invoke())
                                    .is_ok()
                                    || entry
                                        .element
                                        .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                                            UIA_SelectionItemPatternId,
                                        )
                                        .and_then(|p| p.Select())
                                        .is_ok()
                                    || entry
                                        .element
                                        .GetCurrentPatternAs::<IUIAutomationTogglePattern>(
                                            UIA_TogglePatternId,
                                        )
                                        .and_then(|p| p.Toggle())
                                        .is_ok()
                                    || entry
                                        .element
                                        .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                                            UIA_ExpandCollapsePatternId,
                                        )
                                        .and_then(|p| p.Expand())
                                        .is_ok(),
                            }
                        };
                        if pattern_ok {
                            self.last_action_norm = Some(center_norm);
                            return Ok(json!({
                                "step": idx,
                                "action": act,
                                "target_ref": tref,
                                "mode": "uia_pattern",
                                "coords_norm": center_norm,
                                "ok": true,
                            }));
                        }
                    }

                    // Foreground SendInput fallback on the UIA control center
                    self.bring_target_foreground(bound_hwnd, bound_pid)?;
                    verify_screen_point_belongs_to_pid(phys_cx, phys_cy, bound_pid)?;
                    let (ax, ay) = phys_to_virtual_desk_abs(phys_cx, phys_cy);
                    send_mouse_input(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    std::thread::sleep(Duration::from_millis(15));
                    match act.as_str() {
                        "right_click" => {
                            send_mouse_input(ax, ay, 0, MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                            send_mouse_input(ax, ay, 0, MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                        }
                        "dblclick" => {
                            for _ in 0..2 {
                                send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                                send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                                std::thread::sleep(Duration::from_millis(35));
                            }
                        }
                        _ => {
                            send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                            send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                        }
                    }
                    self.last_action_norm = Some(center_norm);
                    return Ok(json!({
                        "step": idx,
                        "action": act,
                        "target_ref": tref,
                        "mode": "send_input_fallback",
                        "coords_norm": center_norm,
                        "ok": true,
                    }));
                }

                // Normalized coordinate click (e.g. canvas / oscilloscope waveform)
                let (Some(nx), Some(ny)) = (step.x, step.y) else {
                    return Err(DesktopErrorCode::InvalidInput
                        .err(format!("step {} ({}) requires target_ref or normalized x, y", idx, act)));
                };
                self.bring_target_foreground(bound_hwnd, bound_pid)?;
                let cur_rect = read_window_rect_phys(bound_hwnd).unwrap_or(win_rect);
                let (px, py) = norm_point_to_phys(nx, ny, cur_rect);
                verify_screen_point_belongs_to_pid(px, py, bound_pid)?;
                let (ax, ay) = phys_to_virtual_desk_abs(px, py);
                send_mouse_input(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                std::thread::sleep(Duration::from_millis(15));
                match act.as_str() {
                    "right_click" => {
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    }
                    "dblclick" => {
                        for _ in 0..2 {
                            send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                            send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                            std::thread::sleep(Duration::from_millis(35));
                        }
                    }
                    _ => {
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    }
                }
                let norm_pt = [
                    nx.round().clamp(0.0, NORM_MAX as f64) as i32,
                    ny.round().clamp(0.0, NORM_MAX as f64) as i32,
                ];
                self.last_action_norm = Some(norm_pt);
                Ok(json!({
                    "step": idx,
                    "action": act,
                    "mode": "send_input_coords",
                    "coords_norm": norm_pt,
                    "ok": true,
                }))
            }
            "drag" => {
                let (Some(x0), Some(y0), Some(x1), Some(y1)) = (step.x, step.y, step.to_x, step.to_y) else {
                    return Err(DesktopErrorCode::InvalidInput
                        .err("drag requires x, y, to_x, to_y in normalized [0..1000] coordinates"));
                };
                self.bring_target_foreground(bound_hwnd, bound_pid)?;
                let cur_rect = read_window_rect_phys(bound_hwnd).unwrap_or(win_rect);
                let (px0, py0) = norm_point_to_phys(x0, y0, cur_rect);
                let (px1, py1) = norm_point_to_phys(x1, y1, cur_rect);
                verify_screen_point_belongs_to_pid(px0, py0, bound_pid)?;
                verify_screen_point_belongs_to_pid(px1, py1, bound_pid)?;
                let (ax0, ay0) = phys_to_virtual_desk_abs(px0, py0);
                send_mouse_input(ax0, ay0, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                std::thread::sleep(Duration::from_millis(15));
                send_mouse_input(ax0, ay0, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                for s in 1..=6 {
                    let t = s as f64 / 6.0;
                    let mx = px0 + ((px1 - px0) as f64 * t).round() as i32;
                    let my = py0 + ((py1 - py0) as f64 * t).round() as i32;
                    let (amx, amy) = phys_to_virtual_desk_abs(mx, my);
                    send_mouse_input(amx, amy, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    std::thread::sleep(Duration::from_millis(18));
                }
                let (ax1, ay1) = phys_to_virtual_desk_abs(px1, py1);
                send_mouse_input(ax1, ay1, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                let end_norm = [
                    x1.round().clamp(0.0, NORM_MAX as f64) as i32,
                    y1.round().clamp(0.0, NORM_MAX as f64) as i32,
                ];
                self.last_action_norm = Some(end_norm);
                Ok(json!({ "step": idx, "action": "drag", "mode": "send_input_drag", "to_norm": end_norm, "ok": true }))
            }
            "wheel" => {
                let nx = step.x.unwrap_or(500.0);
                let ny = step.y.unwrap_or(500.0);
                let delta = step.delta_y.unwrap_or(-120).clamp(-1200, 1200);
                self.bring_target_foreground(bound_hwnd, bound_pid)?;
                let cur_rect = read_window_rect_phys(bound_hwnd).unwrap_or(win_rect);
                let (px, py) = norm_point_to_phys(nx, ny, cur_rect);
                verify_screen_point_belongs_to_pid(px, py, bound_pid)?;
                let (ax, ay) = phys_to_virtual_desk_abs(px, py);
                send_mouse_input(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                std::thread::sleep(Duration::from_millis(15));
                send_mouse_input(ax, ay, delta as u32, MOUSEEVENTF_WHEEL);
                Ok(json!({ "step": idx, "action": "wheel", "delta_y": delta, "ok": true }))
            }
            "fill" => {
                let text = step
                    .text
                    .as_deref()
                    .ok_or_else(|| DesktopErrorCode::InvalidInput.err("fill requires text"))?;
                let clear_first = step.clear_first.unwrap_or(true);

                if let Some(tref) = step.target_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let entry = self.elements.get(tref).ok_or_else(|| {
                        DesktopErrorCode::ElementNotFound.err(format!("unknown target_ref '{}'", tref))
                    })?;
                    let center_norm = entry.node.center_norm;
                    let phys_cx = entry.rect_phys[0] + entry.rect_phys[2] / 2;
                    let phys_cy = entry.rect_phys[1] + entry.rect_phys[3] / 2;

                    // Path 1: Zero-focus UIA ValuePattern.SetValue (immune to Chinese IME)
                    if prefer_bg {
                        let set_ok = unsafe {
                            entry
                                .element
                                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                                .ok()
                                .filter(|vp| !vp.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true))
                                .and_then(|vp| vp.SetValue(&BSTR::from(text)).ok())
                                .is_some()
                        };
                        if set_ok {
                            self.last_action_norm = Some(center_norm);
                            return Ok(json!({
                                "step": idx,
                                "action": "fill",
                                "target_ref": tref,
                                "mode": "uia_value",
                                "ok": true,
                            }));
                        }
                    }

                    // Path 2: Foreground focus + IME-safe Clipboard Transaction
                    self.bring_target_foreground(bound_hwnd, bound_pid)?;
                    let focused = unsafe { entry.element.SetFocus().is_ok() };
                    if !focused {
                        verify_screen_point_belongs_to_pid(phys_cx, phys_cy, bound_pid)?;
                        let (ax, ay) = phys_to_virtual_desk_abs(phys_cx, phys_cy);
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                        send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    }
                    std::thread::sleep(Duration::from_millis(25));
                    paste_text_via_clipboard_transaction(text, clear_first)?;
                    self.last_action_norm = Some(center_norm);
                    return Ok(json!({
                        "step": idx,
                        "action": "fill",
                        "target_ref": tref,
                        "mode": "clipboard_paste",
                        "ok": true,
                    }));
                }

                // Coordinate or already-focused fill via Clipboard Transaction
                self.bring_target_foreground(bound_hwnd, bound_pid)?;
                if let (Some(nx), Some(ny)) = (step.x, step.y) {
                    let cur_rect = read_window_rect_phys(bound_hwnd).unwrap_or(win_rect);
                    let (px, py) = norm_point_to_phys(nx, ny, cur_rect);
                    verify_screen_point_belongs_to_pid(px, py, bound_pid)?;
                    let (ax, ay) = phys_to_virtual_desk_abs(px, py);
                    send_mouse_input(ax, ay, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    send_mouse_input(ax, ay, 0, MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                    std::thread::sleep(Duration::from_millis(25));
                }
                paste_text_via_clipboard_transaction(text, clear_first)?;
                Ok(json!({ "step": idx, "action": "fill", "mode": "clipboard_paste", "ok": true }))
            }
            "key" => {
                let chord = step
                    .key
                    .as_deref()
                    .or(step.text.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| DesktopErrorCode::InvalidInput.err("key action requires key chord (e.g. 'F7', 'Ctrl+S', 'Enter')"))?;
                self.bring_target_foreground(bound_hwnd, bound_pid)?;
                let fg = unsafe { GetForegroundWindow() };
                if is_hwnd_forbidden(fg) || read_window_pid(fg) != bound_pid {
                    return Err(DesktopErrorCode::ForbiddenTarget
                        .err("refusing key send because target window is not foreground"));
                }
                send_key_chord(chord)?;
                Ok(json!({ "step": idx, "action": "key", "key": chord, "ok": true }))
            }
            other => Err(DesktopErrorCode::InvalidInput.err(format!("unsupported desktop action '{}'", other))),
        }
    }
}
