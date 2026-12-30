//! Plugin-agnostic Tauri v2 Native Child WebView2 + COM CDP Engine (`embeddedWebview`).
//!
//! Architectural & security invariants:
//! - `capabilities/default.json` scopes Tauri IPC strictly to `"webviews": ["main"]`, so every
//!   child webview created here (`wf_emb_<tab_id>`) receives **ZERO** Tauri IPC capabilities.
//! - Every Tauri command validates `plugin_id` against `load_tools_merged(&data_dir)`, requiring
//!   an enabled non-core plugin with `embedded_webview.enabled == true`.
//! - Every URL passes `orlo_core::embedded_browser::validate_browser_url` (only `http://`,
//!   `https://`, and `about:blank`), both upfront and inside `WebviewBuilder::on_navigation`.
//! - Each Space (`sanitize_space_id`) uses its own persistent `WebviewBuilder::data_directory`
//!   under `<data_dir>/runs/browser_profiles/<space>/`.
//! - Never enables `--remote-debugging-port` or `--enable-automation`; AI actions run via
//!   in-process Windows COM `ICoreWebView2::ExecuteScript` & `CallDevToolsProtocolMethod`
//!   (`Input.dispatchMouseEvent`, `Input.insertText`, `Input.dispatchKeyEvent`,
//!   `Page.captureScreenshot`), preserving native `navigator.webdriver === false` and
//!   `isTrusted: true` events without CAPTCHA bypass hacks.

use crate::native_dock::{compute_viewport_scales, main_owner_client_metrics, LogicalRect};
use orlo_core::embedded_browser::{
    classify_browser_error, compute_auto_fit_zoom, compute_fixed_fit_zoom, decode_base64,
    parse_cdp_ax_interactive_nodes, parse_png_dimensions, prune_capture_dir, quad_to_rect,
    sanitize_space_id, validate_browser_url_for_server, validate_device_scale_factor,
    validate_viewport_dims, BrowserActReq, BrowserActStep, BrowserErrorCode, BrowserFuture,
    BrowserOpenTabReq, BrowserScreenshotReq, BrowserSetViewportReq, BrowserSnapshotReq,
    BrowserViewportConfig, EmbeddedBrowserHost,
};

/// Maximum number of AI/user screenshot PNGs retained under `runs/browser_captures`.
const MAX_BROWSER_CAPTURES: usize = 200;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Rect, Size};

const EMBEDDED_EVENT_NAME: &str = "wf:embedded-webview-event";

/// Placeholder replaced (exactly once) by a per-session random JSON string literal in
/// [`build_init_script`]; lock/pass-through changes require this host-only token.
const LOCK_TOKEN_PLACEHOLDER: &str = "__WF_LOCK_TOKEN__";

