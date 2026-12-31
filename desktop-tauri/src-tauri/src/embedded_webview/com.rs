//! Windows COM bridge for WebView2 (`ICoreWebView2`) scripting, CDP, history, dialogs, and capture.

use orlo_core::embedded_browser::BrowserErrorCode;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2ScriptDialogOpeningEventArgs,
    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, COREWEBVIEW2_SCRIPT_DIALOG_KIND,
    COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT, COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD,
    COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM, COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT,
};
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler, CapturePreviewCompletedHandler,
    ExecuteScriptCompletedHandler, HistoryChangedEventHandler, ScriptDialogOpeningEventHandler,
};
use windows::core::{IUnknown, BOOL, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::System::Com::StructuredStorage::{
    CreateStreamOnHGlobal, GetHGlobalFromStream,
};
use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

/// Registers an `ICoreWebView2::HistoryChanged` listener reporting `(can_go_back,
/// can_go_forward)` on every cross- or same-document history change.
pub fn register_history_listener(
    wv: &tauri::Webview,
    cb: Box<dyn Fn(bool, bool) + Send + 'static>,
) -> Result<(), String> {
    wv.with_webview(move |platform_wv| {
        let core = match unsafe { platform_wv.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(_) => return,
        };
        let handler = HistoryChangedEventHandler::create(Box::new(
            move |sender: Option<ICoreWebView2>, _args: Option<IUnknown>| {
                let mut back = BOOL(0);
                let mut fwd = BOOL(0);
                if let Some(c) = sender.as_ref() {
                    let _ = unsafe { c.CanGoBack(&mut back) };
                    let _ = unsafe { c.CanGoForward(&mut fwd) };
                }
                cb(back.as_bool(), fwd.as_bool());
                Ok(())
            },
        ));
        let mut token: i64 = 0;
        let _ = unsafe { core.add_HistoryChanged(&handler, &mut token) };
    })
    .map_err(|e| BrowserErrorCode::NotReady.err(format!("调度 WebView2 COM 线程失败: {}", e)))
}

/// Disables blocking OS modal JS dialogs (`alert`/`confirm`/`prompt`/`beforeunload`) and
/// intercepts them via `ScriptDialogOpening`, delegating the accept/dismiss decision to `cb`.
///
/// Callback signature: `cb(kind, uri, message, default_text) -> (accept, optional_prompt_result)`.
pub fn register_script_dialog_handler(
    wv: &tauri::Webview,
    cb: Box<dyn Fn(&str, String, String, String) -> (bool, Option<String>) + Send + 'static>,
) -> Result<(), String> {
    wv.with_webview(move |platform_wv| {
        let core = match unsafe { platform_wv.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(_) => return,
        };
        if let Ok(settings) = unsafe { core.Settings() } {
            let _ = unsafe { settings.SetAreDefaultScriptDialogsEnabled(false) };
        }
        let handler = ScriptDialogOpeningEventHandler::create(Box::new(
            move |_sender: Option<ICoreWebView2>,
                  args: Option<ICoreWebView2ScriptDialogOpeningEventArgs>| {
                let Some(a) = args else { return Ok(()) };
                let mut raw_kind = COREWEBVIEW2_SCRIPT_DIALOG_KIND(0);
                let _ = unsafe { a.Kind(&mut raw_kind) };
                let kind = match raw_kind {
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT => "alert",
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM => "confirm",
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT => "prompt",
                    COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD => "beforeunload",
                    _ => "unknown",
                };
                let mut uri_ptr = PWSTR::null();
                let uri = if unsafe { a.Uri(&mut uri_ptr) }.is_ok() {
                    take_pwstr(uri_ptr)
                } else {
                    String::new()
                };
                let mut msg_ptr = PWSTR::null();
                let message = if unsafe { a.Message(&mut msg_ptr) }.is_ok() {
                    take_pwstr(msg_ptr)
                } else {
                    String::new()
                };
                let mut def_ptr = PWSTR::null();
                let default_text = if unsafe { a.DefaultText(&mut def_ptr) }.is_ok() {
                    take_pwstr(def_ptr)
                } else {
                    String::new()
                };

                let (accept, prompt_text) = cb(kind, uri, message, default_text);
                if accept {
                    if kind == "prompt" {
                        if let Some(txt) = prompt_text {
                            let htxt = HSTRING::from(txt);
                            let _ = unsafe { a.SetResultText(PCWSTR(htxt.as_ptr())) };
                        }
                    }
                    let _ = unsafe { a.Accept() };
                }
                Ok(())
            },
        ));
        let mut token: i64 = 0;
        let _ = unsafe { core.add_ScriptDialogOpening(&handler, &mut token) };
    })
    .map_err(|e| BrowserErrorCode::NotReady.err(format!("调度 WebView2 COM 线程失败: {}", e)))
}

pub async fn exec_script_json(wv: &tauri::Webview, script: &str) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let script_owned = script.to_string();
    wv.with_webview(move |platform_wv| {
        let controller = platform_wv.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                let _ = tx.send(Err(format!("获取 CoreWebView2 失败: {}", e)));
                return;
            }
        };
        let tx_slot = Arc::new(Mutex::new(Some(tx)));
        let tx_cb = Arc::clone(&tx_slot);
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |err, json| {
            if let Ok(mut slot) = tx_cb.lock() {
                if let Some(sender) = slot.take() {
                    match err {
                        Ok(()) => {
                            let _ = sender.send(Ok(json));
                        }
                        Err(e) => {
                            let _ = sender.send(Err(format!("ExecuteScript 回调错误: {}", e)));
                        }
                    }
                }
            }
            Ok(())
        }));
        let hscript = HSTRING::from(script_owned);
        let call_res = unsafe { core.ExecuteScript(PCWSTR(hscript.as_ptr()), &handler) };
        if let Err(e) = call_res {
            if let Ok(mut slot) = tx_slot.lock() {
                if let Some(sender) = slot.take() {
                    let _ = sender.send(Err(format!("ExecuteScript 调用失败: {}", e)));
                }
            }
        }
    })
    .map_err(|e| format!("调度 WebView2 COM 线程失败: {}", e))?;

    let raw = tokio::time::timeout(Duration::from_secs(12), rx)
        .await
        .map_err(|_| BrowserErrorCode::Timeout.err("ExecuteScript 超时（12s）"))?
        .map_err(|_| "ExecuteScript 回调通道关闭".to_string())??;
    serde_json::from_str::<Value>(&raw).map_err(|e| format!("解析脚本返回值失败: {}", e))
}

