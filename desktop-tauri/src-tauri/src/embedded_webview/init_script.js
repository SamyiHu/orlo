(function(){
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
  var MAX_NET_LOGS = 80;
  var logs = [];
  var netLogs = [];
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
  function scrollNearestIfNeeded(el) {
    try {
      var r = viewportRectOf(el);
      var vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 800;
      var vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 600;
      if (r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && (r.left + r.width) <= vw && (r.top + r.height) <= vh) {
        return;
      }
    } catch (_) {}
    try { R_apply(P_siv, el, [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }]); } catch (_) {
      try { R_apply(P_siv, el, [{ block: 'nearest', inline: 'nearest' }]); } catch (__) {
        try { R_apply(P_siv, el, []); } catch (___) {}
      }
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

  function isTextContentType(ct) {
    var low = String(ct || '').toLowerCase();
    if (!low) return false;
    if (low.indexOf('text/event-stream') >= 0) return false;
    return low.indexOf('json') >= 0
      || low.indexOf('text/') >= 0
      || low.indexOf('xml') >= 0
      || low.indexOf('javascript') >= 0
      || low.indexOf('x-www-form-urlencoded') >= 0;
  }

  function pushNetLog(entry) {
    netLogs[netLogs.length] = entry;
    if (netLogs.length > MAX_NET_LOGS) netLogs.splice(0, netLogs.length - MAX_NET_LOGS);
    return entry;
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
      var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      var sse = isSseFetch(input, init);
      var startedAt = Date.now();
      var rid = trackNetStart(sse);
      return origFetch.apply(this, arguments).then(function(resp) {
        trackNetEnd(rid);
        var ct = '';
        try { ct = resp && resp.headers ? String(resp.headers.get('content-type') || '') : ''; } catch (_) {}
        var entry = pushNetLog({
          kind: 'fetch',
          method: method,
          url: String(resp && resp.url ? resp.url : reqUrl).slice(0, 500),
          status: resp ? Number(resp.status || 0) : 0,
          ok: !!(resp && resp.ok),
          duration_ms: Math.max(0, Date.now() - startedAt),
          content_type: ct.slice(0, 120),
          ts: Date.now()
        });
        if (!sse && resp && typeof resp.clone === 'function' && isTextContentType(ct)) {
          try {
            resp.clone().text().then(function(bodyText) {
              if (typeof bodyText === 'string' && bodyText.length > 0) {
                entry.response_excerpt = bodyText.slice(0, 600);
              }
            }).catch(function() {});
          } catch (_) {}
        }
        if (resp && !resp.ok && resp.status >= 400) {
          pushLog('network', 'HTTP ' + resp.status + ' ' + resp.statusText + ' — ' + reqUrl, 'fetch', { status: resp.status, url: reqUrl });
        }
        return resp;
      }, function(err) {
        trackNetEnd(rid);
        pushNetLog({
          kind: 'fetch',
          method: method,
          url: String(reqUrl).slice(0, 500),
          status: 0,
          ok: false,
          duration_ms: Math.max(0, Date.now() - startedAt),
          error: safeStr(err).slice(0, 240),
          ts: Date.now()
        });
        pushLog('network', 'Fetch failed: ' + safeStr(err) + ' — ' + reqUrl, 'fetch', { url: reqUrl });
        throw err;
      });
    };
  }

  if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      this.__wf_m = String(method || 'GET').toUpperCase();
      this.__wf_u = String(url || '');
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function() {
      var self = this;
      var startedAt = Date.now();
      var rid = trackNetStart(false);
      on(self, 'loadend', function() {
        trackNetEnd(rid);
        var ct = '';
        try { ct = String(self.getResponseHeader('content-type') || ''); } catch (_) {}
        var excerpt = '';
        try {
          if ((!self.responseType || self.responseType === 'text') && isTextContentType(ct) && typeof self.responseText === 'string') {
            excerpt = self.responseText.slice(0, 600);
          }
        } catch (_) {}
        var status = Number(self.status || 0);
        var netEntry = {
          kind: 'xhr',
          method: self.__wf_m || 'GET',
          url: String(self.responseURL || self.__wf_u || '').slice(0, 500),
          status: status,
          ok: status >= 200 && status < 300,
          duration_ms: Math.max(0, Date.now() - startedAt),
          content_type: ct.slice(0, 120),
          ts: Date.now()
        };
        if (excerpt) netEntry.response_excerpt = excerpt;
        pushNetLog(netEntry);
        if (status === 0 || status >= 400) {
          pushLog('network', 'XHR ' + (self.__wf_m || 'GET') + ' ' + status + ' — ' + (self.__wf_u || ''), 'xhr', { status: status, url: String(self.__wf_u || '') });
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

  function getNetworkLogs(clear) {
    var out = { entries: netLogs.slice(), count: netLogs.length };
    if (clear) { netLogs.length = 0; }
    return out;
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
    var joined = parts.join(' > ');
    return joined.length <= 96 ? joined : '';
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
    return String(lbl).slice(0, 80);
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

  function snapshot(maxChars, maxElements, viewportOnly) {
    var limit = Math.max(500, Math.min(24000, Number(maxChars) || 8000));
    var elemLimit = Math.max(10, Math.min(240, Number(maxElements) || 60));
    var onlyVp = !!viewportOnly;
    var scanCap = Math.max(320, elemLimit);
    var vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 800;
    var vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 600;
    refClear();
    var q = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="switch"],[contenteditable="true"],[contenteditable=""],[tabindex]:not([tabindex="-1"]),[onclick],label[for]';
    var candidates = [];
    var seen = new Set();

    function collectRoot(root, inShadow, inIframe, depth) {
      if (!root || depth > 5 || candidates.length >= scanCap) return;
      var nodes = [];
      try { nodes = R_apply(P_qsa, root, [q]); } catch (_) {}
      for (var i = 0; i < nodes.length && candidates.length < scanCap; i++) {
        var el = nodes[i];
        if (!el || R_apply(S_has, seen, [el])) continue;
        R_apply(S_add, seen, [el]);
        if (!isVisible(el)) continue;
        if (isOwnUi(el)) continue;
        var r = viewportRectOf(el);
        var inVp = (r.left + r.width > 0 && r.top + r.height > 0 && r.left < vw && r.top < vh);
        var nearVp = (!inVp && r.top >= -vh * 0.5 && r.top < vh * 1.8 && r.left + r.width > -vw * 0.5 && r.left < vw * 1.5);
        var tier = inVp ? 0 : (nearVp ? 1 : 2);
        candidates[candidates.length] = {
          el: el,
          inShadow: inShadow,
          inIframe: inIframe,
          r: r,
          tier: tier,
          order: candidates.length
        };
      }
      if (candidates.length >= scanCap || depth >= 5) return;
      var all = [];
      try { all = R_apply(P_qsa, root, ['*']); } catch (_) {}
      var scanMax = Math.min(all.length, 8000);
      for (var j = 0; j < scanMax && candidates.length < scanCap; j++) {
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
    var pool = onlyVp ? candidates.filter(function(c) { return c.tier === 0; }) : candidates;
    var totalDom = pool.length;
    pool.sort(function(a, b) { return (a.tier - b.tier) || (a.order - b.order); });
    var kept = pool.slice(0, elemLimit);
    var elements = [];
    var inVpCount = 0;
    for (var k = 0; k < kept.length; k++) {
      var c = kept[k];
      var refId = '@e' + (k + 1);
      refSet(refId, c.el);
      if (c.tier === 0) inVpCount++;
      var item = {
        ref: refId,
        role: roleOf(c.el),
        tag: lowerTag(c.el),
        text: accessibleText(c.el),
        selector: (c.inShadow || c.inIframe) ? '' : uniqueSelector(c.el),
        rect: {
          x: Math.round(c.r.left),
          y: Math.round(c.r.top),
          width: Math.round(c.r.width),
          height: Math.round(c.r.height)
        }
      };
      if (c.inShadow) item.in_shadow = true;
      if (c.inIframe) item.in_iframe = true;
      elements[elements.length] = item;
    }
    var rawText = (document.body && document.body.innerText) ? document.body.innerText : '';
    var cleaned = rawText.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (cleaned.length > limit) cleaned = cleaned.slice(0, limit) + '\n...[truncated]';
    return {
      url: location.href,
      title: document.title || '',
      text: cleaned,
      elements: elements,
      total_elements: totalDom,
      returned_elements: elements.length,
      max_elements: elemLimit,
      viewport_only: onlyVp,
      in_viewport_elements: inVpCount,
      elements_truncated: totalDom > elements.length,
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
    scrollNearestIfNeeded(el);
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
    getNetworkLogs: getNetworkLogs,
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
})();