/// Non-intrusive, non-enumerable page helper injected into child webviews via
/// `WebviewBuilder::initialization_script`. Provides:
/// 1. Bounded 120-entry `console.*`, `onerror`, `unhandledrejection`, and failed `fetch`/`XHR` capture.
/// 2. Deterministic `@e1`, `@e2`, ... interactive DOM snapshot stored in closure `Map` (zero DOM mutation).
/// 3. Scroll-into-view `resolveTarget(ref, selector)` for native COM CDP `isTrusted: true` input dispatch.
/// 4. Visual element picker (`setPicker` / `popPicked`) with floating highlight box.
/// 5. Input-lock pointer/key shield (`setInputLocked` + transient `setShieldPassThrough` during COM CDP).
///
/// Hardening: every DOM primitive used for geometry / targeting / event listening is captured at
/// document-creation time (before any page script runs) and invoked via a captured
/// `Reflect.apply`, so pages monkey-patching prototypes later cannot steer AI clicks. The API
/// object is frozen and installed as a non-writable, non-configurable `window.__wf_emb`, and
/// lock / pass-through changes require a per-session random token known only to the host.
const INIT_SCRIPT_TEMPLATE: &str = r#"(function(){
  if (window.__wf_emb) return;
  var LOCK_TOKEN = __WF_LOCK_TOKEN__;
  var R_apply = Reflect.apply;
  var O_gopd = Object.getOwnPropertyDescriptor;
  var O_freeze = Object.freeze;
  var O_defineProperty = Object.defineProperty;
  function getterOf(proto, name) {
    try {
      var d = proto ? O_gopd(proto, name) : null;
      return (d && typeof d.get === 'function') ? d.get : null;
    } catch (_) { return null; }
  }
  var P_gbcr = Element.prototype.getBoundingClientRect;
  var P_siv = Element.prototype.scrollIntoView;
  var P_getAttr = Element.prototype.getAttribute;
  var P_setAttr = Element.prototype.setAttribute;
  var P_qs = Document.prototype.querySelector;
  var P_qsa = Document.prototype.querySelectorAll;
  var P_contains = Node.prototype.contains;
  var P_appendChild = Node.prototype.appendChild;
  var P_createElement = Document.prototype.createElement;
  var P_createElementNS = Document.prototype.createElementNS;
  var P_addEL = EventTarget.prototype.addEventListener;
  var P_removeEL = EventTarget.prototype.removeEventListener;
  var P_dispatch = EventTarget.prototype.dispatchEvent;
  var P_preventDefault = Event.prototype.preventDefault;
  var P_stopPropagation = Event.prototype.stopPropagation;
  var P_stopImmediate = Event.prototype.stopImmediatePropagation;
  var P_gcs = window.getComputedStyle;
  var C_Event = Event;
  var G_isConnected = getterOf(Node.prototype, 'isConnected');
  var G_tagName = getterOf(Element.prototype, 'tagName');
  var RECT_PROTO = (typeof DOMRectReadOnly === 'function') ? DOMRectReadOnly.prototype : null;
  var G_left = getterOf(RECT_PROTO, 'left');
  var G_top = getterOf(RECT_PROTO, 'top');
  var G_width = getterOf(RECT_PROTO, 'width');
  var G_height = getterOf(RECT_PROTO, 'height');
  var M_get = Map.prototype.get;
  var M_set = Map.prototype.set;
  var M_has = Map.prototype.has;
  var M_delete = Map.prototype.delete;
  var M_forEach = Map.prototype.forEach;
  var M_clear = Map.prototype.clear;
  var G_mapSize = getterOf(Map.prototype, 'size');
  var S_has = Set.prototype.has;
  var S_add = Set.prototype.add;
  var A_isArray = Array.isArray;

  var MAX_LOGS = 120;
  var logs = [];
  var errCount = 0;
  var refMap = new Map();
  var pickerActive = false;
  var pickedItem = null;
  var highlightEl = null;
  var shieldEl = null;
  var aiCursorEl = null;
  var aiRingEl = null;
  var aiRippleEl = null;
  var somContainerEl = null;
  var inflightReqs = new Map();
  var nextReqId = 1;
  var lastNetActivityAt = Date.now();
  var aiFadeTimer = 0;
  var aiLastX = -100;
  var aiLastY = -100;
  var inputLocked = false;
  var shieldPassThrough = false;

  function rectOf(el) {
    var r = R_apply(P_gbcr, el, []);
    if (G_left && G_top && G_width && G_height) {
      return {
        left: R_apply(G_left, r, []),
        top: R_apply(G_top, r, []),
        width: R_apply(G_width, r, []),
        height: R_apply(G_height, r, [])
      };
    }
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function qsa(sel) { return R_apply(P_qsa, document, [sel]); }
  function qs(sel) { return R_apply(P_qs, document, [sel]); }
  function attr(el, name) { try { return R_apply(P_getAttr, el, [name]); } catch (_) { return null; } }
  function isConn(el) {
    try { return G_isConnected ? !!R_apply(G_isConnected, el, []) : !!el.isConnected; } catch (_) { return false; }
  }
  function tagOf(el) {
    try { return String(G_tagName ? R_apply(G_tagName, el, []) : el.tagName); } catch (_) { return ''; }
  }
  function lowerTag(el) { return tagOf(el).toLowerCase(); }
  function containsNode(parent, child) {
    try { return !!R_apply(P_contains, parent, [child]); } catch (_) { return false; }
  }
  function on(t, ev, fn, cap) { try { R_apply(P_addEL, t, [ev, fn, cap]); } catch (_) {} }
  function off(t, ev, fn, cap) { try { R_apply(P_removeEL, t, [ev, fn, cap]); } catch (_) {} }
  function fire(el, type) { try { R_apply(P_dispatch, el, [new C_Event(type, { bubbles: true })]); } catch (_) {} }
  function swallow(e) {
    try { R_apply(P_preventDefault, e, []); } catch (_) {}
    try { R_apply(P_stopPropagation, e, []); } catch (_) {}
    try { R_apply(P_stopImmediate, e, []); } catch (_) {}
  }
  function mkEl(tag) { return R_apply(P_createElement, document, [tag]); }
  function attachEl(el) { R_apply(P_appendChild, document.documentElement || document.body, [el]); }
  function refGet(k) { return R_apply(M_get, refMap, [k]); }
  function refHas(k) { return !!R_apply(M_has, refMap, [k]); }
  function refSet(k, v) { R_apply(M_set, refMap, [k, v]); }
  function refClear() { R_apply(M_clear, refMap, []); }
  function scrollCenter(el) {
    try { R_apply(P_siv, el, [{ block: 'center', inline: 'center', behavior: 'instant' }]); } catch (_) {
      try { R_apply(P_siv, el, []); } catch (__) {}
    }
  }

  function safeStr(v) {
    try {
      if (typeof v === 'string') return v;
      if (v instanceof Error) return (v.name || 'Error') + ': ' + (v.message || '');
      return JSON.stringify(v);
    } catch (_) {
      try { return String(v); } catch (__) { return '[unserializable]'; }
    }
  }

  function pushLog(level, msg, source, extra) {
    var now = Date.now();
    var text = String(msg || '').slice(0, 800);
    if (level === 'error' || level === 'network') errCount++;
    var entry = {
      level: level,
      message: text,
      source: String(source || '').slice(0, 200),
      ts: now,
      timestamp: now
    };
    if (extra && typeof extra === 'object') {
      if (typeof extra.status === 'number') entry.status = extra.status;
      if (typeof extra.url === 'string' && extra.url) entry.url = extra.url.slice(0, 400);
    }
    logs[logs.length] = entry;
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
  }

  ['log', 'info', 'warn', 'error'].forEach(function(lvl) {
    var orig = console[lvl];
    if (typeof orig !== 'function') return;
    console[lvl] = function() {
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) parts.push(safeStr(arguments[i]));
        pushLog(lvl, parts.join(' '), 'console.' + lvl);
      } catch (_) {}
      return orig.apply(this, arguments);
    };
  });

  on(window, 'error', function(e) {
    pushLog('error', (e && e.message) ? e.message : 'Uncaught error', (e && e.filename) ? (e.filename + ':' + (e.lineno || 0)) : 'window.onerror');
  }, false);
  on(window, 'unhandledrejection', function(e) {
    pushLog('error', 'UnhandledRejection: ' + safeStr(e ? e.reason : ''), 'unhandledrejection');
  }, false);
  on(document, 'DOMContentLoaded', function() { lastNetActivityAt = Date.now(); }, false);
  on(window, 'load', function() { lastNetActivityAt = Date.now(); }, false);

  function isSseFetch(input, init) {
    try {
      var hdrs = (init && init.headers) || (input && input.headers) || null;
      if (!hdrs) return false;
      if (typeof hdrs.get === 'function') {
        return String(hdrs.get('accept') || hdrs.get('Accept') || '').toLowerCase().indexOf('text/event-stream') >= 0;
      }
      var keys = Object.keys(hdrs);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === 'accept' && String(hdrs[keys[i]] || '').toLowerCase().indexOf('text/event-stream') >= 0) {
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  function trackNetStart(skip) {
    if (skip) return 0;
    var id = nextReqId++;
    var now = Date.now();
    lastNetActivityAt = now;
    R_apply(M_set, inflightReqs, [id, now]);
    return id;
  }
  function trackNetEnd(id) {
    if (!id) return;
    lastNetActivityAt = Date.now();
    try { R_apply(M_delete, inflightReqs, [id]); } catch (_) {}
  }

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function(input, init) {
      var reqUrl = (typeof input === 'string') ? input : (input && input.url ? input.url : '');
      var rid = trackNetStart(isSseFetch(input, init));
      return origFetch.apply(this, arguments).then(function(resp) {
        trackNetEnd(rid);
        if (resp && !resp.ok && resp.status >= 400) {
          pushLog('network', 'HTTP ' + resp.status + ' ' + resp.statusText + ' — ' + reqUrl, 'fetch', { status: resp.status, url: reqUrl });
        }
        return resp;
      }, function(err) {
        trackNetEnd(rid);
        pushLog('network', 'Fetch failed: ' + safeStr(err) + ' — ' + reqUrl, 'fetch', { url: reqUrl });
        throw err;
      });
    };
  }

  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      this.__wf_m = method;
      this.__wf_u = url;
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function() {
      var self = this;
      var rid = trackNetStart(false);
      on(self, 'loadend', function() {
        trackNetEnd(rid);
        if (self.status === 0 || self.status >= 400) {
          pushLog('network', 'XHR ' + (self.__wf_m || 'GET') + ' ' + self.status + ' — ' + (self.__wf_u || ''), 'xhr', { status: self.status, url: String(self.__wf_u || '') });
        }
      }, false);
      return origSend.apply(this, arguments);
    };
  }

  function getNetworkState() {
    var now = Date.now();
    var stale = [];
    R_apply(M_forEach, inflightReqs, [function(ts, id) {
      if (now - ts > 15000) stale[stale.length] = id;
    }]);
    for (var i = 0; i < stale.length; i++) R_apply(M_delete, inflightReqs, [stale[i]]);
    var inflightCount = G_mapSize ? R_apply(G_mapSize, inflightReqs, []) : 0;
    return {
      inflight: inflightCount,
      idle_ms: Math.max(0, now - lastNetActivityAt),
      ready_state: String(document.readyState || '')
    };
  }

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
    return String(str).replace(/([^\w-])/g, '\\$1');
  }

  function uniqueSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    var elId = attr(el, 'id');
    if (elId) {
      var byId = '#' + cssEscape(elId);
      try { if (qsa(byId).length === 1) return byId; } catch (_) {}
    }
    var dt = attr(el, 'data-testid') || attr(el, 'data-test-id');
    if (dt) {
      var byDt = '[data-testid="' + dt.replace(/"/g, '\\"') + '"]';
      try { if (qsa(byDt).length === 1) return byDt; } catch (_) {}
    }
    var nm = attr(el, 'name');
    if (nm) {
      var byNm = lowerTag(el) + '[name="' + nm.replace(/"/g, '\\"') + '"]';
      try { if (qsa(byNm).length === 1) return byNm; } catch (_) {}
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 6) {
      var tag = lowerTag(cur);
      var curId = attr(cur, 'id');
      if (curId) {
        parts.unshift('#' + cssEscape(curId));
        break;
      }
      var curTag = tagOf(cur);
      var idx = 1;
      var sib = cur.previousElementSibling;
      while (sib) {
        if (tagOf(sib) === curTag) idx++;
        sib = sib.previousElementSibling;
      }
      var hasNextSame = false;
      var ns = cur.nextElementSibling;
      while (ns) {
        if (tagOf(ns) === curTag) { hasNextSame = true; break; }
        ns = ns.nextElementSibling;
      }
      parts.unshift((idx > 1 || hasNextSame) ? (tag + ':nth-of-type(' + idx + ')') : tag);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  function viewportRectOf(el) {
    var r = rectOf(el);
    var left = r.left;
    var top = r.top;
    var win = null;
    try { win = el.ownerDocument && el.ownerDocument.defaultView; } catch (_) {}
    var hops = 0;
    while (win && win !== window.top && hops < 6) {
      hops++;
      var fe = null;
      try { fe = win.frameElement; } catch (_) { break; }
      if (!fe) break;
      var fr = rectOf(fe);
      left += fr.left;
      top += fr.top;
      try { win = win.parent; } catch (_) { break; }
    }
    return { left: left, top: top, width: r.width, height: r.height };
  }

  function isVisible(el) {
    if (!el || !isConn(el)) return false;
    var vwin = window;
    try { if (el.ownerDocument && el.ownerDocument.defaultView) vwin = el.ownerDocument.defaultView; } catch (_) {}
    var st = R_apply(P_gcs, vwin, [el]);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    var r = rectOf(el);
    return r.width > 1 && r.height > 1;
  }

  function accessibleText(el) {
    var lbl = attr(el, 'aria-label') || attr(el, 'title') || attr(el, 'placeholder') || '';
    if (!lbl && tagOf(el) === 'INPUT' && (el.type === 'submit' || el.type === 'button')) lbl = el.value || '';
    if (!lbl) lbl = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return String(lbl).slice(0, 120);
  }

  function roleOf(el) {
    var r = attr(el, 'role');
    if (r) return r;
    var tag = lowerTag(el);
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      var t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button') return 'button';
      return 'textbox';
    }
    return el.isContentEditable ? 'textbox' : tag;
  }

  function isOwnUi(el) {
    if (shieldEl && (el === shieldEl || containsNode(shieldEl, el))) return true;
    if (highlightEl && (el === highlightEl || containsNode(highlightEl, el))) return true;
    if (aiCursorEl && (el === aiCursorEl || containsNode(aiCursorEl, el))) return true;
    if (aiRingEl && (el === aiRingEl || containsNode(aiRingEl, el))) return true;
    if (aiRippleEl && (el === aiRippleEl || containsNode(aiRippleEl, el))) return true;
    if (somContainerEl && (el === somContainerEl || containsNode(somContainerEl, el))) return true;
    return false;
  }

  function snapshot(maxChars) {
    var limit = Math.max(500, Math.min(24000, Number(maxChars) || 8000));
    refClear();
    var q = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="switch"],[contenteditable="true"],[contenteditable=""],[tabindex]:not([tabindex="-1"]),[onclick],label[for]';
    var elements = [];
    var seen = new Set();
    var idx = 0;

    function collectRoot(root, inShadow, inIframe, depth) {
      if (!root || depth > 4 || elements.length >= 160) return;
      var nodes = [];
      try { nodes = R_apply(P_qsa, root, [q]); } catch (_) {}
      for (var i = 0; i < nodes.length && elements.length < 160; i++) {
        var el = nodes[i];
        if (!el || R_apply(S_has, seen, [el])) continue;
        R_apply(S_add, seen, [el]);
        if (!isVisible(el)) continue;
        if (isOwnUi(el)) continue;
        idx++;
        var refId = '@e' + idx;
        refSet(refId, el);
        var r = viewportRectOf(el);
        var item = {
          ref: refId,
          role: roleOf(el),
          tag: lowerTag(el),
          text: accessibleText(el),
          selector: (inShadow || inIframe) ? '' : uniqueSelector(el),
          rect: {
            x: Math.round(r.left),
            y: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height)
          }
        };
        if (inShadow) item.in_shadow = true;
        if (inIframe) item.in_iframe = true;
        elements[elements.length] = item;
      }
      if (elements.length >= 160 || depth >= 4) return;
      var all = [];
      try { all = R_apply(P_qsa, root, ['*']); } catch (_) {}
      var scanMax = Math.min(all.length, 2500);
      for (var j = 0; j < scanMax && elements.length < 160; j++) {
        var cand = all[j];
        if (!cand || isOwnUi(cand)) continue;
        if (cand.shadowRoot) {
          collectRoot(cand.shadowRoot, true, inIframe, depth + 1);
        }
        var t = tagOf(cand);
        if (t === 'IFRAME' || t === 'FRAME') {
          try {
            var doc = cand.contentDocument;
            if (doc && doc.documentElement) {
              collectRoot(doc, inShadow, true, depth + 1);
            }
          } catch (_) {}
        }
      }
    }

    collectRoot(document, false, false, 0);
    var rawText = (document.body && document.body.innerText) ? document.body.innerText : '';
    var cleaned = rawText.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (cleaned.length > limit) cleaned = cleaned.slice(0, limit) + '\n...[truncated]';
    return {
      url: location.href,
      title: document.title || '',
      text: cleaned,
      elements: elements,
      console_error_count: errCount
    };
  }

  function findElement(targetRef, selector) {
    if (targetRef && refHas(targetRef)) {
      var el = refGet(targetRef);
      if (el && isConn(el)) return el;
    }
    if (selector) {
      try {
        var found = qs(selector);
        if (found && !isOwnUi(found)) return found;
      } catch (_) {}
    }
    return null;
  }

  function resolveTarget(targetRef, selector) {
    var el = findElement(targetRef, selector);
    if (!el) return { found: false };
    scrollCenter(el);
    var r = viewportRectOf(el);
    return {
      found: true,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      tag: lowerTag(el),
      type: (typeof el.type === 'string' ? el.type : '').toLowerCase(),
      isContentEditable: !!el.isContentEditable,
      value: typeof el.value === 'string' ? el.value : ''
    };
  }

  function clearElement(targetRef, selector) {
    var el = findElement(targetRef, selector);
    if (!el) return false;
    try { el.focus(); } catch (_) {}
    if (typeof el.value === 'string') {
      try {
        var proto = tagOf(el) === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var setter = O_gopd(proto, 'value');
        if (setter && setter.set) R_apply(setter.set, el, ['']);
        else el.value = '';
        fire(el, 'input');
      } catch (_) { el.value = ''; }
      return true;
    }
    if (el.isContentEditable) {
      el.textContent = '';
      fire(el, 'input');
      return true;
    }
    return false;
  }

  function selectOption(targetRef, selector, value) {
    var el = findElement(targetRef, selector);
    if (!el || tagOf(el) !== 'SELECT') return { ok: false, error: 'Target is not a <select> element' };
    var want = String(value || '');
    var matched = false;
    for (var i = 0; i < el.options.length; i++) {
      var o = el.options[i];
      if (o.value === want || (o.textContent || '').trim() === want) {
        el.selectedIndex = i;
        matched = true;
        break;
      }
    }
    if (!matched) el.value = want;
    fire(el, 'input');
    fire(el, 'change');
    return { ok: true, value: el.value };
  }

  function ensureHighlight() {
    if (highlightEl && isConn(highlightEl)) return highlightEl;
    highlightEl = mkEl('div');
    R_apply(P_setAttr, highlightEl, ['data-wf-emb-ui', 'picker']);
    highlightEl.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #2563eb;background:rgba(37,99,235,0.14);border-radius:4px;transition:all 60ms ease;display:none;box-sizing:border-box;';
    attachEl(highlightEl);
    return highlightEl;
  }

  function onPickerMove(e) {
    if (!pickerActive) return;
    var el = e.target;
    if (!el || el.nodeType !== 1 || el === highlightEl || el === shieldEl) return;
    var r = rectOf(el);
    var box = ensureHighlight();
    box.style.display = 'block';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = Math.max(2, r.width) + 'px';
    box.style.height = Math.max(2, r.height) + 'px';
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    swallow(e);
    var el = e.target;
    if (el && el.nodeType === 1) {
      var r = rectOf(el);
      pickedItem = {
        selector: uniqueSelector(el),
        tag: lowerTag(el),
        text: accessibleText(el),
        html_snippet: String(el.outerHTML || '').slice(0, 600),
        url: location.href,
        title: document.title || '',
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
      };
    }
    setPicker(false);
  }

  function onPickerKey(e) {
    if (pickerActive && e.key === 'Escape') {
      swallow(e);
      setPicker(false);
    }
  }

  function setPicker(active) {
    var next = !!active;
    if (next === pickerActive) return pickerActive;
    pickerActive = next;
    if (next) {
      pickedItem = null;
      on(document, 'mousemove', onPickerMove, true);
      on(document, 'click', onPickerClick, true);
      on(document, 'keydown', onPickerKey, true);
      ensureHighlight();
    } else {
      off(document, 'mousemove', onPickerMove, true);
      off(document, 'click', onPickerClick, true);
      off(document, 'keydown', onPickerKey, true);
      if (highlightEl) highlightEl.style.display = 'none';
    }
    return pickerActive;
  }

  function blockUserKey(e) {
    if (inputLocked && !shieldPassThrough) swallow(e);
  }

  function onShieldEvent(e) {
    if (inputLocked && !shieldPassThrough) swallow(e);
  }

  function syncShield() {
    var active = inputLocked && !shieldPassThrough;
    if (active) {
      if (!shieldEl || !isConn(shieldEl)) {
        shieldEl = mkEl('div');
        R_apply(P_setAttr, shieldEl, ['data-wf-emb-ui', 'lock-shield']);
        shieldEl.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:transparent;cursor:not-allowed;user-select:none;';
        var evs = ['mousedown','mouseup','click','dblclick','contextmenu','wheel','pointerdown','pointerup','touchstart'];
        for (var i = 0; i < evs.length; i++) on(shieldEl, evs[i], onShieldEvent, true);
        attachEl(shieldEl);
      }
      shieldEl.style.display = 'block';
      shieldEl.style.pointerEvents = 'auto';
    } else if (shieldEl) {
      shieldEl.style.display = 'none';
      shieldEl.style.pointerEvents = 'none';
    }
  }

  function setInputLocked(locked, token) {
    if (token !== LOCK_TOKEN) return inputLocked;
    var next = !!locked;
    if (next && !inputLocked) {
      on(window, 'keydown', blockUserKey, true);
      on(window, 'keypress', blockUserKey, true);
      on(window, 'keyup', blockUserKey, true);
    } else if (!next && inputLocked) {
      off(window, 'keydown', blockUserKey, true);
      off(window, 'keypress', blockUserKey, true);
      off(window, 'keyup', blockUserKey, true);
    }
    inputLocked = next;
    syncShield();
    return inputLocked;
  }

  function setShieldPassThrough(pass, token) {
    if (token !== LOCK_TOKEN) return shieldPassThrough;
    shieldPassThrough = !!pass;
    syncShield();
    return shieldPassThrough;
  }

  function ensureAiVisuals() {
    if (!aiRingEl || !isConn(aiRingEl)) {
      aiRingEl = mkEl('div');
      R_apply(P_setAttr, aiRingEl, ['data-wf-emb-ui', 'ai-cursor']);
      aiRingEl.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483645;border:2px solid rgba(59,130,246,0.88);background:rgba(59,130,246,0.10);border-radius:6px;transition:all 150ms cubic-bezier(0.22,1,0.36,1),opacity 220ms ease;opacity:0;box-sizing:border-box;left:0;top:0;width:0;height:0;';
      attachEl(aiRingEl);
    }
    if (!aiRippleEl || !isConn(aiRippleEl)) {
      aiRippleEl = mkEl('div');
      R_apply(P_setAttr, aiRippleEl, ['data-wf-emb-ui', 'ai-cursor']);
      aiRippleEl.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:999px;border:2px solid rgba(59,130,246,0.92);background:rgba(59,130,246,0.18);opacity:0;transform:scale(0.4);transition:transform 320ms cubic-bezier(0.16,1,0.3,1),opacity 320ms ease-out;box-sizing:border-box;left:0;top:0;';
      attachEl(aiRippleEl);
    }
    if (!aiCursorEl || !isConn(aiCursorEl)) {
      aiCursorEl = mkEl('div');
      R_apply(P_setAttr, aiCursorEl, ['data-wf-emb-ui', 'ai-cursor']);
      aiCursorEl.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;display:flex;align-items:flex-start;gap:4px;opacity:0;transform:translate3d(-100px,-100px,0);transition:transform 165ms cubic-bezier(0.22,1,0.36,1),opacity 180ms ease;will-change:transform,opacity;';
      var svgNS = 'http://www.w3.org/2000/svg';
      var svg = R_apply(P_createElementNS, document, [svgNS, 'svg']);
      R_apply(P_setAttr, svg, ['width', '20']);
      R_apply(P_setAttr, svg, ['height', '20']);
      R_apply(P_setAttr, svg, ['viewBox', '0 0 24 24']);
      svg.style.cssText = 'flex:none;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.32));';
      var p = R_apply(P_createElementNS, document, [svgNS, 'path']);
      R_apply(P_setAttr, p, ['d', 'M4 3l16 7.5-7 2.2-2.6 7.3L4 3z']);
      R_apply(P_setAttr, p, ['fill', '#2563eb']);
      R_apply(P_setAttr, p, ['stroke', '#ffffff']);
      R_apply(P_setAttr, p, ['stroke-width', '1.8']);
      R_apply(P_setAttr, p, ['stroke-linejoin', 'round']);
      R_apply(P_appendChild, svg, [p]);
      var badge = mkEl('span');
      R_apply(P_setAttr, badge, ['data-wf-emb-ui', 'ai-cursor-label']);
      badge.style.cssText = 'font:600 11px/1 system-ui,-apple-system,sans-serif;padding:3px 7px;border-radius:999px;background:rgba(15,23,42,0.88);color:#f8fafc;border:1px solid rgba(148,163,184,0.38);white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.22);margin-top:14px;';
      R_apply(P_appendChild, aiCursorEl, [svg]);
      R_apply(P_appendChild, aiCursorEl, [badge]);
      aiCursorEl.__wf_label = badge;
      attachEl(aiCursorEl);
    }
  }

  function hideAiCursor(token) {
    if (token !== LOCK_TOKEN) return false;
    if (aiFadeTimer) { clearTimeout(aiFadeTimer); aiFadeTimer = 0; }
    if (aiCursorEl) aiCursorEl.style.opacity = '0';
    if (aiRingEl) aiRingEl.style.opacity = '0';
    if (aiRippleEl) aiRippleEl.style.opacity = '0';
    return true;
  }

  function showAiAction(spec, token) {
    if (token !== LOCK_TOKEN) return false;
    try {
      ensureAiVisuals();
      var vw = window.innerWidth || 800;
      var vh = window.innerHeight || 600;
      var tx = (spec && typeof spec.x === 'number' && isFinite(spec.x)) ? spec.x : (aiLastX >= 0 ? aiLastX : vw / 2);
      var ty = (spec && typeof spec.y === 'number' && isFinite(spec.y)) ? spec.y : (aiLastY >= 0 ? aiLastY : vh / 2);
      aiLastX = tx;
      aiLastY = ty;
      if (aiCursorEl.__wf_label) {
        var lbl = (spec && spec.label) ? String(spec.label).slice(0, 28) : '';
        aiCursorEl.__wf_label.textContent = lbl;
        aiCursorEl.__wf_label.style.display = lbl ? 'inline-block' : 'none';
      }
      aiCursorEl.style.opacity = '1';
      aiCursorEl.style.transform = 'translate3d(' + Math.round(tx) + 'px,' + Math.round(ty) + 'px,0)';
      if (spec && spec.rect && typeof spec.rect.width === 'number' && spec.rect.width > 1 && spec.rect.height > 1) {
        aiRingEl.style.left = Math.round(spec.rect.left) + 'px';
        aiRingEl.style.top = Math.round(spec.rect.top) + 'px';
        aiRingEl.style.width = Math.round(spec.rect.width) + 'px';
        aiRingEl.style.height = Math.round(spec.rect.height) + 'px';
        aiRingEl.style.opacity = '1';
      } else {
        aiRingEl.style.opacity = '0';
      }
      if (spec && spec.ripple) {
        aiRippleEl.style.transition = 'none';
        aiRippleEl.style.left = Math.round(tx) + 'px';
        aiRippleEl.style.top = Math.round(ty) + 'px';
        aiRippleEl.style.transform = 'scale(0.35)';
        aiRippleEl.style.opacity = '0.95';
        void aiRippleEl.offsetWidth;
        aiRippleEl.style.transition = 'transform 320ms cubic-bezier(0.16,1,0.3,1),opacity 320ms ease-out';
        aiRippleEl.style.transform = 'scale(2.8)';
        aiRippleEl.style.opacity = '0';
      }
      if (aiFadeTimer) clearTimeout(aiFadeTimer);
      aiFadeTimer = setTimeout(function() {
        aiFadeTimer = 0;
        if (aiCursorEl) aiCursorEl.style.opacity = '0';
        if (aiRingEl) aiRingEl.style.opacity = '0';
      }, 2200);
      return true;
    } catch (_) {
      return false;
    }
  }

  function hideSomMarks(token) {
    if (token !== LOCK_TOKEN) return false;
    if (somContainerEl) {
      somContainerEl.textContent = '';
      somContainerEl.style.display = 'none';
    }
    return true;
  }

  function showSomMarks(marks, token) {
    if (token !== LOCK_TOKEN) return false;
    try {
      if (!somContainerEl || !isConn(somContainerEl)) {
        somContainerEl = mkEl('div');
        R_apply(P_setAttr, somContainerEl, ['data-wf-emb-ui', 'som']);
        somContainerEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483644;overflow:hidden;display:none;';
        attachEl(somContainerEl);
      }
      somContainerEl.textContent = '';
      if (!A_isArray(marks) || marks.length === 0) {
        somContainerEl.style.display = 'none';
        return true;
      }
      var vw = window.innerWidth || 1280;
      var vh = window.innerHeight || 800;
      var cap = Math.min(marks.length, 80);
      for (var i = 0; i < cap; i++) {
        var m = marks[i];
        var mr = m && m.rect;
        if (!mr || mr.width <= 1 || mr.height <= 1) continue;
        if (mr.x + mr.width < 0 || mr.y + mr.height < 0 || mr.x > vw || mr.y > vh) continue;
        var isAx = m.source === 'ax_tree' || String(m.ref || '').indexOf('@a') === 0;
        var color = isAx ? '#059669' : '#2563eb';
        var box = mkEl('div');
        R_apply(P_setAttr, box, ['data-wf-emb-ui', 'som-box']);
        box.style.cssText = 'position:fixed;pointer-events:none;box-sizing:border-box;left:' + Math.round(mr.x) + 'px;top:' + Math.round(mr.y) + 'px;width:' + Math.round(mr.width) + 'px;height:' + Math.round(mr.height) + 'px;border:1.5px dashed ' + color + ';border-radius:3px;';
        var tag = mkEl('span');
        R_apply(P_setAttr, tag, ['data-wf-emb-ui', 'som-badge']);
        tag.textContent = String(Number(m.mark) || (i + 1));
        tag.style.cssText = 'position:absolute;left:-1px;top:-1px;transform:translateY(-85%);font:700 10px/1 system-ui,sans-serif;padding:2px 4px;border-radius:3px;background:' + color + ';color:#ffffff;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,0.28);';
        R_apply(P_appendChild, box, [tag]);
        R_apply(P_appendChild, somContainerEl, [box]);
      }
      somContainerEl.style.display = 'block';
      return true;
    } catch (_) {
      return false;
    }
  }

  var api = O_freeze({
    snapshot: snapshot,
    resolveTarget: resolveTarget,
    clearElement: clearElement,
    selectOption: selectOption,
    queryFound: function(ref, sel) { return !!findElement(ref, sel); },
    scrollBy: function(dx, dy) { window.scrollBy(Number(dx) || 0, Number(dy) || 0); return { scrollX: window.scrollX, scrollY: window.scrollY }; },
    getNetworkState: getNetworkState,
    getConsole: function(clear) {
      var out = { entries: logs.slice(), error_count: errCount };
      if (clear) { logs.length = 0; errCount = 0; }
      return out;
    },
    getMeta: function() {
      return { url: location.href, title: document.title || '', console_error_count: errCount };
    },
    setPicker: setPicker,
    popPicked: function() {
      var item = pickedItem;
      pickedItem = null;
      return { picked: item, picker_active: pickerActive };
    },
    isInputLocked: function() { return inputLocked; },
    setInputLocked: setInputLocked,
    setShieldPassThrough: setShieldPassThrough,
    showAiAction: showAiAction,
    hideAiCursor: hideAiCursor,
    showSomMarks: showSomMarks,
    hideSomMarks: hideSomMarks
  });

  O_defineProperty(window, '__wf_emb', {
    value: api,
    configurable: false,
    enumerable: false,
    writable: false
  });
})();"#;