pub async fn call_cdp(
    wv: &tauri::Webview,
    method: &str,
    params_json: &str,
) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let method_owned = method.to_string();
    let method_for_call = method.to_string();
    let params_owned = params_json.to_string();
    wv.with_webview(move |platform_wv| {
        let controller = platform_wv.controller();
        let core = match unsafe { controller.CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                let _ = tx.send(Err(format!("获取 CoreWebView2 失败: {}", e)));
                return;
            }
        };
        let tx_slot = Arc::new(Mutex::new(Some(tx)));
        let tx_cb = Arc::clone(&tx_slot);
        let handler =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |err, json| {
                if let Ok(mut slot) = tx_cb.lock() {
                    if let Some(sender) = slot.take() {
                        match err {
                            Ok(()) => {
                                let _ = sender.send(Ok(json));
                            }
                            Err(e) => {
                                let _ = sender
                                    .send(Err(format!("CDP {} 回调错误: {}", method_owned, e)));
                            }
                        }
                    }
                }
                Ok(())
            }));
        let hmethod = HSTRING::from(method_for_call);
        let hparams = HSTRING::from(params_owned);
        let call_res = unsafe {
            core.CallDevToolsProtocolMethod(
                PCWSTR(hmethod.as_ptr()),
                PCWSTR(hparams.as_ptr()),
                &handler,
            )
        };
        if let Err(e) = call_res {
            if let Ok(mut slot) = tx_slot.lock() {
                if let Some(sender) = slot.take() {
                    let _ = sender.send(Err(format!("CDP 调用失败: {}", e)));
                }
            }
        }
    })
    .map_err(|e| format!("调度 WebView2 COM 线程失败: {}", e))?;

    let raw = tokio::time::timeout(Duration::from_secs(12), rx)
        .await
        .map_err(|_| BrowserErrorCode::Timeout.err(format!("CDP {} 超时（12s）", method)))?
        .map_err(|_| "CDP 回调通道关闭".to_string())??;
    if raw.trim().is_empty() {
        Ok(Value::Object(Default::default()))
    } else {
        serde_json::from_str::<Value>(&raw).map_err(|e| format!("解析 CDP 返回值失败: {}", e))
    }
}

