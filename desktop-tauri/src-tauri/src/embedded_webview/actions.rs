//! Browser observation and automation actions: snapshot, AXTree, SoM, act, CDP eval, console, network, viewport, screenshot, picker.

use super::state::{
    map_key_to_cdp, parse_cdp_eval_response, parse_key_combo, DialogPolicyConfig,
    EmbeddedWebviewState, MAX_BROWSER_CAPTURES,
};
use super::EmbeddedWebviewManager;
use orlo_core::embedded_browser::{
    classify_browser_error, compute_auto_fit_zoom, compute_fixed_fit_zoom, decode_base64,
    parse_cdp_ax_interactive_nodes, parse_png_dimensions, prune_capture_dir, quad_to_rect,
    validate_device_scale_factor, validate_viewport_dims, BrowserActReq, BrowserActStep,
    BrowserErrorCode, BrowserScreenshotReq, BrowserSetViewportReq, BrowserSnapshotReq,
    BrowserViewportConfig,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use super::com;

async fn call_cdp_on_webview(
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

impl EmbeddedWebviewManager {
    pub(super) async fn show_som_marks(&self, wv: &tauri::Webview, marks: &[Value]) {
        let arr = serde_json::to_string(marks).unwrap_or_else(|_| "[]".to_string());
        let js = format!(
            "window.__wf_emb && window.__wf_emb.showSomMarks({}, {})",
            arr, self.lock_token_json
        );
        let _ = self.exec_script_raw(wv, &js).await;
    }

    pub(super) async fn hide_som_marks(&self, wv: &tauri::Webview) {
        let js = format!(
            "window.__wf_emb && window.__wf_emb.hideSomMarks({})",
            self.lock_token_json
        );
        let _ = self.exec_script_raw(wv, &js).await;
    }

    pub(super) fn build_som_marks(elements: &[Value]) -> (Vec<Value>, Vec<Value>) {
        let mut marks = Vec::new();
        let mut legend = Vec::new();
        for el in elements {
            if marks.len() >= 80 {
                break;
            }
            let Some(rect) = el.get("rect").and_then(|v| v.as_object()) else {
                continue;
            };
            let w = rect.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let h = rect.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if w <= 1.0 || h <= 1.0 {
                continue;
            }
            let mark_num = marks.len() + 1;
            let ref_id = el.get("ref").and_then(|v| v.as_str()).unwrap_or("");
            let role = el.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let text: String = el
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(48)
                .collect();
            let src = el.get("source").and_then(|v| v.as_str()).unwrap_or("dom");
            marks.push(json!({
                "mark": mark_num,
                "ref": ref_id,
                "source": src,
                "rect": el.get("rect").cloned().unwrap_or(Value::Null),
            }));
            legend.push(json!({
                "mark": mark_num,
                "ref": ref_id,
                "role": role,
                "text": text,
            }));
        }
        (marks, legend)
    }

    pub async fn snapshot(&self, req: BrowserSnapshotReq) -> Result<Value, String> {
        let (tid, wv) = self.webview_for(req.tab_id.as_deref())?;
        let mc = req.max_chars.unwrap_or(8000).clamp(500, 24000);
        let me = req.max_elements.unwrap_or(60).clamp(10, 240);
        let vp_only = req.viewport_only.unwrap_or(false);
        let script = format!(
            "window.__wf_emb ? window.__wf_emb.snapshot({}, {}, {}) : null",
            mc,
            me,
            if vp_only { "true" } else { "false" }
        );
        let res = self.exec_script_raw(&wv, &script).await?;
        let mut obj = res.as_object().cloned().ok_or_else(|| {
            BrowserErrorCode::NotReady.err("页面快照脚本未就绪（请稍候页面加载完成后重试）")
        })?;
        let tab_dialogs: Vec<Value> = {
            let mut g = self.lock_inner();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                tab.ax_refs.clear();
                if let Some(ec) = obj.get("console_error_count").and_then(|v| v.as_u64()) {
                    tab.console_error_count = ec as u32;
                }
                if let Some(t) = obj
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    tab.title = t.to_string();
                }
                if let Some(u) = obj
                    .get("url")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    tab.url = u.to_string();
                }
            }
            g.recent_dialogs
                .iter()
                .rev()
                .filter(|d| d.tab_id == tid)
                .take(5)
                .filter_map(|d| serde_json::to_value(d).ok())
                .collect()
        };

        let include_ax = req.include_ax_tree.unwrap_or(true);
        let dom_len = obj
            .get("elements")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let ax_budget = me.saturating_sub(dom_len).min(24);
        let mut ax_added = 0usize;
        if include_ax && ax_budget > 0 {
            if let Ok(ax_val) = self
                .call_cdp_raw(&wv, "Accessibility.getFullAXTree", json!({ "depth": 12 }))
                .await
            {
                let ax_nodes = parse_cdp_ax_interactive_nodes(&ax_val, 80);
                let mut seen_keys: BTreeSet<(String, String)> = obj
                    .get("elements")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|el| {
                                (
                                    el.get("role")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .trim()
                                        .to_ascii_lowercase(),
                                    el.get("text")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .trim()
                                        .to_ascii_lowercase(),
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                // Deduplicate first, then resolve box models concurrently to avoid serial COM latency.
                let mut candidates = Vec::new();
                for node in ax_nodes {
                    if candidates.len() >= ax_budget.saturating_mul(2).min(48) {
                        break;
                    }
                    let key = (
                        node.role.to_ascii_lowercase(),
                        node.name.trim().to_ascii_lowercase(),
                    );
                    if !key.1.is_empty() && seen_keys.contains(&key) {
                        continue;
                    }
                    if !key.1.is_empty() {
                        seen_keys.insert(key);
                    }
                    candidates.push(node);
                }

                let mut join_set = tokio::task::JoinSet::new();
                for (idx, node) in candidates.into_iter().enumerate() {
                    let wv_clone = wv.clone();
                    join_set.spawn(async move {
                        let bm = call_cdp_on_webview(
                            &wv_clone,
                            "DOM.getBoxModel",
                            json!({ "backendNodeId": node.backend_node_id }),
                        )
                        .await
                        .ok();
                        let rect = bm.and_then(|v| {
                            let quad = v
                                .get("model")
                                .and_then(|m| m.get("border").or_else(|| m.get("content")))
                                .and_then(|a| a.as_array())
                                .map(|arr| {
                                    arr.iter().filter_map(|n| n.as_f64()).collect::<Vec<_>>()
                                });
                            quad.as_deref().and_then(quad_to_rect)
                        });
                        (idx, node, rect)
                    });
                }

                let mut resolved = Vec::new();
                while let Some(res) = join_set.join_next().await {
                    if let Ok((idx, node, Some(rect))) = res {
                        resolved.push((idx, node, rect));
                    }
                }
                resolved.sort_by_key(|(idx, _, _)| *idx);

                let mut extra_els = Vec::new();
                let mut new_ax_refs = Vec::new();
                for (_, node, (left, top, width, height)) in resolved.into_iter().take(ax_budget) {
                    ax_added += 1;
                    let ref_id = format!("@a{}", ax_added);
                    new_ax_refs.push((ref_id.clone(), node.backend_node_id));
                    extra_els.push(json!({
                        "ref": ref_id,
                        "source": "ax_tree",
                        "role": node.role,
                        "text": node.name.chars().take(80).collect::<String>(),
                        "selector": "",
                        "rect": {
                            "x": left.round(),
                            "y": top.round(),
                            "width": width.round(),
                            "height": height.round(),
                        }
                    }));
                }

                if !extra_els.is_empty() {
                    if let Some(arr) = obj.get_mut("elements").and_then(|v| v.as_array_mut()) {
                        arr.extend(extra_els);
                    }
                    let mut g = self.lock_inner();
                    if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                        for (rid, bid) in new_ax_refs {
                            tab.ax_refs.insert(rid, bid);
                        }
                    }
                }
            }
        }
        let final_returned = obj
            .get("elements")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let base_total = obj
            .get("total_elements")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(dom_len);
        let final_total = base_total.saturating_add(ax_added).max(final_returned);
        obj.insert("total_elements".to_string(), json!(final_total));
        obj.insert("returned_elements".to_string(), json!(final_returned));
        obj.insert("max_elements".to_string(), json!(me));
        obj.insert("viewport_only".to_string(), json!(vp_only));
        obj.insert(
            "elements_truncated".to_string(),
            json!(final_total > final_returned),
        );
        obj.insert("include_ax_tree".to_string(), json!(include_ax));
        obj.insert("ax_elements_added".to_string(), json!(ax_added));
        obj.insert("tab_id".to_string(), json!(tid));
        if !tab_dialogs.is_empty() {
            obj.insert("recent_dialogs".to_string(), Value::Array(tab_dialogs));
        }

        let include_frames = req.include_frames.unwrap_or(false);
        obj.insert("include_frames".to_string(), json!(include_frames));
        if include_frames {
            let mut frame_texts: Vec<Value> = Vec::new();
            let mut frame_images: Vec<Value> = Vec::new();
            if let Ok(tree) = self.call_cdp_raw(&wv, "Page.getFrameTree", json!({})).await {
                fn collect_child_frames(
                    node: &Value,
                    is_root: bool,
                    out: &mut Vec<(String, String)>,
                ) {
                    if !is_root {
                        if let Some(f) = node.get("frame") {
                            let fid = f.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                            let furl = f.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                            if !fid.is_empty() && !furl.starts_with("about:blank") {
                                out.push((fid.to_string(), furl.to_string()));
                            }
                        }
                    }
                    if let Some(children) = node.get("childFrames").and_then(|v| v.as_array()) {
                        for ch in children {
                            collect_child_frames(ch, false, out);
                        }
                    }
                }
                let mut child_frames = Vec::new();
                if let Some(ft) = tree.get("frameTree") {
                    collect_child_frames(ft, true, &mut child_frames);
                }
                if child_frames.len() > 64 {
                    let drop_n = child_frames.len() - 64;
                    child_frames.drain(..drop_n);
                }
                for (f_idx, (fid, furl)) in child_frames.into_iter().enumerate() {
                    let Ok(world) = self
                        .call_cdp_raw(
                            &wv,
                            "Page.createIsolatedWorld",
                            json!({ "frameId": fid, "worldName": "wf_emb_frame_read" }),
                        )
                        .await
                    else {
                        continue;
                    };
                    let Some(ctx_id) = world.get("executionContextId").and_then(|v| v.as_i64())
                    else {
                        continue;
                    };
                    let expr = r#"(function(){
                      try {
                        var t = (document.body && document.body.innerText) ? document.body.innerText : '';
                        var text = String(t).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 8000);
                        var imgs = [];
                        var imgNodes = document.querySelectorAll('img[src^="data:image/"]');
                        for (var i = 0; i < imgNodes.length && imgs.length < 3; i++) {
                          var im = imgNodes[i];
                          var src = String(im.getAttribute('src') || '');
                          if (src.length > 64 && src.length <= 1500000) {
                            imgs.push({ kind: 'img', width: im.naturalWidth || im.width || 0, height: im.naturalHeight || im.height || 0, data_url: src });
                          }
                        }
                        if (imgs.length < 3) {
                          var canvases = document.querySelectorAll('canvas');
                          for (var c = 0; c < canvases.length && imgs.length < 3; c++) {
                            var cv = canvases[c];
                            if ((cv.width || 0) >= 80 && (cv.height || 0) >= 60) {
                              try {
                                var du = cv.toDataURL('image/png');
                                if (du && du.indexOf('data:image/') === 0 && du.length <= 1500000) {
                                  imgs.push({ kind: 'canvas', width: cv.width, height: cv.height, data_url: du });
                                }
                              } catch(_) {}
                            }
                          }
                        }
                        return { text: text, images: imgs };
                      } catch(_) {
                        return { text: '', images: [] };
                      }
                    })()"#;
                    if let Ok(eval_val) = self
                        .call_cdp_raw(
                            &wv,
                            "Runtime.evaluate",
                            json!({
                                "contextId": ctx_id,
                                "expression": expr,
                                "returnByValue": true
                            }),
                        )
                        .await
                    {
                        if let Some(val_obj) = eval_val
                            .get("result")
                            .and_then(|r| r.get("value"))
                            .and_then(|v| v.as_object())
                        {
                            let txt = val_obj
                                .get("text")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if !txt.is_empty() {
                                frame_texts.push(json!({
                                    "frame_index": f_idx,
                                    "frame_id": fid,
                                    "url": furl,
                                    "text": txt,
                                }));
                            }
                            if frame_images.len() < 6 {
                                if let Some(arr) =
                                    val_obj.get("images").and_then(|v| v.as_array())
                                {
                                    for item in arr {
                                        if frame_images.len() >= 6 {
                                            break;
                                        }
                                        let Some(du) =
                                            item.get("data_url").and_then(|v| v.as_str())
                                        else {
                                            continue;
                                        };
                                        if !du.starts_with("data:image/") || du.len() > 1_500_000 {
                                            continue;
                                        }
                                        frame_images.push(json!({
                                            "frame_index": f_idx,
                                            "frame_id": fid,
                                            "url": furl,
                                            "kind": item.get("kind").and_then(|v| v.as_str()).unwrap_or("img"),
                                            "width": item.get("width").and_then(|v| v.as_u64()).unwrap_or(0),
                                            "height": item.get("height").and_then(|v| v.as_u64()).unwrap_or(0),
                                            "data_url": du,
                                        }));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            obj.insert("frame_texts".to_string(), Value::Array(frame_texts));
            if !frame_images.is_empty() {
                obj.insert("frame_images".to_string(), Value::Array(frame_images));
            }
        }

        if req.som == Some(true) {
            let els_clone = obj
                .get("elements")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let (marks, legend) = Self::build_som_marks(&els_clone);
            self.hide_ai_cursor_visual(&wv).await;
            self.show_som_marks(&wv, &marks).await;
            tokio::time::sleep(Duration::from_millis(35)).await;
            let cap_res = self
                .capture_and_save_png(&tid, &wv, &BrowserScreenshotReq::default())
                .await;
            self.hide_som_marks(&wv).await;
            if let Ok(mut som_val) = cap_res {
                som_val["som"] = json!(true);
                som_val["mark_count"] = json!(legend.len());
                som_val["marks_legend"] = Value::Array(legend);
                obj.insert("som_screenshot".to_string(), som_val);
            }
        }

        Ok(Value::Object(obj))
    }

    async fn resolve_action_target(
        &self,
        tid: &str,
        wv: &tauri::Webview,
        target_ref: Option<&str>,
        selector: Option<&str>,
        fallback_x: Option<f64>,
        fallback_y: Option<f64>,
    ) -> Result<(f64, f64, Value), String> {
        if let Some(tref) = target_ref.map(str::trim).filter(|s| s.starts_with("@a")) {
            let bid_opt = self
                .lock_inner()
                .tabs
                .iter()
                .find(|t| t.tab_id == tid)
                .and_then(|t| t.ax_refs.get(tref).copied());
            if let Some(backend_node_id) = bid_opt {
                let mut scrolled_nearest = false;
                if let Ok(resolved) = self
                    .call_cdp_raw(
                        wv,
                        "DOM.resolveNode",
                        json!({ "backendNodeId": backend_node_id }),
                    )
                    .await
                {
                    if let Some(oid) = resolved
                        .get("object")
                        .and_then(|o| o.get("objectId"))
                        .and_then(|v| v.as_str())
                    {
                        let scroll_fn = "function() { if (!this || typeof this.scrollIntoView !== 'function') return; var r = this.getBoundingClientRect(); var vw = window.innerWidth || 800, vh = window.innerHeight || 600; if (r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh) return; try { this.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); } catch (_) { this.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } }";
                        if self
                            .call_cdp_raw(
                                wv,
                                "Runtime.callFunctionOn",
                                json!({ "objectId": oid, "functionDeclaration": scroll_fn }),
                            )
                            .await
                            .is_ok()
                        {
                            scrolled_nearest = true;
                        }
                        let _ = self
                            .call_cdp_raw(wv, "Runtime.releaseObject", json!({ "objectId": oid }))
                            .await;
                    }
                }
                if !scrolled_nearest {
                    let _ = self
                        .call_cdp_raw(
                            wv,
                            "DOM.scrollIntoViewIfNeeded",
                            json!({ "backendNodeId": backend_node_id }),
                        )
                        .await;
                }
                if let Ok(bm) = self
                    .call_cdp_raw(
                        wv,
                        "DOM.getBoxModel",
                        json!({ "backendNodeId": backend_node_id }),
                    )
                    .await
                {
                    let quad_opt = bm
                        .get("model")
                        .and_then(|m| m.get("border").or_else(|| m.get("content")))
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|n| n.as_f64()).collect::<Vec<_>>());
                    if let Some((left, top, width, height)) =
                        quad_opt.as_deref().and_then(quad_to_rect)
                    {
                        let cx = left + width / 2.0;
                        let cy = top + height / 2.0;
                        return Ok((
                            cx,
                            cy,
                            json!({
                                "found": true,
                                "source": "ax_tree",
                                "backend_node_id": backend_node_id,
                                "x": cx,
                                "y": cy,
                                "left": left,
                                "top": top,
                                "width": width,
                                "height": height,
                            }),
                        ));
                    }
                }
            }
            return Err(BrowserErrorCode::ElementNotFound
                .err("未在页面中找到 AXTree 目标元素（请先调用 snapshot 刷新 @aN 引用）"));
        }
        if target_ref.is_some() || selector.is_some() {
            let ref_json =
                serde_json::to_string(&target_ref).unwrap_or_else(|_| "null".to_string());
            let sel_json = serde_json::to_string(&selector).unwrap_or_else(|_| "null".to_string());
            let js = format!(
                "window.__wf_emb ? window.__wf_emb.resolveTarget({}, {}) : {{ found: false }}",
                ref_json, sel_json
            );
            let info = self.exec_script_raw(wv, &js).await?;
            if info.get("found").and_then(|v| v.as_bool()).unwrap_or(false) {
                let x = info.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let y = info.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                return Ok((x, y, info));
            }
            return Err(BrowserErrorCode::ElementNotFound
                .err("未在页面中找到目标元素（请先调用 snapshot 刷新 @eN 引用或检查选择器）"));
        }
        if let (Some(x), Some(y)) = (fallback_x, fallback_y) {
            return Ok((x, y, json!({ "found": true, "x": x, "y": y })));
        }
        Err(BrowserErrorCode::InvalidInput.err("请提供 target_ref、selector 或 (x, y) 坐标"))
    }

    /// Clears an AXTree (`@aN`) input / textarea / contenteditable node cleanly before `fill`.
    /// Falls back to native CDP `Ctrl+A` + `Backspace` when the element is a custom widget.
    async fn clear_ax_element(&self, wv: &tauri::Webview, backend_node_id: i64) {
        let mut cleared = false;
        if let Ok(resolved) = self
            .call_cdp_raw(
                wv,
                "DOM.resolveNode",
                json!({ "backendNodeId": backend_node_id }),
            )
            .await
        {
            if let Some(oid) = resolved
                .get("object")
                .and_then(|o| o.get("objectId"))
                .and_then(|v| v.as_str())
            {
                let clear_fn = r#"function() {
                    try { this.focus(); } catch (_) {}
                    if (typeof this.value === 'string') {
                        try {
                            var proto = this.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                            var d = Object.getOwnPropertyDescriptor(proto, 'value');
                            if (d && d.set) d.set.call(this, '');
                            else this.value = '';
                            this.dispatchEvent(new Event('input', { bubbles: true }));
                            return true;
                        } catch (_) {
                            this.value = '';
                            return true;
                        }
                    }
                    if (this.isContentEditable) {
                        this.textContent = '';
                        this.dispatchEvent(new Event('input', { bubbles: true }));
                        return true;
                    }
                    return false;
                }"#;
                if let Ok(res) = self
                    .call_cdp_raw(
                        wv,
                        "Runtime.callFunctionOn",
                        json!({
                            "objectId": oid,
                            "functionDeclaration": clear_fn,
                            "returnByValue": true
                        }),
                    )
                    .await
                {
                    cleared = res
                        .get("result")
                        .and_then(|r| r.get("value"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                }
                let _ = self
                    .call_cdp_raw(wv, "Runtime.releaseObject", json!({ "objectId": oid }))
                    .await;
            }
        }
        if !cleared {
            let _ = self.dispatch_key_combo_cdp(wv, "Control+a").await;
            let _ = self.dispatch_key_combo_cdp(wv, "Backspace").await;
        }
    }

    async fn dispatch_cdp_click(
        &self,
        wv: &tauri::Webview,
        x: f64,
        y: f64,
        double_click: bool,
    ) -> Result<(), String> {
        let _ = self
            .call_cdp_raw(
                wv,
                "Input.dispatchMouseEvent",
                json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none" }),
            )
            .await?;
        let clicks = if double_click { 2 } else { 1 };
        for count in 1..=clicks {
            let _ = self
                .call_cdp_raw(
                    wv,
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": count }),
                )
                .await?;
            let _ = self
                .call_cdp_raw(
                    wv,
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": count }),
                )
                .await?;
        }
        Ok(())
    }

    async fn dispatch_key_combo_cdp(&self, wv: &tauri::Webview, key: &str) -> Result<i32, String> {
        let (main_key, mod_bits, mod_keys) = parse_key_combo(key);
        let (vk, code, text_val) = map_key_to_cdp(&main_key);
        let suppress_text = (mod_bits & (1 | 2 | 4)) != 0;
        for (mk_name, mk_code, mk_vk) in &mod_keys {
            let _ = self
                .call_cdp_raw(
                    wv,
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "rawKeyDown",
                        "key": mk_name,
                        "code": mk_code,
                        "windowsVirtualKeyCode": mk_vk,
                        "nativeVirtualKeyCode": mk_vk,
                        "modifiers": mod_bits,
                    }),
                )
                .await;
        }
        let emit_text = if suppress_text { None } else { text_val };
        let mut down = json!({
            "type": if emit_text.is_some() { "keyDown" } else { "rawKeyDown" },
            "key": main_key,
            "code": code,
            "windowsVirtualKeyCode": vk,
            "nativeVirtualKeyCode": vk,
            "modifiers": mod_bits,
        });
        if let Some(t) = emit_text {
            down["text"] = json!(t);
            down["unmodifiedText"] = json!(t);
        }
        let _ = self
            .call_cdp_raw(wv, "Input.dispatchKeyEvent", down)
            .await?;
        let _ = self
            .call_cdp_raw(
                wv,
                "Input.dispatchKeyEvent",
                json!({
                    "type": "keyUp",
                    "key": main_key,
                    "code": code,
                    "windowsVirtualKeyCode": vk,
                    "nativeVirtualKeyCode": vk,
                    "modifiers": mod_bits,
                }),
            )
            .await?;
        for (mk_name, mk_code, mk_vk) in mod_keys.iter().rev() {
            let _ = self
                .call_cdp_raw(
                    wv,
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "keyUp",
                        "key": mk_name,
                        "code": mk_code,
                        "windowsVirtualKeyCode": mk_vk,
                        "nativeVirtualKeyCode": mk_vk,
                        "modifiers": 0,
                    }),
                )
                .await;
        }
        Ok(mod_bits)
    }

    async fn show_ai_cursor_visual(
        &self,
        wv: &tauri::Webview,
        x: Option<f64>,
        y: Option<f64>,
        label: &str,
        ripple: bool,
        rect: Option<(f64, f64, f64, f64)>,
    ) {
        let mut spec = json!({
            "label": label,
            "ripple": ripple,
        });
        if let Some(xv) = x {
            spec["x"] = json!(xv);
        }
        if let Some(yv) = y {
            spec["y"] = json!(yv);
        }
        if let Some((l, t, w, h)) = rect {
            spec["rect"] = json!({ "left": l, "top": t, "width": w, "height": h });
        }
        let js = format!(
            "window.__wf_emb && window.__wf_emb.showAiAction({}, {})",
            spec, self.lock_token_json
        );
        let _ = self.exec_script_raw(wv, &js).await;
    }

    async fn hide_ai_cursor_visual(&self, wv: &tauri::Webview) {
        let js = format!(
            "window.__wf_emb && window.__wf_emb.hideAiCursor({})",
            self.lock_token_json
        );
        let _ = self.exec_script_raw(wv, &js).await;
    }

    fn rect_from_target_info(info: &Value) -> Option<(f64, f64, f64, f64)> {
        let l = info.get("left")?.as_f64()?;
        let t = info.get("top")?.as_f64()?;
        let w = info.get("width")?.as_f64()?;
        let h = info.get("height")?.as_f64()?;
        if w > 1.0 && h > 1.0 {
            Some((l, t, w, h))
        } else {
            None
        }
    }

    async fn act_single(
        &self,
        tid: &str,
        wv: &tauri::Webview,
        step: &BrowserActStep,
        batch_dl_baseline: u64,
    ) -> Result<Value, String> {
        let action = step.action.trim().to_ascii_lowercase();
        match action.as_str() {
            "back" | "forward" | "reload" => {
                let st = self.history(Some(tid), &action).await?;
                Ok(json!({ "ok": true, "tab_id": tid, "action": action, "status": st }))
            }
            "wait" => {
                let ms = step.timeout_ms.unwrap_or(300).clamp(50, 5000);
                tokio::time::sleep(Duration::from_millis(ms)).await;
                Ok(json!({ "ok": true, "tab_id": tid, "action": "wait", "ms": ms }))
            }
            "click" | "double_click" => {
                let (x, y, info) = self
                    .resolve_action_target(
                        tid,
                        wv,
                        step.target_ref.as_deref(),
                        step.selector.as_deref(),
                        step.x,
                        step.y,
                    )
                    .await?;
                let rect = Self::rect_from_target_info(&info);
                let label = if action == "double_click" { "双击" } else { "点击" };
                self.show_ai_cursor_visual(wv, Some(x), Some(y), label, true, rect)
                    .await;
                tokio::time::sleep(Duration::from_millis(75)).await;
                self.dispatch_cdp_click(wv, x, y, action == "double_click")
                    .await?;
                Ok(json!({ "ok": true, "tab_id": tid, "action": action, "x": x, "y": y }))
            }
            "hover" => {
                let (x, y, info) = self
                    .resolve_action_target(
                        tid,
                        wv,
                        step.target_ref.as_deref(),
                        step.selector.as_deref(),
                        step.x,
                        step.y,
                    )
                    .await?;
                let rect = Self::rect_from_target_info(&info);
                self.show_ai_cursor_visual(wv, Some(x), Some(y), "悬停", false, rect)
                    .await;
                let _ = self
                    .call_cdp_raw(
                        wv,
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none" }),
                    )
                    .await?;
                Ok(json!({ "ok": true, "tab_id": tid, "action": "hover", "x": x, "y": y }))
            }
            "fill" | "type" => {
                let text = step.text.as_deref().unwrap_or("");
                let mut resolved_ax_bid: Option<i64> = None;
                if step.target_ref.is_some()
                    || step.selector.is_some()
                    || (step.x.is_some() && step.y.is_some())
                {
                    let (x, y, info) = self
                        .resolve_action_target(
                            tid,
                            wv,
                            step.target_ref.as_deref(),
                            step.selector.as_deref(),
                            step.x,
                            step.y,
                        )
                        .await?;
                    resolved_ax_bid = info.get("backend_node_id").and_then(|v| v.as_i64());
                    let rect = Self::rect_from_target_info(&info);
                    self.show_ai_cursor_visual(wv, Some(x), Some(y), "输入", true, rect)
                        .await;
                    tokio::time::sleep(Duration::from_millis(45)).await;
                    self.dispatch_cdp_click(wv, x, y, false).await?;
                } else {
                    self.show_ai_cursor_visual(wv, None, None, "输入", false, None)
                        .await;
                }
                if action == "fill" {
                    if let Some(bid) = resolved_ax_bid {
                        self.clear_ax_element(wv, bid).await;
                    } else if step.target_ref.is_some() || step.selector.is_some() {
                        let ref_json = serde_json::to_string(&step.target_ref)
                            .unwrap_or_else(|_| "null".to_string());
                        let sel_json = serde_json::to_string(&step.selector)
                            .unwrap_or_else(|_| "null".to_string());
                        let js = format!(
                            "window.__wf_emb && window.__wf_emb.clearElement({}, {})",
                            ref_json, sel_json
                        );
                        let _ = self.exec_script_raw(wv, &js).await;
                    }
                }
                if !text.is_empty() {
                    let _ = self
                        .call_cdp_raw(wv, "Input.insertText", json!({ "text": text }))
                        .await?;
                }
                Ok(json!({ "ok": true, "tab_id": tid, "action": action, "length": text.chars().count() }))
            }
            "press" => {
                let key = step.key.as_deref().unwrap_or("Enter").trim();
                if key.is_empty() {
                    return Err(BrowserErrorCode::InvalidInput.err("key 参数不能为空"));
                }
                if step.target_ref.is_some() || step.selector.is_some() {
                    if let Ok((x, y, info)) = self
                        .resolve_action_target(
                            tid,
                            wv,
                            step.target_ref.as_deref(),
                            step.selector.as_deref(),
                            step.x,
                            step.y,
                        )
                        .await
                    {
                        let rect = Self::rect_from_target_info(&info);
                        self.show_ai_cursor_visual(
                            wv,
                            Some(x),
                            Some(y),
                            &format!("按键 {}", key),
                            true,
                            rect,
                        )
                        .await;
                        let _ = self.dispatch_cdp_click(wv, x, y, false).await;
                    }
                } else {
                    self.show_ai_cursor_visual(
                        wv,
                        None,
                        None,
                        &format!("按键 {}", key),
                        false,
                        None,
                    )
                    .await;
                }
                let mod_bits = self.dispatch_key_combo_cdp(wv, key).await?;
                Ok(json!({ "ok": true, "tab_id": tid, "action": "press", "key": key, "modifiers": mod_bits }))
            }
            "upload_file" | "set_input_files" => {
                let raw_paths = step.text.as_deref().unwrap_or("");
                let files = orlo_core::embedded_browser::validate_browser_upload_paths(raw_paths)
                    .map_err(|e| BrowserErrorCode::InvalidInput.err(e))?;
                let sel_json =
                    serde_json::to_string(&step.selector).unwrap_or_else(|_| "null".to_string());
                let first_ext = std::path::Path::new(&files[0])
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| format!(".{}", s.to_ascii_lowercase()))
                    .unwrap_or_default();
                let ext_json =
                    serde_json::to_string(&first_ext).unwrap_or_else(|_| "\"\"".to_string());
                let find_expr = format!(
                    r#"(function(sel, wantExt){{
                        function findInputs(root, depth, out){{
                            if (!root || depth > 5) return;
                            try {{
                                var list = root.querySelectorAll('input[type="file"]');
                                for (var i = 0; i < list.length; i++) out.push(list[i]);
                                var all = root.querySelectorAll('*');
                                var lim = Math.min(all.length, 6000);
                                for (var j = 0; j < lim; j++) {{
                                    if (all[j].shadowRoot) findInputs(all[j].shadowRoot, depth + 1, out);
                                }}
                            }} catch(_) {{}}
                        }}
                        if (sel) {{
                            try {{
                                var direct = document.querySelector(sel);
                                if (direct) {{
                                    if (direct.tagName === 'INPUT' && (direct.type || '').toLowerCase() === 'file') return direct;
                                    var nested = [];
                                    findInputs(direct.shadowRoot || direct, 0, nested);
                                    if (nested.length > 0) return nested[0];
                                }}
                            }} catch(_) {{}}
                        }}
                        var inputs = [];
                        findInputs(document, 0, inputs);
                        if (inputs.length === 0) return null;
                        if (wantExt) {{
                            for (var k = inputs.length - 1; k >= 0; k--) {{
                                var acc = String(inputs[k].getAttribute('accept') || '').toLowerCase();
                                if (!acc || acc.indexOf(wantExt) >= 0 || (wantExt.match(/\.(png|jpg|jpeg|webp|gif)$/) && acc.indexOf('image/') >= 0)) {{
                                    return inputs[k];
                                }}
                            }}
                        }}
                        return inputs[inputs.length - 1];
                    }})({}, {})"#,
                    sel_json, ext_json
                );
                let eval_res = self
                    .call_cdp_raw(
                        wv,
                        "Runtime.evaluate",
                        json!({ "expression": find_expr, "returnByValue": false }),
                    )
                    .await?;
                let Some(object_id) = eval_res
                    .get("result")
                    .and_then(|r| r.get("objectId"))
                    .and_then(|v| v.as_str())
                    .map(String::from)
                else {
                    return Err(BrowserErrorCode::ElementNotFound.err(
                        "当前页面未找到 <input type=\"file\"> 文件上传控件（请先点击页面的上传/添加素材按钮后再试）",
                    ));
                };
                self.show_ai_cursor_visual(wv, None, None, "上传文件", false, None)
                    .await;
                let set_res = self
                    .call_cdp_raw(
                        wv,
                        "DOM.setFileInputFiles",
                        json!({ "objectId": object_id, "files": files }),
                    )
                    .await;
                let _ = self
                    .call_cdp_raw(
                        wv,
                        "Runtime.callFunctionOn",
                        json!({
                            "objectId": object_id,
                            "functionDeclaration": "function(){ try { this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); } catch(_){} }"
                        }),
                    )
                    .await;
                let _ = self
                    .call_cdp_raw(wv, "Runtime.releaseObject", json!({ "objectId": object_id }))
                    .await;
                set_res?;
                Ok(json!({ "ok": true, "tab_id": tid, "action": "upload_file", "count": files.len() }))
            }
            "select" => {
                if let Ok((x, y, info)) = self
                    .resolve_action_target(
                        tid,
                        wv,
                        step.target_ref.as_deref(),
                        step.selector.as_deref(),
                        step.x,
                        step.y,
                    )
                    .await
                {
                    let rect = Self::rect_from_target_info(&info);
                    self.show_ai_cursor_visual(wv, Some(x), Some(y), "选择", true, rect)
                        .await;
                }
                let ref_json =
                    serde_json::to_string(&step.target_ref).unwrap_or_else(|_| "null".to_string());
                let sel_json =
                    serde_json::to_string(&step.selector).unwrap_or_else(|_| "null".to_string());
                let val_json = serde_json::to_string(&step.text.as_deref().unwrap_or(""))
                    .unwrap_or_else(|_| "\"\"".to_string());
                let js = format!(
                    "window.__wf_emb ? window.__wf_emb.selectOption({}, {}, {}) : {{ ok: false, error: 'helper missing' }}",
                    ref_json, sel_json, val_json
                );
                let out = self.exec_script_raw(wv, &js).await?;
                Ok(json!({
                    "ok": out.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
                    "tab_id": tid,
                    "action": "select",
                    "detail": out
                }))
            }
            "scroll" => {
                let dy = step.delta_y.unwrap_or(420.0);
                let x = step.x.unwrap_or(200.0);
                let y = step.y.unwrap_or(200.0);
                let label = if dy >= 0.0 { "滚动 ↓" } else { "滚动 ↑" };
                self.show_ai_cursor_visual(wv, step.x, step.y, label, false, None)
                    .await;
                let cdp = self
                    .call_cdp_raw(
                        wv,
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": 0, "deltaY": dy }),
                    )
                    .await;
                if cdp.is_err() {
                    let js = format!(
                        "window.__wf_emb ? window.__wf_emb.scrollBy(0, {}) : null",
                        dy
                    );
                    let _ = self.exec_script_raw(wv, &js).await;
                }
                Ok(json!({ "ok": true, "tab_id": tid, "action": "scroll", "delta_y": dy }))
            }
            "wait_for" => {
                let timeout_ms = step.timeout_ms.unwrap_or(5000).clamp(200, 15_000);
                let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
                let ref_json =
                    serde_json::to_string(&step.target_ref).unwrap_or_else(|_| "null".to_string());
                let sel_json =
                    serde_json::to_string(&step.selector).unwrap_or_else(|_| "null".to_string());
                let js = format!(
                    "window.__wf_emb ? window.__wf_emb.queryFound({}, {}) : false",
                    ref_json, sel_json
                );
                while std::time::Instant::now() < deadline {
                    if let Ok(Value::Bool(true)) = self.exec_script_raw(wv, &js).await {
                        return Ok(json!({ "ok": true, "tab_id": tid, "action": "wait_for", "found": true }));
                    }
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                Err(BrowserErrorCode::Timeout.err(format!("等待目标元素超时（{}ms）", timeout_ms)))
            }
            "wait_for_network_idle" | "wait_idle" | "network_idle" => {
                let timeout_ms = step.timeout_ms.unwrap_or(8000).clamp(300, 30_000);
                let idle_ms = step.idle_ms.unwrap_or(500).clamp(100, 5000);
                let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
                let mut last_inflight = 0u64;
                let mut last_ready = String::new();
                while std::time::Instant::now() < deadline {
                    let tab_loading = self
                        .lock_inner()
                        .tabs
                        .iter()
                        .find(|t| t.tab_id == tid)
                        .map(|t| t.loading)
                        .unwrap_or(false);
                    if let Ok(net) = self
                        .exec_script_raw(
                            wv,
                            "window.__wf_emb ? window.__wf_emb.getNetworkState() : { inflight: 0, idle_ms: 9999, ready_state: document.readyState || 'complete' }",
                        )
                        .await
                    {
                        last_inflight = net.get("inflight").and_then(|v| v.as_u64()).unwrap_or(0);
                        let observed_idle =
                            net.get("idle_ms").and_then(|v| v.as_u64()).unwrap_or(0);
                        last_ready = net
                            .get("ready_state")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !tab_loading
                            && last_ready == "complete"
                            && last_inflight == 0
                            && observed_idle >= idle_ms
                        {
                            return Ok(json!({
                                "ok": true,
                                "tab_id": tid,
                                "action": "wait_for_network_idle",
                                "idle_ms": observed_idle,
                                "inflight": 0,
                                "ready_state": last_ready,
                            }));
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(80)).await;
                }
                Err(BrowserErrorCode::Timeout.err(format!(
                    "等待网络空闲超时（{}ms，inflight={}，ready_state={}）",
                    timeout_ms, last_inflight, last_ready
                )))
            }
            "wait_for_download" => {
                let timeout_ms = step.timeout_ms.unwrap_or(15_000).clamp(500, 60_000);
                let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
                // If an active download is already in progress, track it; otherwise wait for a new seq > baseline.
                let target_min_seq = {
                    let g = self.lock_inner();
                    if let Some(in_prog) = g
                        .downloads
                        .iter()
                        .rev()
                        .find(|d| d.state == "started")
                    {
                        in_prog.seq
                    } else {
                        batch_dl_baseline.saturating_add(1)
                    }
                };
                while std::time::Instant::now() < deadline {
                    let matched = {
                        let g = self.lock_inner();
                        g.downloads
                            .iter()
                            .rev()
                            .find(|d| d.seq >= target_min_seq && d.state != "started")
                            .cloned()
                    };
                    if let Some(dl) = matched {
                        if dl.state == "finished" {
                            return Ok(json!({
                                "ok": true,
                                "tab_id": tid,
                                "action": "wait_for_download",
                                "download": dl,
                            }));
                        }
                        return Err(BrowserErrorCode::Internal.err(format!(
                            "文件下载失败: {} ({})",
                            dl.file_name, dl.url
                        )));
                    }
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                Err(BrowserErrorCode::Timeout
                    .err(format!("等待文件下载完成超时（{}ms）", timeout_ms)))
            }
            "set_dialog_policy" => {
                let mode_raw = step
                    .text
                    .as_deref()
                    .unwrap_or("auto")
                    .trim()
                    .to_ascii_lowercase();
                if !matches!(mode_raw.as_str(), "auto" | "accept" | "dismiss") {
                    return Err(BrowserErrorCode::InvalidInput.err(
                        "set_dialog_policy 的 text 仅支持 'auto'、'accept' 或 'dismiss'",
                    ));
                }
                let prompt_text = step.key.clone().filter(|s| !s.is_empty());
                {
                    let mut g = self.lock_inner();
                    g.dialog_policy = DialogPolicyConfig {
                        mode: mode_raw.clone(),
                        prompt_text: prompt_text.clone(),
                    };
                }
                self.emit_event("dialog_policy_changed", Some(tid));
                Ok(json!({
                    "ok": true,
                    "tab_id": tid,
                    "action": "set_dialog_policy",
                    "dialog_policy": mode_raw,
                    "prompt_text": prompt_text,
                }))
            }
            other => Err(BrowserErrorCode::InvalidInput
                .err(format!("不支持的浏览器动作: {}", other))),
        }
    }

    async fn build_act_failure_response(
        &self,
        tid: &str,
        wv: &tauri::Webview,
        code: BrowserErrorCode,
        msg: &str,
        failed_step: usize,
        failed_action: &str,
        completed_results: Vec<Value>,
    ) -> Value {
        let mut diag = json!({});
        if let Ok(snap) = self
            .exec_script_raw(wv, "window.__wf_emb ? window.__wf_emb.snapshot(1200) : null")
            .await
        {
            if let Some(obj) = snap.as_object() {
                diag["url"] = obj.get("url").cloned().unwrap_or(Value::Null);
                diag["title"] = obj.get("title").cloned().unwrap_or(Value::Null);
                diag["console_error_count"] = obj
                    .get("console_error_count")
                    .cloned()
                    .unwrap_or(json!(0));
                if let Some(els) = obj.get("elements").and_then(|v| v.as_array()) {
                    let top: Vec<Value> = els
                        .iter()
                        .take(15)
                        .map(|el| {
                            json!({
                                "ref": el.get("ref").cloned().unwrap_or(Value::Null),
                                "role": el.get("role").cloned().unwrap_or(Value::Null),
                                "text": el.get("text").cloned().unwrap_or(Value::Null),
                                "selector": el.get("selector").cloned().unwrap_or(Value::Null),
                            })
                        })
                        .collect();
                    diag["visible_elements"] = Value::Array(top);
                }
                if let Some(txt) = obj.get("text").and_then(|v| v.as_str()) {
                    let excerpt: String = txt.chars().take(600).collect();
                    diag["text_excerpt"] = json!(excerpt);
                }
            }
        }
        if let Ok(shot) = self
            .capture_and_save_png(tid, wv, &BrowserScreenshotReq::default())
            .await
        {
            diag["failure_screenshot"] = json!({
                "filename": shot.get("filename").cloned().unwrap_or(Value::Null),
                "preview_url": shot.get("preview_url").cloned().unwrap_or(Value::Null),
            });
        }
        json!({
            "ok": false,
            "code": code.as_str(),
            "error": msg,
            "tab_id": tid,
            "failed_step": failed_step,
            "failed_action": failed_action,
            "executed": completed_results.len(),
            "results": completed_results,
            "diagnostics": diag,
        })
    }

    pub async fn act(&self, req: BrowserActReq) -> Result<Value, String> {
        let batch_steps = req.actions.filter(|s| !s.is_empty());
        if let Some(ref steps) = batch_steps {
            if steps.len() > 25 {
                return Err(BrowserErrorCode::InvalidInput.err("批量动作步数不能超过 25"));
            }
        } else {
            let action = req.action.trim().to_ascii_lowercase();
            if action.is_empty() {
                return Err(
                    BrowserErrorCode::InvalidInput.err("请提供 action 或非空 actions 数组")
                );
            }
            if matches!(action.as_str(), "back" | "forward" | "reload") {
                let st = self.history(req.tab_id.as_deref(), &action).await?;
                let mut out = json!({ "ok": true, "action": action, "status": st });
                if req.snapshot_after == Some(true) {
                    if let Ok(snap) = self
                        .snapshot(BrowserSnapshotReq {
                            tab_id: req.tab_id.clone(),
                            ..Default::default()
                        })
                        .await
                    {
                        out["snapshot"] = snap;
                    }
                }
                return Ok(out);
            }
        }

        let (tid, wv) = self.webview_for(req.tab_id.as_deref())?;
        let batch_dl_baseline = self.lock_inner().latest_download_seq();

        let is_locked = self.lock_inner().locked;
        let shield_guard = if is_locked {
            Some(self.acquire_shield_passthrough(&wv).await)
        } else {
            None
        };

        let delay_ms = req.delay_ms.unwrap_or(45).min(2000);
        let exec_outcome: Result<Value, (BrowserErrorCode, String, usize, String, Vec<Value>)> =
            async {
                if let Some(steps) = batch_steps {
                    let mut results = Vec::with_capacity(steps.len());
                    for (idx, step) in steps.iter().enumerate() {
                        if idx > 0 && delay_ms > 0 {
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        }
                        match self.act_single(&tid, &wv, step, batch_dl_baseline).await {
                            Ok(r) => results.push(r),
                            Err(e) => {
                                let (code, msg) = classify_browser_error(&e);
                                return Err((
                                    code,
                                    format!(
                                        "批量动作第 {} 步（{}）失败: {}",
                                        idx + 1,
                                        step.action,
                                        msg
                                    ),
                                    idx + 1,
                                    step.action.clone(),
                                    results,
                                ));
                            }
                        }
                    }
                    Ok(json!({
                        "ok": true,
                        "tab_id": tid,
                        "batch": true,
                        "executed": results.len(),
                        "results": results,
                    }))
                } else {
                    let action_name = req.action.clone();
                    let step = BrowserActStep {
                        action: req.action,
                        target_ref: req.target_ref,
                        selector: req.selector,
                        text: req.text,
                        key: req.key,
                        x: req.x,
                        y: req.y,
                        delta_y: req.delta_y,
                        timeout_ms: req.timeout_ms,
                        idle_ms: req.idle_ms,
                    };
                    self.act_single(&tid, &wv, &step, batch_dl_baseline)
                        .await
                        .map_err(|e| {
                            let (code, msg) = classify_browser_error(&e);
                            (code, msg.to_string(), 1, action_name, Vec::new())
                        })
                }
            }
            .await;

        if let Some(guard) = shield_guard {
            guard.release().await;
        }
        let mut out = match exec_outcome {
            Ok(v) => v,
            Err((code, msg, failed_step, failed_action, completed)) => {
                return Ok(self
                    .build_act_failure_response(
                        &tid,
                        &wv,
                        code,
                        &msg,
                        failed_step,
                        &failed_action,
                        completed,
                    )
                    .await);
            }
        };
        if req.snapshot_after == Some(true) {
            if let Ok(snap) = self
                .snapshot(BrowserSnapshotReq {
                    tab_id: Some(tid.clone()),
                    ..Default::default()
                })
                .await
            {
                out["snapshot"] = snap;
            }
        }
        Ok(out)
    }

    async fn cdp_eval_attempt(
        &self,
        wv: &tauri::Webview,
        expression: &str,
        return_by_value: bool,
    ) -> Result<Result<Value, (bool, String)>, String> {
        let resp = self
            .call_cdp_raw(
                wv,
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "awaitPromise": true,
                    "returnByValue": return_by_value,
                    "userGesture": true,
                }),
            )
            .await?;
        Ok(parse_cdp_eval_response(&resp))
    }

    /// Evaluates arbitrary JS expressions, async expressions, or statement blocks directly via
    /// CDP `Runtime.evaluate(awaitPromise: true)` — bypassing strict page CSP (`unsafe-eval`)
    /// while preserving DevTools-style expression return values.
    pub async fn eval(&self, tab_id: Option<&str>, script: &str) -> Result<Value, String> {
        let trimmed = script.trim();
        if trimmed.is_empty() {
            return Err(BrowserErrorCode::InvalidInput.err("script 不能为空"));
        }
        let (tid, wv) = self.webview_for(tab_id)?;

        let expr_candidate = format!("(async () => (\n{}\n))()", trimmed);
        let body_candidate = format!("(async () => {{\n{}\n}})()", trimmed);

        let mut outcome = self.cdp_eval_attempt(&wv, &expr_candidate, true).await?;
        if matches!(outcome, Err((true, _))) {
            // Not a single expression: try bare evaluation first (returns last expression value
            // for statements like `const a = 1; a + 2`), then fall back to async function body
            // for scripts using top-level `return` or `await`.
            let bare = self.cdp_eval_attempt(&wv, trimmed, true).await?;
            outcome = match bare {
                Err((true, _)) => self.cdp_eval_attempt(&wv, &body_candidate, true).await?,
                other => other,
            };
        }

        // If `returnByValue: true` fails on cyclic/non-JSON host objects (e.g. DOM Element / Window),
        // retry with `returnByValue: false` and return its readable CDP description.
        let value = match outcome {
            Ok(v) => v,
            Err((false, ref msg))
                if msg.contains("Object reference chain")
                    || msg.contains("circular")
                    || msg.contains("could not be cloned") =>
            {
                let fallback = self
                    .cdp_eval_attempt(&wv, &expr_candidate, false)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .or_else(|| None);
                if let Some(v) = fallback {
                    v
                } else {
                    let fb2 = self.cdp_eval_attempt(&wv, &body_candidate, false).await?;
                    match fb2 {
                        Ok(v) => v,
                        Err((_, e)) => return Err(BrowserErrorCode::ScriptError.err(e)),
                    }
                }
            }
            Err((_, msg)) => return Err(BrowserErrorCode::ScriptError.err(msg)),
        };

        Ok(json!({
            "ok": true,
            "tab_id": tid,
            "result": value,
        }))
    }

    pub async fn console(&self, tab_id: Option<&str>, clear: bool) -> Result<Value, String> {
        let (tid, wv) = self.webview_for(tab_id)?;
        let js = format!(
            "window.__wf_emb ? window.__wf_emb.getConsole({}) : {{ entries: [], error_count: 0 }}",
            if clear { "true" } else { "false" }
        );
        let val = self.exec_script_raw(&wv, &js).await?;
        let error_count = val.get("error_count").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        {
            let mut g = self.lock_inner();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                tab.console_error_count = if clear { 0 } else { error_count };
            }
        }
        Ok(json!({
            "tab_id": tid,
            "entries": val.get("entries").cloned().unwrap_or_else(|| json!([])),
            "error_count": if clear { 0 } else { error_count },
        }))
    }

    pub async fn network(&self, tab_id: Option<&str>, clear: bool) -> Result<Value, String> {
        let (tid, wv) = self.webview_for(tab_id)?;
        let js = format!(
            "window.__wf_emb ? window.__wf_emb.getNetworkLogs({}) : {{ entries: [], count: 0 }}",
            if clear { "true" } else { "false" }
        );
        let val = self.exec_script_raw(&wv, &js).await?;
        let count = val.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        Ok(json!({
            "tab_id": tid,
            "cleared": clear,
            "entries": val.get("entries").cloned().unwrap_or_else(|| json!([])),
            "count": if clear { 0 } else { count },
        }))
    }

    pub(super) async fn apply_viewport_to_webview(
        &self,
        wv: &tauri::Webview,
        vp: &BrowserViewportConfig,
        slot_css_w: f64,
        overflow_w: Option<f64>,
    ) -> Result<f64, String> {
        let target_zoom = if vp.mode == "fixed" {
            if let (Some(w), Some(h)) = (vp.width, vp.height) {
                let _ = self
                    .call_cdp_raw(
                        wv,
                        "Emulation.setDeviceMetricsOverride",
                        json!({
                            "width": w,
                            "height": h,
                            "deviceScaleFactor": vp.device_scale_factor,
                            "mobile": vp.mobile,
                            "screenWidth": w,
                            "screenHeight": h
                        }),
                    )
                    .await?;
                if vp.auto_fit {
                    compute_fixed_fit_zoom(slot_css_w, w)
                } else {
                    1.0
                }
            } else {
                1.0
            }
        } else {
            let _ = self
                .call_cdp_raw(wv, "Emulation.clearDeviceMetricsOverride", json!({}))
                .await;
            if vp.auto_fit {
                overflow_w
                    .map(|sw| compute_auto_fit_zoom(slot_css_w, sw))
                    .unwrap_or(1.0)
            } else {
                1.0
            }
        };
        #[cfg(target_os = "windows")]
        let _ = com::set_zoom_factor(wv, target_zoom).await;
        Ok(target_zoom)
    }

    pub(super) async fn probe_and_auto_fit_tab(
        self: &Arc<Self>,
        tab_id: &str,
        reset_zoom_first: bool,
    ) {
        let (should_run, slot_w) = {
            let g = self.lock_inner();
            let vp = g.tab_viewport(Some(tab_id));
            let run = vp.mode == "auto" && vp.auto_fit;
            (run, vp.slot_width.or(g.default_viewport.slot_width).unwrap_or(0) as f64)
        };
        if !should_run {
            return;
        }
        let Ok((_, wv)) = self.webview_for(Some(tab_id)) else {
            return;
        };
        let slot_css_w = if slot_w > 0.0 {
            slot_w
        } else {
            self.current_slot_css_size().0
        };
        if slot_css_w <= 0.0 {
            return;
        }
        if reset_zoom_first {
            #[cfg(target_os = "windows")]
            let _ = com::set_zoom_factor(&wv, 1.0).await;
            {
                let mut g = self.lock_inner();
                if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tab_id) {
                    tab.last_applied_zoom = Some(1.0);
                }
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        let probe_js = "(function(){ var de = document.documentElement; var b = document.body; return { cw: Math.max(de ? de.clientWidth : 0, window.innerWidth || 0), sw: Math.max(de ? de.scrollWidth : 0, b ? b.scrollWidth : 0) }; })()";
        let Ok(val) = self.exec_script_raw(&wv, probe_js).await else {
            return;
        };
        let cw = val.get("cw").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let sw = val.get("sw").and_then(|v| v.as_f64()).unwrap_or(0.0);

        let (still_auto, prev_zoom) = {
            let g = self.lock_inner();
            let tab_opt = g.tabs.iter().find(|t| t.tab_id == tab_id);
            let pz = tab_opt.and_then(|t| t.last_applied_zoom).unwrap_or(1.0);
            let vp = tab_opt
                .map(|t| &t.viewport)
                .unwrap_or(&g.default_viewport);
            (vp.mode == "auto" && vp.auto_fit, pz)
        };
        if !still_auto {
            return;
        }

        let (overflow_w, next_zoom) = if sw > cw + 6.0 && cw > 0.0 {
            (Some(sw), compute_auto_fit_zoom(slot_css_w, sw))
        } else {
            (None, 1.0)
        };
        {
            let mut g = self.lock_inner();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tab_id) {
                tab.measured_overflow_width = overflow_w;
                tab.last_applied_zoom = Some(next_zoom);
                tab.viewport.effective_zoom = next_zoom;
            }
        }
        if (prev_zoom - next_zoom).abs() > 0.005 || reset_zoom_first {
            #[cfg(target_os = "windows")]
            let _ = com::set_zoom_factor(&wv, next_zoom).await;
            self.emit_event("viewport_changed", Some(tab_id));
        }
    }

    pub async fn set_viewport(
        self: &Arc<Self>,
        req: BrowserSetViewportReq,
    ) -> Result<EmbeddedWebviewState, String> {
        let is_reset = req.reset.unwrap_or(false);
        let mode_req = if is_reset {
            Some("auto".to_string())
        } else {
            req.mode.as_deref().map(|s| s.trim().to_ascii_lowercase())
        };
        if let Some(ref m) = mode_req {
            if m != "auto" && m != "fixed" {
                return Err(BrowserErrorCode::InvalidInput.err("mode 仅支持 'auto' 或 'fixed'"));
            }
        }
        if let Some(dpr) = req.device_scale_factor {
            validate_device_scale_factor(dpr)?;
        }

        let (next_vp, target_tid) = {
            let mut g = self.lock_inner();
            let tid = req
                .tab_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| g.active_tab_id.clone());

            let mut vp = g.tab_viewport(tid.as_deref());
            if is_reset {
                vp.mode = "auto".to_string();
                vp.width = None;
                vp.height = None;
                vp.mobile = false;
                vp.device_scale_factor = 1.0;
                vp.auto_fit = req.auto_fit.unwrap_or(true);
            } else {
                if let Some(af) = req.auto_fit {
                    vp.auto_fit = af;
                }
                if let Some(dpr) = req.device_scale_factor {
                    vp.device_scale_factor = dpr;
                }
                if let Some(mob) = req.mobile {
                    vp.mobile = mob;
                }
                let next_mode = mode_req.unwrap_or_else(|| {
                    if req.width.is_some() && req.height.is_some() {
                        "fixed".to_string()
                    } else {
                        vp.mode.clone()
                    }
                });
                if next_mode == "fixed" {
                    let w = req.width.or(vp.width).ok_or_else(|| {
                        BrowserErrorCode::InvalidInput.err("fixed 模式需要提供 width")
                    })?;
                    let h = req.height.or(vp.height).ok_or_else(|| {
                        BrowserErrorCode::InvalidInput.err("fixed 模式需要提供 height")
                    })?;
                    validate_viewport_dims(w, h)?;
                    vp.mode = "fixed".to_string();
                    vp.width = Some(w);
                    vp.height = Some(h);
                } else {
                    vp.mode = "auto".to_string();
                    vp.width = None;
                    vp.height = None;
                    vp.mobile = false;
                }
            }

            if let Some(ref id) = tid {
                if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == *id) {
                    tab.viewport = vp.clone();
                } else {
                    return Err(BrowserErrorCode::TabNotFound.err(format!("未找到标签页: {}", id)));
                }
            } else {
                g.default_viewport = vp.clone();
            }
            (vp, tid)
        };

        if let Some(tid) = target_tid {
            if let Ok((_, wv)) = self.webview_for(Some(&tid)) {
                let (slot_w, _) = self.current_slot_css_size();
                let z = self
                    .apply_viewport_to_webview(&wv, &next_vp, slot_w, None)
                    .await?;
                {
                    let mut g = self.lock_inner();
                    if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                        tab.last_applied_zoom = Some(z);
                        tab.viewport.effective_zoom = z;
                        if next_vp.mode == "auto" && !next_vp.auto_fit {
                            tab.measured_overflow_width = None;
                        }
                    }
                }
                if next_vp.mode == "auto" && next_vp.auto_fit {
                    self.probe_and_auto_fit_tab(&tid, true).await;
                }
            }
            self.emit_event("viewport_changed", Some(&tid));
        } else {
            self.emit_event("viewport_changed", None);
        }
        Ok(self.status_snapshot())
    }

    pub async fn screenshot(&self, req: BrowserScreenshotReq) -> Result<Value, String> {
        if let Some(dpr) = req.device_scale_factor {
            validate_device_scale_factor(dpr)?;
        }
        if req.width.is_some() != req.height.is_some() {
            return Err(BrowserErrorCode::InvalidInput
                .err("离屏截图需要同时提供 width 与 height"));
        }
        if let (Some(w), Some(h)) = (req.width, req.height) {
            validate_viewport_dims(w, h)?;
        }
        let (tid, wv) = self.webview_for(req.tab_id.as_deref())?;

        let want_som = req.som == Some(true);
        let som_legend = if want_som {
            let els = self
                .snapshot(BrowserSnapshotReq {
                    tab_id: Some(tid.clone()),
                    max_chars: Some(2000),
                    include_ax_tree: Some(true),
                    som: Some(false),
                    ..Default::default()
                })
                .await
                .ok()
                .and_then(|v| v.get("elements").and_then(|a| a.as_array()).cloned())
                .unwrap_or_default();
            let (marks, legend) = Self::build_som_marks(&els);
            self.hide_ai_cursor_visual(&wv).await;
            self.show_som_marks(&wv, &marks).await;
            tokio::time::sleep(Duration::from_millis(35)).await;
            Some(legend)
        } else {
            None
        };

        let cap_res = self.capture_and_save_png(&tid, &wv, &req).await;
        if want_som {
            self.hide_som_marks(&wv).await;
        }
        let mut out = cap_res?;
        if let Some(legend) = som_legend {
            out["som"] = json!(true);
            out["mark_count"] = json!(legend.len());
            out["marks_legend"] = Value::Array(legend);
        }
        Ok(out)
    }

    pub(super) async fn capture_and_save_png(
        &self,
        tid: &str,
        wv: &tauri::Webview,
        req: &BrowserScreenshotReq,
    ) -> Result<Value, String> {
        let oneshot_dims = match (req.width, req.height) {
            (Some(w), Some(h)) => Some(validate_viewport_dims(w, h)?),
            (None, None) => None,
            _ => {
                return Err(BrowserErrorCode::InvalidInput
                    .err("离屏截图需要同时提供 width 与 height"));
            }
        };
        let full_page = req.full_page.unwrap_or(false);

        self.apply_visibility_and_bounds();
        self.hide_ai_cursor_visual(wv).await;

        let (prev_vp, is_visible, prev_zoom) = {
            let g = self.lock_inner();
            let tab = g.tabs.iter().find(|t| t.tab_id == tid);
            let vp = tab
                .map(|t| t.viewport.clone())
                .unwrap_or_else(|| g.default_viewport.clone());
            let pz = tab
                .and_then(|t| t.last_applied_zoom)
                .unwrap_or(vp.effective_zoom);
            (vp, g.visible, pz)
        };
        let use_offscreen_cdp =
            oneshot_dims.is_some() || prev_vp.mode == "fixed" || full_page || !is_visible;

        let mode_label = if oneshot_dims.is_some() {
            "fixed"
        } else {
            prev_vp.mode.as_str()
        };

        let bytes = if use_offscreen_cdp {
            let mut override_applied = false;
            if let Some((w, h)) = oneshot_dims {
                let dpr = req
                    .device_scale_factor
                    .unwrap_or(prev_vp.device_scale_factor);
                let mob = req.mobile.unwrap_or(false);
                let _ = self
                    .call_cdp_raw(
                        wv,
                        "Emulation.setDeviceMetricsOverride",
                        json!({
                            "width": w,
                            "height": h,
                            "deviceScaleFactor": dpr,
                            "mobile": mob,
                            "screenWidth": w,
                            "screenHeight": h
                        }),
                    )
                    .await?;
                #[cfg(target_os = "windows")]
                let _ = com::set_zoom_factor(wv, 1.0).await;
                override_applied = true;
                tokio::time::sleep(Duration::from_millis(140)).await;
            } else if prev_vp.mode == "fixed" && (prev_zoom - 1.0).abs() > 0.005 {
                #[cfg(target_os = "windows")]
                let _ = com::set_zoom_factor(wv, 1.0).await;
                tokio::time::sleep(Duration::from_millis(80)).await;
            }

            let cap_res = self
                .call_cdp_raw(
                    wv,
                    "Page.captureScreenshot",
                    json!({
                        "format": "png",
                        "fromSurface": true,
                        "captureBeyondViewport": full_page
                    }),
                )
                .await;

            if override_applied {
                let (slot_w, _) = self.current_slot_css_size();
                let ov = self
                    .lock_inner()
                    .tabs
                    .iter()
                    .find(|t| t.tab_id == tid)
                    .and_then(|t| t.measured_overflow_width);
                let _ = self
                    .apply_viewport_to_webview(wv, &prev_vp, slot_w, ov)
                    .await;
            } else if prev_vp.mode == "fixed" && (prev_zoom - 1.0).abs() > 0.005 {
                #[cfg(target_os = "windows")]
                let _ = com::set_zoom_factor(wv, prev_zoom).await;
            }

            let res = cap_res?;
            let b64 = res
                .get("data")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "CDP Page.captureScreenshot 未返回图片数据".to_string())?;
            decode_base64(b64)?
        } else {
            #[cfg(target_os = "windows")]
            let native_attempt = com::capture_preview_png(wv).await;
            #[cfg(not(target_os = "windows"))]
            let native_attempt: Result<Vec<u8>, String> = Err("unsupported".to_string());

            match native_attempt {
                Ok(b) if parse_png_dimensions(&b).is_some() => b,
                _ => {
                    let res = self
                        .call_cdp_raw(wv, "Page.captureScreenshot", json!({ "format": "png" }))
                        .await?;
                    let b64 = res
                        .get("data")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            "截图失败：CapturePreview 与 CDP Page.captureScreenshot 均未返回图片数据"
                                .to_string()
                        })?;
                    decode_base64(b64)?
                }
            }
        };

        let (width, height) = parse_png_dimensions(&bytes)
            .filter(|(w, h)| *w > 0 && *h > 0)
            .ok_or_else(|| "截图返回的 PNG 数据格式无效或尺寸为空".to_string())?;

        let cap_dir = self.data_dir.join("runs").join("browser_captures");
        std::fs::create_dir_all(&cap_dir).map_err(|e| format!("创建截图目录失败: {}", e))?;
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let filename = format!("cap_{}_{}.png", ts, short_id);
        let path = cap_dir.join(&filename);
        std::fs::write(&path, &bytes).map_err(|e| format!("写入截图文件失败: {}", e))?;
        let _ = prune_capture_dir(&cap_dir, MAX_BROWSER_CAPTURES);

        Ok(json!({
            "ok": true,
            "tab_id": tid,
            "filename": filename,
            "width": width,
            "height": height,
            "offscreen": use_offscreen_cdp,
            "viewport_mode": mode_label,
            "preview_url": format!("/api/browser/captures/{}", filename),
        }))
    }

    pub async fn set_picker(
        &self,
        tab_id: Option<&str>,
        active: bool,
    ) -> Result<EmbeddedWebviewState, String> {
        let (tid, wv) = self.webview_for(tab_id)?;
        let js = format!(
            "window.__wf_emb ? window.__wf_emb.setPicker({}) : false",
            if active { "true" } else { "false" }
        );
        let _ = self.exec_script_raw(&wv, &js).await?;
        self.lock_inner().picker_active = active;
        self.emit_event("picker_changed", Some(&tid));
        Ok(self.status_snapshot())
    }

    pub async fn poll_picked(&self, tab_id: Option<&str>) -> Result<Value, String> {
        let (tid, wv) = self.webview_for(tab_id)?;
        let val = self
            .exec_script_raw(
                &wv,
                "window.__wf_emb ? window.__wf_emb.popPicked() : { picked: null, picker_active: false }",
            )
            .await?;
        let picker_active = val
            .get("picker_active")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        self.lock_inner().picker_active = picker_active;
        Ok(json!({
            "tab_id": tid,
            "picked": val.get("picked").cloned().unwrap_or(Value::Null),
            "picker_active": picker_active,
        }))
    }

    pub async fn open_devtools(&self, tab_id: Option<&str>) -> Result<Value, String> {
        let (tid, wv) = self.webview_for(tab_id)?;
        #[cfg(target_os = "windows")]
        {
            com::open_devtools(&wv).await?;
            Ok(json!({ "ok": true, "tab_id": tid }))
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = wv;
            Err(BrowserErrorCode::Unsupported.err("当前平台暂不支持 WebView2 DevTools"))
        }
    }
}