/// Renders the page helper with a per-session random lock token (JSON-encoded string literal).
pub fn build_init_script(lock_token: &str) -> String {
    let tok = serde_json::to_string(lock_token).unwrap_or_else(|_| "\"\"".to_string());
    INIT_SCRIPT_TEMPLATE.replacen(LOCK_TOKEN_PLACEHOLDER, &tok, 1)
}

#[derive(Debug, Clone, Serialize)]
pub struct EmbeddedWebviewTab {
    pub tab_id: String,
    pub space: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    #[serde(default)]
    pub can_go_back: bool,
    #[serde(default)]
    pub can_go_forward: bool,
    pub console_error_count: u32,
}

/// Most recent download observed in any embedded tab.
/// `state` is `"started"`, `"finished"`, or `"failed"`; `seq` increments per new download.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct EmbeddedDownloadInfo {
    pub seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub url: String,
    pub file_name: String,
    pub path: String,
    pub state: String,
    /// Unix epoch milliseconds of the latest state change.
    pub ts: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EmbeddedWebviewState {
    pub supported: bool,
    pub active_space: String,
    pub spaces: Vec<String>,
    pub active_tab_id: Option<String>,
    pub tabs: Vec<EmbeddedWebviewTab>,
    pub visible: bool,
    pub locked: bool,
    pub picker_active: bool,
    pub console_error_count: u32,
    pub viewport: BrowserViewportConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_download: Option<EmbeddedDownloadInfo>,
}