pub async fn navigate_history(wv: &tauri::Webview, back: bool) -> Result<(), String> {
    let (tx, rx) = oneshot::channel::<Result<(), String>>();
    wv.with_webview(move |platform_wv| {
        let res = (|| -> Result<(), String> {
            let core = unsafe { platform_wv.controller().CoreWebView2() }
                .map_err(|e| format!("获取 CoreWebView2 失败: {}", e))?;
            let mut can = BOOL(0);
            if back {
                let _ = unsafe { core.CanGoBack(&mut can) };
                if !can.as_bool() {
                    return Err(BrowserErrorCode::InvalidInput
                        .err("当前标签页没有可后退的历史记录（can_go_back = false）"));
                }
                unsafe { core.GoBack() }.map_err(|e| format!("后退失败: {}", e))?;
            } else {
                let _ = unsafe { core.CanGoForward(&mut can) };
                if !can.as_bool() {
                    return Err(BrowserErrorCode::InvalidInput
                        .err("当前标签页没有可前进的历史记录（can_go_forward = false）"));
                }
                unsafe { core.GoForward() }.map_err(|e| format!("前进失败: {}", e))?;
            }
            Ok(())
        })();
        let _ = tx.send(res);
    })
    .map_err(|e| format!("调度 WebView2 线程失败: {}", e))?;

    tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .map_err(|_| BrowserErrorCode::Timeout.err("历史导航超时"))?
        .map_err(|_| "历史导航通道关闭".to_string())?
}

pub async fn query_history_flags(wv: &tauri::Webview) -> Result<(bool, bool), String> {
    let (tx, rx) = oneshot::channel::<(bool, bool)>();
    wv.with_webview(move |platform_wv| {
        let mut back = BOOL(0);
        let mut fwd = BOOL(0);
        if let Ok(core) = unsafe { platform_wv.controller().CoreWebView2() } {
            let _ = unsafe { core.CanGoBack(&mut back) };
            let _ = unsafe { core.CanGoForward(&mut fwd) };
        }
        let _ = tx.send((back.as_bool(), fwd.as_bool()));
    })
    .map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .map_err(|_| "timeout".to_string())?
        .map_err(|_| "closed".to_string())
}

pub fn set_zoom_factor_now(wv: &tauri::Webview, factor: f64) {
    let clamped = factor.clamp(0.25, 3.0);
    let _ = wv.with_webview(move |platform_wv| {
        let _ = unsafe { platform_wv.controller().SetZoomFactor(clamped) };
    });
}

pub async fn set_zoom_factor(wv: &tauri::Webview, factor: f64) -> Result<(), String> {
    let clamped = factor.clamp(0.25, 3.0);
    let (tx, rx) = oneshot::channel::<Result<(), String>>();
    wv.with_webview(move |platform_wv| {
        let res = unsafe { platform_wv.controller().SetZoomFactor(clamped) }
            .map_err(|e| format!("SetZoomFactor 失败: {}", e));
        let _ = tx.send(res);
    })
    .map_err(|e| format!("调度 WebView2 线程失败: {}", e))?;
    tokio::time::timeout(Duration::from_secs(4), rx)
        .await
        .map_err(|_| "SetZoomFactor 超时".to_string())?
        .map_err(|_| "通道关闭".to_string())?
}