#[derive(Debug, Clone)]
struct TabRecord {
    tab_id: String,
    label: String,
    space: String,
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    console_error_count: u32,
    measured_overflow_width: Option<f64>,
    last_applied_zoom: Option<f64>,
    ax_refs: HashMap<String, i64>,
}

impl TabRecord {
    fn to_public(&self) -> EmbeddedWebviewTab {
        EmbeddedWebviewTab {
            tab_id: self.tab_id.clone(),
            space: self.space.clone(),
            url: self.url.clone(),
            title: self.title.clone(),
            loading: self.loading,
            can_go_back: self.can_go_back,
            can_go_forward: self.can_go_forward,
            console_error_count: self.console_error_count,
        }
    }
}

/// Upper bound on concurrently open embedded tabs (guards against `window.open` floods).
const MAX_EMBEDDED_TABS: usize = 48;
/// The embedded webview is hidden when its visible (owner-clipped) rect is smaller than this.
const EMBEDDED_MIN_VISIBLE_PX: f64 = 40.0;
/// TTL for cached `validate_plugin` results (re-stat registry files after it expires).
const PLUGIN_VALIDATION_TTL: Duration = Duration::from_millis(2000);
const DEFAULT_TAB_RECT: LogicalRect = LogicalRect {
    x: 400.0,
    y: 80.0,
    width: 600.0,
    height: 600.0,
    viewport_width: None,
    viewport_height: None,
};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Best-effort download file name from the destination path, falling back to the URL's last
/// non-empty path segment, then `"download"`.
fn download_file_name(path: Option<&Path>, url: &str) -> String {
    if let Some(name) = path
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    url::Url::parse(url)
        .ok()
        .and_then(|u| {
            u.path_segments()
                .and_then(|segs| segs.filter(|s| !s.is_empty()).last().map(str::to_string))
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "download".to_string())
}

/// Maps a CSS `LogicalRect` into owner-client physical pixels and intersects it with the owner
/// client area `[0, client_w] x [0, client_h]` (shrinking width/height instead of only clamping
/// the origin). Returns `None` (=> hide) when the visible intersection is smaller than
/// `EMBEDDED_MIN_VISIBLE_PX` in either dimension. No forced minimum size is applied.
pub(crate) fn compute_embedded_physical_rect(
    rect: LogicalRect,
    client_w: i32,
    client_h: i32,
    fallback_scale: f64,
) -> Option<(i32, i32, u32, u32)> {
    if client_w <= 0 || client_h <= 0 {
        return None;
    }
    if ![rect.x, rect.y, rect.width, rect.height]
        .iter()
        .all(|v| v.is_finite())
        || rect.width <= 0.0
        || rect.height <= 0.0
    {
        return None;
    }
    let (sx, sy) = compute_viewport_scales(rect, client_w, client_h, fallback_scale);
    let cw = client_w as f64;
    let ch = client_h as f64;
    let left = (rect.x * sx).round().clamp(0.0, cw);
    let top = (rect.y * sy).round().clamp(0.0, ch);
    let right = ((rect.x + rect.width) * sx).round().clamp(0.0, cw);
    let bottom = ((rect.y + rect.height) * sy).round().clamp(0.0, ch);
    let w = right - left;
    let h = bottom - top;
    if w < EMBEDDED_MIN_VISIBLE_PX || h < EMBEDDED_MIN_VISIBLE_PX {
        return None;
    }
    Some((left as i32, top as i32, w as u32, h as u32))
}

#[derive(Debug)]
struct EmbeddedInner {
    active_space: String,
    spaces: BTreeSet<String>,
    active_tab_id: Option<String>,
    tabs: Vec<TabRecord>,
    last_rect: Option<LogicalRect>,
    visible: bool,
    locked: bool,
    picker_active: bool,
    viewport: BrowserViewportConfig,
    resize_probe_gen: u64,
    next_seq: u64,
    last_bounds_seq: u64,
    last_applied_active: Option<String>,
    last_applied_bounds: Option<(i32, i32, u32, u32)>,
    last_applied_visible: bool,
    last_download: Option<EmbeddedDownloadInfo>,
    next_download_seq: u64,
}

impl EmbeddedInner {
    fn new_with_discovered_spaces(data_dir: &Path) -> Self {
        let mut spaces = BTreeSet::new();
        spaces.insert("default".to_string());
        let profiles_dir = data_dir.join("runs").join("browser_profiles");
        if let Ok(rd) = std::fs::read_dir(&profiles_dir) {
            for ent in rd.flatten() {
                if ent.path().is_dir() {
                    if let Some(name) = ent.file_name().to_str() {
                        if let Ok(clean) = sanitize_space_id(name) {
                            spaces.insert(clean);
                        }
                    }
                }
            }
        }
        Self {
            active_space: "default".to_string(),
            spaces,
            active_tab_id: None,
            tabs: Vec::new(),
            last_rect: None,
            visible: false,
            locked: false,
            picker_active: false,
            viewport: BrowserViewportConfig::default(),
            resize_probe_gen: 0,
            next_seq: 1,
            last_bounds_seq: 0,
            last_applied_active: None,
            last_applied_bounds: None,
            last_applied_visible: false,
            last_download: None,
            next_download_seq: 1,
        }
    }

    fn alloc_tab_id(&mut self) -> (String, String) {
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let tab_id = format!("tab_{}", seq);
        let label = format!("wf_emb_{}", tab_id);
        (tab_id, label)
    }

    fn active_tab(&self) -> Option<&TabRecord> {
        let tid = self.active_tab_id.as_deref()?;
        self.tabs.iter().find(|t| t.tab_id == tid)
    }

    fn resolve_tab(&self, tab_id: Option<&str>) -> Option<&TabRecord> {
        if let Some(tid) = tab_id.map(str::trim).filter(|s| !s.is_empty()) {
            self.tabs.iter().find(|t| t.tab_id == tid)
        } else {
            self.active_tab()
        }
    }

    /// Removes a tab record, re-selecting the most recent tab of the active space when needed.
    fn remove_tab(&mut self, tab_id: &str) -> Option<TabRecord> {
        let idx = self.tabs.iter().position(|t| t.tab_id == tab_id)?;
        let removed = self.tabs.remove(idx);
        if self.active_tab_id.as_deref() == Some(tab_id) {
            self.picker_active = false;
            let active_sp = self.active_space.clone();
            self.active_tab_id = self
                .tabs
                .iter()
                .rev()
                .find(|t| t.space == active_sp)
                .map(|t| t.tab_id.clone());
        }
        Some(removed)
    }

    fn alloc_download_seq(&mut self) -> u64 {
        let seq = self.next_download_seq;
        self.next_download_seq = self.next_download_seq.saturating_add(1);
        seq
    }

    fn record_download_requested(&mut self, tab_id: &str, url: &str, destination: &Path, ts: u64) {
        let seq = self.alloc_download_seq();
        self.last_download = Some(EmbeddedDownloadInfo {
            seq,
            tab_id: Some(tab_id.to_string()),
            url: url.to_string(),
            file_name: download_file_name(Some(destination), url),
            path: destination.display().to_string(),
            state: "started".to_string(),
            ts,
        });
    }

    fn record_download_finished(
        &mut self,
        tab_id: &str,
        url: &str,
        path: Option<&Path>,
        success: bool,
        ts: u64,
    ) {
        let state = if success { "finished" } else { "failed" };
        let real_path = path.filter(|p| !p.as_os_str().is_empty());
        if let Some(d) = self
            .last_download
            .as_mut()
            .filter(|d| d.url == url && d.state == "started")
        {
            d.state = state.to_string();
            if let Some(p) = real_path {
                d.path = p.display().to_string();
                d.file_name = download_file_name(Some(p), url);
            }
            d.ts = ts;
            return;
        }
        let seq = self.alloc_download_seq();
        self.last_download = Some(EmbeddedDownloadInfo {
            seq,
            tab_id: Some(tab_id.to_string()),
            url: url.to_string(),
            file_name: download_file_name(real_path, url),
            path: real_path.map(|p| p.display().to_string()).unwrap_or_default(),
            state: state.to_string(),
            ts,
        });
    }

    fn snapshot_state(&self) -> EmbeddedWebviewState {
        let active_err = self
            .active_tab()
            .map(|t| t.console_error_count)
            .unwrap_or(0);
        let tabs: Vec<EmbeddedWebviewTab> = self
            .tabs
            .iter()
            .filter(|t| t.space == self.active_space)
            .map(TabRecord::to_public)
            .collect();
        let mut spaces: Vec<String> = self.spaces.iter().cloned().collect();
        if let Some(pos) = spaces.iter().position(|s| s == "default") {
            if pos > 0 {
                spaces.remove(pos);
                spaces.insert(0, "default".to_string());
            }
        }
        EmbeddedWebviewState {
            supported: cfg!(target_os = "windows"),
            active_space: self.active_space.clone(),
            spaces,
            active_tab_id: self.active_tab_id.clone(),
            tabs,
            visible: self.visible,
            locked: self.locked,
            picker_active: self.picker_active,
            console_error_count: active_err,
            viewport: self.viewport.clone(),
            last_download: self.last_download.clone(),
        }
    }
}

pub fn is_valid_plugin_id(raw: &str) -> bool {
    let tid = raw.trim();
    !tid.is_empty()
        && tid != "orlo-runtime"
        && tid.len() <= 64
        && !tid.starts_with('.')
        && !tid.contains("..")
        && tid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// Wraps an arbitrary user/agent JS snippet (single expression OR multi-statement body with
/// quotes/newlines) via JSON string literal encoding and `new Function`, returning a deterministic
/// `{ ok: true, result }` or `{ ok: false, error }` envelope without compile-time syntax swallowing.
pub fn build_eval_wrapper_script(script: &str) -> String {
    let src_json = serde_json::to_string(script).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "(function(){{ var __src = {}; try {{ var __fn; try {{ __fn = new Function('return (' + __src + ')'); }} catch(_s) {{ __fn = new Function(__src); }} var __r = __fn(); return {{ ok: true, result: __r === undefined ? null : __r }}; }} catch(e) {{ return {{ ok: false, error: String(e && e.message ? e.message : e) }}; }} }})()",
        src_json
    )
}

/// Validates that `plugin_id` is an enabled non-core plugin declaring `embedded_webview.enabled == true`.
pub fn validate_embedded_webview_plugin(data_dir: &Path, plugin_id: &str) -> Result<String, String> {
    let tid = plugin_id.trim();
    if !is_valid_plugin_id(tid) {
        return Err(format!("非法的插件 ID 或保留核心引擎: {}", plugin_id));
    }
    let tools = orlo_core::mcp::load_tools_merged(data_dir);
    let cfg = tools
        .get(tid)
        .and_then(|v| v.as_object())
        .ok_or_else(|| format!("未找到插件: {}", tid))?;
    if !cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err(format!("插件 '{}' 未启用，无法使用内置 WebView2 浏览器", tid));
    }
    let enabled_ew = cfg
        .get("embedded_webview")
        .and_then(|v| v.as_object())
        .map(|o| o.get("enabled").and_then(|b| b.as_bool()).unwrap_or(true))
        .unwrap_or(false);
    if !enabled_ew {
        return Err(format!("插件 '{}' 未声明启用的 embedded_webview 能力", tid));
    }
    Ok(tid.to_string())
}