pub async fn open_devtools(wv: &tauri::Webview) -> Result<(), String> {
    let (tx, rx) = oneshot::channel::<Result<(), String>>();
    wv.with_webview(move |platform_wv| {
        let res = unsafe {
            platform_wv
                .controller()
                .CoreWebView2()
                .and_then(|c| c.OpenDevToolsWindow())
        }
        .map_err(|e| format!("打开 DevTools 失败: {}", e));
        let _ = tx.send(res);
    })
    .map_err(|e| format!("调度 WebView2 线程失败: {}", e))?;
    tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .map_err(|_| "打开 DevTools 超时".to_string())?
        .map_err(|_| "通道关闭".to_string())?
}

pub async fn capture_preview_png(wv: &tauri::Webview) -> Result<Vec<u8>, String> {
    let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
    wv.with_webview(move |platform_wv| {
        let core = match unsafe { platform_wv.controller().CoreWebView2() } {
            Ok(c) => c,
            Err(e) => {
                let _ = tx.send(Err(format!("获取 CoreWebView2 失败: {}", e)));
                return;
            }
        };
        let stream = match unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) } {
            Ok(s) => s,
            Err(e) => {
                let _ = tx.send(Err(format!("创建内存 IStream 失败: {}", e)));
                return;
            }
        };
        let tx_slot = Arc::new(Mutex::new(Some(tx)));
        let tx_cb = Arc::clone(&tx_slot);
        let stream_cb = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |err| {
            if let Ok(mut slot) = tx_cb.lock() {
                if let Some(sender) = slot.take() {
                    let res = match err {
                        Ok(()) => (|| -> Result<Vec<u8>, String> {
                            let mut stat = STATSTG::default();
                            let _ = unsafe { stream_cb.Stat(&mut stat, STATFLAG_NONAME) };
                            let hglobal = unsafe { GetHGlobalFromStream(&stream_cb) }
                                .map_err(|e| format!("GetHGlobalFromStream 失败: {}", e))?;
                            let alloc_len = unsafe { GlobalSize(hglobal) };
                            let byte_len = if stat.cbSize > 0 {
                                (stat.cbSize as usize).min(alloc_len)
                            } else {
                                alloc_len
                            };
                            if byte_len == 0 {
                                return Err("CapturePreview 输出为空".to_string());
                            }
                            let ptr = unsafe { GlobalLock(hglobal) };
                            if ptr.is_null() {
                                return Err("GlobalLock 返回空指针".to_string());
                            }
                            let bytes =
                                unsafe { std::slice::from_raw_parts(ptr as *const u8, byte_len) }
                                    .to_vec();
                            let _ = unsafe { GlobalUnlock(hglobal) };
                            Ok(bytes)
                        })(),
                        Err(e) => Err(format!("CapturePreview 回调错误: {}", e)),
                    };
                    let _ = sender.send(res);
                }
            }
            Ok(())
        }));

        let call_res = unsafe {
            core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &handler,
            )
        };
        if let Err(e) = call_res {
            if let Ok(mut slot) = tx_slot.lock() {
                if let Some(sender) = slot.take() {
                    let _ = sender.send(Err(format!("CapturePreview 调用失败: {}", e)));
                }
            }
        }
    })
    .map_err(|e| format!("调度 WebView2 COM 线程失败: {}", e))?;

    tokio::time::timeout(Duration::from_secs(8), rx)
        .await
        .map_err(|_| BrowserErrorCode::Timeout.err("CapturePreview 超时（8s）"))?
        .map_err(|_| "CapturePreview 回调通道关闭".to_string())?
}