/// `(mtime, len)` of `registry/tools.json` and `registry/local.overrides.json`.
type RegistryStamp = [Option<(SystemTime, u64)>; 2];

fn registry_stamp(data_dir: &Path) -> RegistryStamp {
    let reg = data_dir.join("registry");
    let stat = |name: &str| {
        std::fs::metadata(reg.join(name))
            .ok()
            .and_then(|m| Some((m.modified().ok()?, m.len())))
    };
    [stat("tools.json"), stat("local.overrides.json")]
}

/// Caches `validate_embedded_webview_plugin` results so per-frame commands (`sync_bounds`)
/// avoid disk reads + JSON parsing. Results are invalidated when registry mtimes/sizes change
/// (checked at most once per `PLUGIN_VALIDATION_TTL`).
#[derive(Default)]
struct PluginValidationCache {
    checked_at: Option<Instant>,
    stamp: Option<RegistryStamp>,
    results: HashMap<String, Result<String, String>>,
}

impl PluginValidationCache {
    fn validate(&mut self, data_dir: &Path, plugin_id: &str, now: Instant) -> Result<String, String> {
        let fresh = self
            .checked_at
            .map(|t| now.saturating_duration_since(t) < PLUGIN_VALIDATION_TTL)
            .unwrap_or(false);
        if !fresh {
            let stamp = registry_stamp(data_dir);
            if self.stamp.as_ref() != Some(&stamp) {
                self.results.clear();
                self.stamp = Some(stamp);
            }
            self.checked_at = Some(now);
        }
        let key = plugin_id.trim().to_string();
        if let Some(r) = self.results.get(&key) {
            return r.clone();
        }
        let r = validate_embedded_webview_plugin(data_dir, plugin_id);
        if self.results.len() >= 32 {
            self.results.clear();
        }
        self.results.insert(key, r.clone());
        r
    }
}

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
async fn shield_release_and_sync(refs: ShieldRefs, app: AppHandle, label: String, release_js: String) {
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
struct ShieldPassGuard {
    refs: ShieldRefs,
    app: AppHandle,
    label: String,
    release_js: String,
    armed: bool,
}

impl ShieldPassGuard {
    async fn release(mut self) {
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
    app: AppHandle,
    data_dir: PathBuf,
    self_server_port: Option<u16>,
    inner: Mutex<EmbeddedInner>,
    /// Page helper rendered with the per-session lock token.
    init_script: String,
    /// JSON string literal of the per-session lock token (never exposed via state/events).
    lock_token_json: String,
    shield_refs: ShieldRefs,
    plugin_cache: Mutex<PluginValidationCache>,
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
    fn lock_inner(&self) -> MutexGuard<'_, EmbeddedInner> {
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

    fn emit_event(&self, kind: &str, tab_id: Option<&str>) {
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

    fn emit_host_panel_event(
        &self,
        kind: &str,
        reveal: bool,
        force: bool,
        reason: &str,
        tab_id: Option<&str>,
    ) {
        let status = self.status_snapshot();
        let _ = self.app.emit(
            EMBEDDED_EVENT_NAME,
            json!({
                "kind": kind,
                "reveal": reveal,
                "force": force,
                "reason": reason,
                "tab_id": tab_id,
                "status": status,
            }),
        );
    }

    pub fn set_panel_visibility_from_host(
        &self,
        visible: bool,
        tab_id: Option<&str>,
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
            );
            Ok(json!({
                "ok": true,
                "visible": true,
                "panel_action": "show",
                "status": st,
            }))
        } else {
            self.hide_all_internal();
            self.emit_host_panel_event("ai_hide", false, true, "explicit_hide", None);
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
            let s = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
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

    fn current_slot_css_size(&self) -> (f64, f64) {
        let Some((_, _, scale, _)) = main_owner_client_metrics(&self.app) else {
            return (0.0, 0.0);
        };
        let safe_s = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
        let last_rect = self.lock_inner().last_rect;
        if let Some(r) = last_rect {
            if let Some(((_, _, pw, ph), _)) = self.compute_physical_bounds(r) {
                return ((pw as f64) / safe_s, (ph as f64) / safe_s);
            }
        }
        (0.0, 0.0)
    }

    fn apply_visibility_and_bounds(&self) {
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
            let all: Vec<String> = g.tabs.iter().map(|t| t.label.clone()).collect();
            (
                active_id,
                active_lbl,
                all,
                g.last_rect,
                g.visible,
                g.viewport.clone(),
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
            slot_dims = Some((slot_css_w.round().max(1.0) as u32, slot_css_h.round().max(1.0) as u32));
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
            && prev_zoom.map(|z| (z - target_zoom).abs() > 0.005).unwrap_or(target_zoom != 1.0);

        {
            let mut g = self.lock_inner();
            if let Some((sw, sh)) = slot_dims {
                g.viewport.slot_width = Some(sw);
                g.viewport.slot_height = Some(sh);
            }
            if active_tab_id.is_some() {
                g.viewport.effective_zoom = target_zoom;
                if need_zoom_update {
                    if let Some(ref tid) = active_tab_id {
                        if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == *tid) {
                            tab.last_applied_zoom = Some(target_zoom);
                        }
                    }
                }
            }
            g.last_applied_active = active_label.clone();
            g.last_applied_bounds = if can_show { next_phys_bounds } else { None };
            g.last_applied_visible = can_show;
        }

        // Fast path: active tab and visibility unchanged — only update active WebView2 bounds
        // when physical coordinates actually changed (avoids per-frame show/hide churn across tabs).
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
                let ov = g
                    .tabs
                    .iter()
                    .find(|t| t.tab_id == tab_id)
                    .and_then(|t| t.measured_overflow_width);
                (g.resize_probe_gen == gen, g.viewport.clone(), ov)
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
        if self.lock_inner().tabs.is_empty() {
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

    pub fn sync_bounds(&self, rect: Option<LogicalRect>, visible: bool) -> EmbeddedWebviewState {
        self.sync_bounds_with_seq(rect, visible, None)
    }

    pub fn sync_bounds_with_seq(
        &self,
        rect: Option<LogicalRect>,
        visible: bool,
        seq: Option<u64>,
    ) -> EmbeddedWebviewState {
        let prev_slot_w = {
            let mut g = self.lock_inner();
            if let Some(s) = seq {
                if s < g.last_bounds_seq {
                    return self.status_snapshot();
                }
                g.last_bounds_seq = s;
            }
            let prev = g.viewport.slot_width;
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
                if g.viewport.mode == "auto" && g.viewport.auto_fit {
                    let cur_w = g.viewport.slot_width;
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

        // Reuse-existing check and new-tab reservation happen atomically under ONE lock, so
        // concurrent `new_tab == false` callers never create duplicate tabs, and page-load events
        // fired while the WebView2 is being created always find their TabRecord.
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

        let init_rect = if rect.is_none() && self.lock_inner().last_rect.is_none() {
            let r = self.default_rect_for_owner();
            self.lock_inner().last_rect = Some(r);
            r
        } else {
            init_rect
        };
        self.emit_event("tabs_changed", Some(&tab_id));
        if let Err(e) = self
            .create_tab_webview(&tab_id, &label, &target_space, &safe_url, init_rect)
            .await
        {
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
            // Closed concurrently while the WebView2 was being created: dispose the orphan.
            if let Some(wv) = self.app.get_webview(&label) {
                let _ = wv.close();
            }
            return Err(BrowserErrorCode::TabNotFound.err("标签页在创建过程中已被关闭"));
        }

        #[cfg(target_os = "windows")]
        self.install_history_listener(&tab_id, &label);
        self.reassert_lock_state(&tab_id).await;
        self.apply_visibility_and_bounds();
        self.emit_event("tabs_changed", Some(&tab_id));
        Ok(self.status_snapshot())
    }

    /// Waits until a reserved tab's WebView2 exists (or fails fast if the tab was rolled back).
    async fn wait_for_webview(&self, tab_id: &str, label: &str, timeout: Duration) -> Result<(), String> {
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
                return Err(BrowserErrorCode::NotReady.err("标签页 WebView 仍在创建中，请稍后重试"));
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
                // Never spawn native popup windows: validated http(s) targets open as a managed
                // tab in the opener's Space (activated); everything else is denied.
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
                let Some(mgr) = weak_load.upgrade() else { return };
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
        self.emit_event("page_load", Some(tab_id));
        if finished {
            let mgr = Arc::clone(self);
            let tid = tab_id.to_string();
            tauri::async_runtime::spawn(async move {
                mgr.refresh_tab_metadata(&tid).await;
                mgr.reassert_lock_state(&tid).await;
                let vp = mgr.lock_inner().viewport.clone();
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
            self.emit_event("download", Some(tab_id));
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

    /// `ICoreWebView2::HistoryChanged` (fires for cross-document AND same-document navigations).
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
            self.emit_event("history_changed", Some(tab_id));
        }
        // Same-document navigations (pushState / hash) never fire page_load: refresh url/title.
        let mgr = Arc::clone(self);
        let tid = tab_id.to_string();
        tauri::async_runtime::spawn(async move {
            mgr.refresh_tab_metadata(&tid).await;
            mgr.emit_event("history_changed", Some(&tid));
        });
    }

    /// Host-side enforcement of the input lock (and any in-flight AI pass-through) after page
    /// loads / tab creation, so a fresh document can never stay unlocked while the host is locked.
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

    /// Increments the per-webview pass-through refcount; enables the page pass-through (and
    /// re-asserts the lock) only on the 0 -> 1 transition.
    async fn acquire_shield_passthrough(&self, wv: &tauri::Webview) -> ShieldPassGuard {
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
                Some(tid) => Err(BrowserErrorCode::TabNotFound.err(format!("未找到标签页: {}", tid))),
                None => Err(BrowserErrorCode::TabNotFound
                    .err("当前没有已打开的内置浏览器标签页，请先打开标签页")),
            },
        }
    }

    /// Resolves a tab (explicit id or active) to its live child WebView2.
    fn webview_for(&self, tab_id: Option<&str>) -> Result<(String, tauri::Webview), String> {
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
                // Fragment-only (same-document) navigations never fire a page-load event in
                // WebView2, so don't flag them as loading or the spinner would stick forever.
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
                    // Errors with `invalid_input` when CanGoBack / CanGoForward is false.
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
        // Never read stale metadata synchronously: page_load / HistoryChanged events refresh the
        // tab authoritatively. A short settle delay lets same-document history updates land.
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

    async fn exec_script_raw(
        &self,
        wv: &tauri::Webview,
        script: &str,
    ) -> Result<Value, String> {
        exec_script_on(wv, script).await
    }

    async fn call_cdp_raw(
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
            .exec_script_raw(&wv, "window.__wf_emb ? window.__wf_emb.getMeta() : { url: location.href, title: document.title || '', console_error_count: 0 }")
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
                // While a navigation is in flight, page_load owns url/title (the script may
                // still be answering from the outgoing document).
                if !tab.loading {
                    if let Some(u) = m.get("url").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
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

    async fn show_som_marks(&self, wv: &tauri::Webview, marks: &[Value]) {
        let arr = serde_json::to_string(marks).unwrap_or_else(|_| "[]".to_string());
        let js = format!(
            "window.__wf_emb && window.__wf_emb.showSomMarks({}, {})",
            arr, self.lock_token_json
        );
        let _ = self.exec_script_raw(wv, &js).await;
    }

    async fn hide_som_marks(&self, wv: &tauri::Webview) {
        let js = format!(
            "window.__wf_emb && window.__wf_emb.hideSomMarks({})",
            self.lock_token_json
        );
        let _ = self.exec_script_raw(wv, &js).await;
    }

    fn build_som_marks(elements: &[Value]) -> (Vec<Value>, Vec<Value>) {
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
        let script = format!("window.__wf_emb ? window.__wf_emb.snapshot({}) : null", mc);
        let res = self.exec_script_raw(&wv, &script).await?;
        let mut obj = res
            .as_object()
            .cloned()
            .ok_or_else(|| {
                BrowserErrorCode::NotReady.err("页面快照脚本未就绪（请稍候页面加载完成后重试）")
            })?;
        {
            let mut g = self.lock_inner();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.tab_id == tid) {
                tab.ax_refs.clear();
                if let Some(ec) = obj.get("console_error_count").and_then(|v| v.as_u64()) {
                    tab.console_error_count = ec as u32;
                }
                if let Some(t) = obj.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    tab.title = t.to_string();
                }
                if let Some(u) = obj.get("url").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    tab.url = u.to_string();
                }
            }
        }

        let include_ax = req.include_ax_tree.unwrap_or(true);
        let mut ax_added = 0usize;
        if include_ax {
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
                let mut extra_els = Vec::new();
                let mut new_ax_refs = Vec::new();
                for node in ax_nodes {
                    if ax_added >= 24 {
                        break;
                    }
                    let key = (
                        node.role.to_ascii_lowercase(),
                        node.name.trim().to_ascii_lowercase(),
                    );
                    if !key.1.is_empty() && seen_keys.contains(&key) {
                        continue;
                    }
                    let Ok(bm) = self
                        .call_cdp_raw(
                            &wv,
                            "DOM.getBoxModel",
                            json!({ "backendNodeId": node.backend_node_id }),
                        )
                        .await
                    else {
                        continue;
                    };
                    let quad_opt = bm
                        .get("model")
                        .and_then(|m| m.get("border").or_else(|| m.get("content")))
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|n| n.as_f64()).collect::<Vec<_>>());
                    let Some((left, top, width, height)) =
                        quad_opt.as_deref().and_then(quad_to_rect)
                    else {
                        continue;
                    };
                    ax_added += 1;
                    let ref_id = format!("@a{}", ax_added);
                    if !key.1.is_empty() {
                        seen_keys.insert(key);
                    }
                    new_ax_refs.push((ref_id.clone(), node.backend_node_id));
                    extra_els.push(json!({
                        "ref": ref_id,
                        "source": "ax_tree",
                        "role": node.role,
                        "text": node.name,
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
        obj.insert("include_ax_tree".to_string(), json!(include_ax));
        obj.insert("ax_elements_added".to_string(), json!(ax_added));
        obj.insert("tab_id".to_string(), json!(tid));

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
                let _ = self
                    .call_cdp_raw(
                        wv,
                        "DOM.scrollIntoViewIfNeeded",
                        json!({ "backendNodeId": backend_node_id }),
                    )
                    .await;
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
            let ref_json = serde_json::to_string(&target_ref).unwrap_or_else(|_| "null".to_string());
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
                    let rect = Self::rect_from_target_info(&info);
                    self.show_ai_cursor_visual(wv, Some(x), Some(y), "输入", true, rect)
                        .await;
                    tokio::time::sleep(Duration::from_millis(45)).await;
                    self.dispatch_cdp_click(wv, x, y, false).await?;
                } else {
                    self.show_ai_cursor_visual(wv, None, None, "输入", false, None)
                        .await;
                }
                if action == "fill" && (step.target_ref.is_some() || step.selector.is_some()) {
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
                    self.show_ai_cursor_visual(wv, None, None, &format!("按键 {}", key), false, None)
                        .await;
                }
                let (vk, code, text_val) = map_key_to_cdp(key);
                // Puppeteer semantics: `keyDown` (with text) produces a char/input event,
                // `rawKeyDown` is for non-printable keys only.
                let mut down = json!({
                    "type": if text_val.is_some() { "keyDown" } else { "rawKeyDown" },
                    "key": key,
                    "code": code,
                    "windowsVirtualKeyCode": vk,
                    "nativeVirtualKeyCode": vk,
                });
                if let Some(t) = text_val {
                    down["text"] = json!(t);
                    down["unmodifiedText"] = json!(t);
                }
                let _ = self.call_cdp_raw(wv, "Input.dispatchKeyEvent", down).await?;
                let _ = self
                    .call_cdp_raw(
                        wv,
                        "Input.dispatchKeyEvent",
                        json!({
                            "type": "keyUp",
                            "key": key,
                            "code": code,
                            "windowsVirtualKeyCode": vk,
                            "nativeVirtualKeyCode": vk,
                        }),
                    )
                    .await?;
                Ok(json!({ "ok": true, "tab_id": tid, "action": "press", "key": key }))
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
                let ref_json = serde_json::to_string(&step.target_ref)
                    .unwrap_or_else(|_| "null".to_string());
                let sel_json = serde_json::to_string(&step.selector)
                    .unwrap_or_else(|_| "null".to_string());
                let val_json = serde_json::to_string(&step.text.as_deref().unwrap_or(""))
                    .unwrap_or_else(|_| "\"\"".to_string());
                let js = format!(
                    "window.__wf_emb ? window.__wf_emb.selectOption({}, {}, {}) : {{ ok: false, error: 'helper missing' }}",
                    ref_json, sel_json, val_json
                );
                let out = self.exec_script_raw(wv, &js).await?;
                Ok(json!({ "ok": out.get("ok").and_then(|v| v.as_bool()).unwrap_or(false), "tab_id": tid, "action": "select", "detail": out }))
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
                let ref_json = serde_json::to_string(&step.target_ref)
                    .unwrap_or_else(|_| "null".to_string());
                let sel_json = serde_json::to_string(&step.selector)
                    .unwrap_or_else(|_| "null".to_string());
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
                        let observed_idle = net.get("idle_ms").and_then(|v| v.as_u64()).unwrap_or(0);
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
            other => Err(BrowserErrorCode::InvalidInput.err(format!("不支持的浏览器动作: {}", other))),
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
                return Err(BrowserErrorCode::InvalidInput.err("请提供 action 或非空 actions 数组"));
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

        // Refcounted pass-through held ONCE across single or batch actions so overlapping AI
        // actions never re-enable the shield early and release cleanly on every exit path.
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
                        match self.act_single(&tid, &wv, step).await {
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
                    self.act_single(&tid, &wv, &step).await.map_err(|e| {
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

    pub async fn eval(&self, tab_id: Option<&str>, script: &str) -> Result<Value, String> {
        let trimmed = script.trim();
        if trimmed.is_empty() {
            return Err(BrowserErrorCode::InvalidInput.err("script 不能为空"));
        }
        let (tid, wv) = self.webview_for(tab_id)?;
        let wrapped = build_eval_wrapper_script(trimmed);
        let val = self.exec_script_raw(&wv, &wrapped).await?;
        let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        if !ok {
            let err_msg = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("JS 执行失败（脚本语法错误、运行时异常或受页面 CSP 限制）");
            return Err(BrowserErrorCode::ScriptError.err(err_msg));
        }
        Ok(json!({
            "ok": true,
            "tab_id": tid,
            "result": val.get("result").cloned().unwrap_or(Value::Null),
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

    async fn apply_viewport_to_webview(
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

    async fn probe_and_auto_fit_tab(self: &Arc<Self>, tab_id: &str, reset_zoom_first: bool) {
        let (should_run, slot_w) = {
            let g = self.lock_inner();
            let run = g.viewport.mode == "auto" && g.viewport.auto_fit;
            (run, g.viewport.slot_width.unwrap_or(0) as f64)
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
            let pz = g
                .tabs
                .iter()
                .find(|t| t.tab_id == tab_id)
                .and_then(|t| t.last_applied_zoom)
                .unwrap_or(1.0);
            (g.viewport.mode == "auto" && g.viewport.auto_fit, pz)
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
            }
            if g.active_tab_id.as_deref() == Some(tab_id) {
                g.viewport.effective_zoom = next_zoom;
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
            let mut vp = g.viewport.clone();
            if is_reset {
                vp.mode = "auto".to_string();
                vp.width = None;
                vp.height = None;
                vp.mobile = false;
                vp.device_scale_factor = 1.0;
                if let Some(af) = req.auto_fit {
                    vp.auto_fit = af;
                } else {
                    vp.auto_fit = true;
                }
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
            g.viewport = vp.clone();
            let tid = req
                .tab_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| g.active_tab_id.clone());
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
                        if next_vp.mode == "auto" && !next_vp.auto_fit {
                            tab.measured_overflow_width = None;
                        }
                    }
                    g.viewport.effective_zoom = z;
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

    async fn capture_and_save_png(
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

        // Ensure visible child WebView2 bounds are freshly synced and hide transient AI cursor
        self.apply_visibility_and_bounds();
        self.hide_ai_cursor_visual(wv).await;

        let (prev_vp, is_visible, prev_zoom) = {
            let g = self.lock_inner();
            let pz = g
                .tabs
                .iter()
                .find(|t| t.tab_id == tid)
                .and_then(|t| t.last_applied_zoom)
                .unwrap_or(g.viewport.effective_zoom);
            (g.viewport.clone(), g.visible, pz)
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
                let dpr = req.device_scale_factor.unwrap_or(prev_vp.device_scale_factor);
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

            // Unconditionally restore prior viewport & zoom after offscreen capture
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
                        .ok_or_else(|| "截图失败：CapturePreview 与 CDP Page.captureScreenshot 均未返回图片数据".to_string())?;
                    decode_base64(b64)?
                }
            }
        };

        let (width, height) = parse_png_dimensions(&bytes)
            .filter(|(w, h)| *w > 0 && *h > 0)
            .ok_or_else(|| "截图返回的 PNG 数据格式无效或尺寸为空".to_string())?;

        let cap_dir = self.data_dir.join("runs").join("browser_captures");
        std::fs::create_dir_all(&cap_dir)
            .map_err(|e| format!("创建截图目录失败: {}", e))?;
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
            );
            serde_json::to_value(st).map_err(|e| e.to_string())
        })
    }

    fn snapshot(&self, req: BrowserSnapshotReq) -> BrowserFuture<'_> {
        Box::pin(async move { EmbeddedWebviewManager::snapshot(self, req).await })
    }

    fn act(&self, req: BrowserActReq) -> BrowserFuture<'_> {
        let explicit_reveal = req.reveal;
        Box::pin(async move {
            let val = EmbeddedWebviewManager::act(self, req).await?;
            if explicit_reveal != Some(false) {
                self.emit_host_panel_event(
                    "ai_reveal",
                    true,
                    explicit_reveal == Some(true),
                    "act",
                    val.get("tab_id").and_then(|v| v.as_str()),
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
            EmbeddedWebviewManager::set_panel_visibility_from_host(self, visible, tid.as_deref())
        })
    }
}

pub fn resync_current_bounds(app: &AppHandle) {
    if let Some(mgr) = app.try_state::<Arc<EmbeddedWebviewManager>>() {
        mgr.resync_current_bounds();
    }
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

fn map_key_to_cdp(key: &str) -> (i32, String, Option<String>) {
    let named = |vk: i32, code: &str, text: Option<&str>| {
        (vk, code.to_string(), text.map(|t| t.to_string()))
    };
    match key {
        "Enter" => named(13, "Enter", Some("\r")),
        "Tab" => named(9, "Tab", None),
        "Escape" | "Esc" => named(27, "Escape", None),
        "Backspace" => named(8, "Backspace", None),
        "Delete" => named(46, "Delete", None),
        "ArrowUp" => named(38, "ArrowUp", None),
        "ArrowDown" => named(40, "ArrowDown", None),
        "ArrowLeft" => named(37, "ArrowLeft", None),
        "ArrowRight" => named(39, "ArrowRight", None),
        "Home" => named(36, "Home", None),
        "End" => named(35, "End", None),
        "PageUp" => named(33, "PageUp", None),
        "PageDown" => named(34, "PageDown", None),
        " " | "Space" => named(32, "Space", Some(" ")),
        _ => {
            let mut chars = key.chars();
            match (chars.next(), chars.next()) {
                // Single printable character: Windows VK codes for A-Z / 0-9 are the
                // uppercase ASCII values (lowercase 'a' = 97 would be VK_NUMPAD1).
                (Some(c), None) if c.is_ascii_alphabetic() => (
                    c.to_ascii_uppercase() as i32,
                    format!("Key{}", c.to_ascii_uppercase()),
                    Some(c.to_string()),
                ),
                (Some(c), None) if c.is_ascii_digit() => {
                    (c as i32, format!("Digit{}", c), Some(c.to_string()))
                }
                (Some(c), None) if !c.is_control() => (0, String::new(), Some(c.to_string())),
                _ => (0, String::new(), None),
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod com {
    use orlo_core::embedded_browser::BrowserErrorCode;
    use serde_json::Value;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, CapturePreviewCompletedHandler,
        ExecuteScriptCompletedHandler, HistoryChangedEventHandler,
    };
    use windows::core::{IUnknown, BOOL, HSTRING, PCWSTR};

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
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::{
        CreateStreamOnHGlobal, GetHGlobalFromStream,
    };
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG};
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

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
}

#[cfg(test)]
mod tests {
    use super::*;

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
        // Must JSON-escape quotes and newlines so the outer IIFE never suffers a compile-time SyntaxError
        assert!(!multi_wrap.contains('\n'));
        assert!(multi_wrap.contains(r#"\"a\\nb\";\nreturn x.length + 'ok';"#));
        // Also verify is_valid_plugin_id gate used by embedded_webview_hide_all
        assert!(is_valid_plugin_id("sample-browser"));
        assert!(!is_valid_plugin_id("orlo-runtime"));
        assert!(!is_valid_plugin_id("../evil"));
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
        // Fully inside, 1.5x DPI
        assert_eq!(
            compute_embedded_physical_rect(lr(100.0, 50.0, 400.0, 300.0), 1920, 1080, 1.5),
            Some((150, 75, 600, 450))
        );
        // Overflowing right/bottom edges shrinks width/height (not just clamping x/y)
        assert_eq!(
            compute_embedded_physical_rect(lr(900.0, 500.0, 400.0, 300.0), 1000, 700, 1.0),
            Some((900, 500, 100, 200))
        );
        // Negative origin (scrolled partially off the top-left) is intersected too
        assert_eq!(
            compute_embedded_physical_rect(lr(-50.0, -20.0, 300.0, 200.0), 1000, 700, 1.0),
            Some((0, 0, 250, 180))
        );
        // Small panels are NOT inflated to a forced 120px minimum
        assert_eq!(
            compute_embedded_physical_rect(lr(10.0, 10.0, 60.0, 50.0), 1000, 700, 1.0),
            Some((10, 10, 60, 50))
        );
        // Visible intersection < 40px in either dimension => hidden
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
        // Viewport-derived scale (CSS viewport 1000x700 mapped onto 2000x1400 client)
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
        // Geometry must never go through page-patchable instance methods
        assert!(!script.contains("el.getBoundingClientRect()"));
        assert!(!script.contains("document.querySelectorAll("));
        assert!(script.contains("getNetworkState"));
        assert!(script.contains("showSomMarks"));
        assert!(script.contains("hideSomMarks"));
        assert!(script.contains("shadowRoot"));
        assert!(script.contains("data-wf-emb-ui"));
        assert_eq!(INIT_SCRIPT_TEMPLATE.matches(LOCK_TOKEN_PLACEHOLDER).count(), 1);
    }

    #[test]
    fn download_records_track_seq_and_state_transitions() {
        let dir = std::env::temp_dir().join(format!(
            "ade_emb_dl_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let mut inner = EmbeddedInner::new_with_discovered_spaces(&dir);
        assert!(inner.snapshot_state().last_download.is_none());
        let dest = PathBuf::from("C:/Users/me/Downloads/report.pdf");
        inner.record_download_requested("tab_1", "https://example.com/files/report.pdf", &dest, 10);
        let d1 = inner.snapshot_state().last_download.unwrap();
        assert_eq!((d1.seq, d1.state.as_str(), d1.file_name.as_str()), (1, "started", "report.pdf"));
        inner.record_download_finished(
            "tab_1",
            "https://example.com/files/report.pdf",
            Some(dest.as_path()),
            true,
            20,
        );
        let d2 = inner.snapshot_state().last_download.unwrap();
        assert_eq!((d2.seq, d2.state.as_str(), d2.ts), (1, "finished", 20));
        // Unmatched finish (no prior start) gets a fresh seq and URL-derived file name
        inner.record_download_finished("tab_2", "https://example.com/a/b/data.csv?x=1", None, false, 30);
        let d3 = inner.snapshot_state().last_download.unwrap();
        assert_eq!((d3.seq, d3.state.as_str(), d3.file_name.as_str()), (2, "failed", "data.csv"));
        let json = serde_json::to_value(inner.snapshot_state()).unwrap();
        assert_eq!(json["last_download"]["seq"], json!(2));
        assert_eq!(json["last_download"]["state"], json!("failed"));
        assert_eq!(download_file_name(None, "https://example.com/"), "download");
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
        // Registry changes (size differs) are invisible within the TTL...
        write(false);
        assert!(cache.validate(&dir, "sample-browser", t0 + Duration::from_millis(100)).is_ok());
        // ...and picked up once the TTL expires and the stamp differs.
        assert!(cache
            .validate(&dir, "sample-browser", t0 + PLUGIN_VALIDATION_TTL + Duration::from_millis(10))
            .is_err());
        assert!(cache.validate(&dir, "../evil", t0).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn map_key_to_cdp_uses_windows_virtual_key_codes() {
        assert_eq!(map_key_to_cdp("Enter"), (13, "Enter".to_string(), Some("\r".to_string())));
        assert_eq!(map_key_to_cdp("a"), (65, "KeyA".to_string(), Some("a".to_string())));
        assert_eq!(map_key_to_cdp("Z"), (90, "KeyZ".to_string(), Some("Z".to_string())));
        assert_eq!(map_key_to_cdp("7"), (55, "Digit7".to_string(), Some("7".to_string())));
        assert_eq!(map_key_to_cdp("Escape").0, 27);
        assert_eq!(map_key_to_cdp("Tab").2, None);
        assert_eq!(map_key_to_cdp("F13"), (0, String::new(), None));
    }
}
