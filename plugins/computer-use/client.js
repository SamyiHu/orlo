// Orlo Built-In Tier 4 Plugin: Desktop Computer-Use Studio (桌面协同操控)
// 100% declarative & spec-compliant:
// - Consumes React via host __ModuleLoader__ (zero bundled React)
// - Uses scoped relative fetch("/computer-use/*") auto-rewritten with Bearer auth by DshPluginHost
// - Zero native <select>, zero thick border-left stripes, zero hardcoded business hex colors
// - Registers "main" (Dock / Inline / Workbench launcher), "split_pane", and "floating" slots
(function () {
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== "function") {
    return;
  }

  window.__ModuleLoader__.load({
    id: "computer-use",
    factory: function (require) {
      const React = require("react");
      const { useCallback, useEffect, useMemo, useRef, useState } = React;
      const h = React.createElement;

      const STYLE_TEXT = `
        .cu-root {
          --cu-bg: var(--dsw-alias-bg-base, var(--bg-canvas));
          --cu-surface: var(--dsw-alias-bg-layer-1, var(--surface-card, var(--bg-panel)));
          --cu-popover: var(--surface-popover, var(--bg-elevated, var(--cu-surface)));
          --cu-rail: var(--surface-rail, color-mix(in srgb, var(--cu-surface) 88%, var(--cu-bg)));
          --cu-input: var(--bg-input, color-mix(in srgb, var(--cu-bg) 75%, var(--cu-surface)));
          --cu-text: var(--dsw-alias-label-primary, var(--text));
          --cu-text-2: var(--text-secondary, color-mix(in srgb, var(--cu-text) 78%, var(--cu-surface)));
          --cu-muted: var(--text-muted, color-mix(in srgb, var(--cu-text) 56%, var(--cu-surface)));
          --cu-border: var(--border, color-mix(in srgb, var(--cu-text) 13%, var(--cu-surface)));
          --cu-border-strong: var(--border-strong, color-mix(in srgb, var(--cu-text) 24%, var(--cu-surface)));
          --cu-hover: var(--surface-hover, color-mix(in srgb, var(--cu-text) 7%, var(--cu-surface)));
          --cu-accent: var(--accent);
          --cu-emerald: var(--emerald);
          --cu-amber: var(--amber);
          --cu-danger: var(--danger);
          --cu-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
          --cu-r-card: var(--radius-card, 12px);
          --cu-r-ctrl: var(--radius-control, 8px);
          --cu-r-pill: var(--radius-pill, 999px);

          container: cu-pane / inline-size;
          height: 100%;
          width: 100%;
          display: flex;
          flex-direction: column;
          min-height: 0;
          background: transparent;
          color: var(--cu-text);
          font-size: 12.5px;
          box-sizing: border-box;
        }
        .cu-root * { box-sizing: border-box; }

        /* Compact Mini / Inline / Dock Launcher */
        .cu-mini {
          padding: 12px 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          overflow: auto;
        }
        .ade-plugin-dsh-slot .cu-root.cu-mini {
          height: auto;
          padding: 10px 12px;
          overflow: visible;
        }
        .cu-card {
          padding: 12px 14px;
          border-radius: var(--cu-r-card);
          border: 1px solid var(--cu-border);
          background: var(--cu-surface);
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .ade-plugin-dsh-slot .cu-root.cu-mini .cu-card {
          padding: 0;
          border: none;
          background: transparent;
        }
        .cu-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          min-width: 0;
        }
        .cu-head-left {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }
        .cu-title {
          margin: 0;
          font-size: 13.5px;
          font-weight: 650;
          color: var(--cu-text);
          text-wrap: balance;
        }
        .cu-desc {
          margin: 0;
          font-size: 12px;
          line-height: 1.45;
          color: var(--cu-muted);
        }

        /* Status Dot & Non-Wrapping Pills */
        .cu-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          flex-shrink: 0;
          background: var(--cu-muted);
        }
        .cu-dot.ok { background: var(--cu-emerald); }
        .cu-dot.warn { background: var(--cu-amber); }
        .cu-dot.danger { background: var(--cu-danger); }

        .cu-pill {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          padding: 3px 8px;
          border-radius: var(--cu-r-pill);
          border: 1px solid var(--cu-border);
          background: var(--cu-rail);
          color: var(--cu-text-2);
          font-size: 11px;
          font-weight: 500;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .cu-pill.ok {
          border-color: color-mix(in srgb, var(--cu-emerald) 38%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-emerald) 12%, var(--cu-surface));
          color: var(--cu-emerald);
        }
        .cu-pill.warn {
          border-color: color-mix(in srgb, var(--cu-amber) 42%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-amber) 13%, var(--cu-surface));
          color: var(--cu-amber);
        }
        .cu-pill.danger {
          border-color: color-mix(in srgb, var(--cu-danger) 45%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-danger) 14%, var(--cu-surface));
          color: var(--cu-danger);
        }
        .cu-pill.mono {
          font-family: var(--cu-mono);
          font-size: 10.5px;
        }

        .cu-btn-row {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .cu-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          height: 28px;
          padding: 0 10px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid var(--cu-border);
          background: var(--cu-surface);
          color: var(--cu-text);
          font-size: 12px;
          font-weight: 500;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
          cursor: pointer;
          transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
        }
        .cu-btn:hover:not(:disabled) {
          background: var(--cu-hover);
          border-color: var(--cu-border-strong);
        }
        .cu-btn:disabled {
          opacity: 0.54;
          cursor: not-allowed;
        }
        .cu-btn.sm {
          height: 25px;
          padding: 0 8px;
          font-size: 11.5px;
        }
        .cu-btn.active {
          border-color: color-mix(in srgb, var(--cu-accent) 48%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-accent) 14%, var(--cu-surface));
          color: var(--cu-accent);
        }
        .cu-btn.danger-outline {
          border-color: color-mix(in srgb, var(--cu-danger) 44%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-danger) 10%, var(--cu-surface));
          color: var(--cu-danger);
        }
        .cu-btn.danger-solid {
          border-color: var(--cu-danger);
          background: var(--cu-danger);
          color: #ffffff;
        }

        /* Split-Pane / Floating Full Studio Layout */
        .cu-topbar {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 8px 10px;
          border-bottom: 1px solid var(--cu-border);
          background: color-mix(in srgb, var(--cu-surface) 92%, transparent);
          flex-wrap: wrap;
          position: relative;
          z-index: 4;
        }
        .cu-win-picker-wrap {
          position: relative;
          flex: 1 1 180px;
          min-width: 140px;
        }
        .cu-win-trigger {
          width: 100%;
          height: 28px;
          padding: 0 9px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid var(--cu-border);
          background: var(--cu-input);
          color: var(--cu-text);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          cursor: pointer;
          text-align: left;
          min-width: 0;
        }
        .cu-win-trigger:hover {
          border-color: var(--cu-border-strong);
        }
        .cu-win-trigger-label {
          display: flex;
          align-items: center;
          gap: 6px;
          min-width: 0;
          flex: 1;
        }
        .cu-ellipsis {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        /* Custom Popover Menu (Zero Native <select>) */
        .cu-popover {
          position: absolute;
          top: calc(100% + 5px);
          left: 0;
          min-width: min(260px, calc(100cqi - 20px));
          max-width: min(400px, calc(100cqi - 20px));
          max-height: 310px;
          display: flex;
          flex-direction: column;
          border-radius: var(--cu-r-card);
          border: 1px solid var(--cu-border-strong);
          background: var(--cu-popover);
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
          z-index: 40;
          overflow: hidden;
        }
        .cu-popover-head {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 8px;
          border-bottom: 1px solid var(--cu-border);
        }
        .cu-search-input {
          flex: 1;
          min-width: 0;
          height: 26px;
          padding: 0 8px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid var(--cu-border);
          background: var(--cu-input);
          color: var(--cu-text);
          font-size: 12px;
          outline: none;
        }
        .cu-search-input:focus {
          border-color: var(--cu-accent);
        }
        .cu-popover-list {
          overflow-y: auto;
          scrollbar-gutter: stable;
          padding: 4px;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .cu-popover-item {
          width: 100%;
          padding: 7px 8px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid transparent;
          background: transparent;
          color: var(--cu-text);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          cursor: pointer;
          text-align: left;
        }
        .cu-popover-item:hover {
          background: var(--cu-hover);
        }
        .cu-popover-item.is-selected {
          border-color: color-mix(in srgb, var(--cu-accent) 40%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-accent) 12%, var(--cu-popover));
        }
        .cu-popover-item-main {
          min-width: 0;
          flex: 1;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .cu-popover-item-title {
          font-size: 12px;
          font-weight: 550;
          color: var(--cu-text);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .cu-popover-item-meta {
          font-family: var(--cu-mono);
          font-size: 10.5px;
          color: var(--cu-muted);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        /* Telemetry Strip (Hairline-divided tabular-nums) */
        .cu-telemetry {
          display: flex;
          align-items: center;
          gap: 0;
          border-bottom: 1px solid var(--cu-border);
          background: color-mix(in srgb, var(--cu-rail) 65%, transparent);
          font-variant-numeric: tabular-nums;
          overflow-x: auto;
          flex-shrink: 0;
        }
        .cu-metric {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 5px 10px;
          border-right: 1px solid var(--cu-border);
          font-size: 11px;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .cu-metric:last-child { border-right: none; }
        .cu-metric-k { color: var(--cu-muted); }
        .cu-metric-v {
          font-family: var(--cu-mono);
          color: var(--cu-text);
          font-weight: 550;
        }

        /* Segmented Tabs Bar */
        .cu-tabs-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 6px 10px;
          border-bottom: 1px solid var(--cu-border);
          flex-shrink: 0;
          flex-wrap: wrap;
        }
        .cu-tabs {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 2px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid var(--cu-border);
          background: var(--cu-rail);
        }
        .cu-tab {
          height: 24px;
          padding: 0 9px;
          border-radius: calc(var(--cu-r-ctrl) - 2px);
          border: none;
          background: transparent;
          color: var(--cu-muted);
          font-size: 11.5px;
          font-weight: 550;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
          cursor: pointer;
        }
        .cu-tab:hover { color: var(--cu-text); }
        .cu-tab.active {
          background: var(--cu-surface);
          color: var(--cu-text);
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
        }

        /* Main Scrollable Body */
        .cu-body {
          flex: 1;
          min-height: 0;
          display: flex;
          flex-direction: column;
          overflow: hidden;
        }
        .cu-scroll {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          scrollbar-gutter: stable;
          padding: 10px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }

        /* Preview Stage + Interactive Crosshair / ROI Selection */
        .cu-stage-wrap {
          position: relative;
          border-radius: var(--cu-r-card);
          border: 1px solid var(--cu-border);
          background: color-mix(in srgb, var(--cu-bg) 82%, var(--cu-surface));
          overflow: hidden;
          display: flex;
          align-items: center;
          justify-content: center;
          min-height: 220px;
          user-select: none;
        }
        .cu-stage-inner {
          position: relative;
          display: inline-block;
          max-width: 100%;
          line-height: 0;
          cursor: crosshair;
        }
        .cu-stage-img {
          display: block;
          max-width: 100%;
          max-height: 440px;
          height: auto;
          object-fit: contain;
        }
        .cu-roi-box {
          position: absolute;
          border: 1.5px dashed var(--cu-accent);
          background: color-mix(in srgb, var(--cu-accent) 16%, transparent);
          pointer-events: none;
        }
        .cu-pick-pin {
          position: absolute;
          width: 14px;
          height: 14px;
          margin-left: -7px;
          margin-top: -7px;
          border-radius: 50%;
          border: 2px solid var(--cu-danger);
          background: color-mix(in srgb, var(--cu-danger) 24%, transparent);
          pointer-events: none;
        }

        .cu-inspector {
          padding: 9px 11px;
          border-radius: var(--cu-r-card);
          border: 1px solid var(--cu-border);
          background: var(--cu-surface);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .cu-inspector-info {
          min-width: 0;
          flex: 1 1 200px;
          display: flex;
          flex-direction: column;
          gap: 3px;
        }

        /* Control Tree Rows */
        .cu-filter-bar {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .cu-node-row {
          padding: 7px 9px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid var(--cu-border);
          background: var(--cu-surface);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          content-visibility: auto;
          contain-intrinsic-size: 46px;
        }
        .cu-node-row:hover {
          border-color: var(--cu-border-strong);
          background: var(--cu-hover);
        }
        .cu-node-main {
          min-width: 0;
          flex: 1;
          display: flex;
          flex-direction: column;
          gap: 3px;
        }
        .cu-node-line1 {
          display: flex;
          align-items: center;
          gap: 6px;
          min-width: 0;
        }
        .cu-node-name {
          font-size: 12px;
          font-weight: 550;
          color: var(--cu-text);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .cu-node-meta {
          font-family: var(--cu-mono);
          font-size: 10.5px;
          color: var(--cu-muted);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        /* Log Reader Panel */
        .cu-log-pre {
          margin: 0;
          flex: 1;
          min-height: 200px;
          max-height: 440px;
          overflow: auto;
          padding: 10px 12px;
          border-radius: var(--cu-r-card);
          border: 1px solid var(--cu-border);
          background: var(--bg-code, var(--cu-input));
          color: var(--cu-text);
          font-family: var(--cu-mono);
          font-size: 11.5px;
          line-height: 1.5;
          white-space: pre-wrap;
          word-break: break-word;
          user-select: text;
        }

        /* Inline Alert Banner (Uniform 1px border, zero thick left stripe) */
        .cu-banner {
          padding: 8px 10px;
          border-radius: var(--cu-r-ctrl);
          border: 1px solid var(--cu-border);
          background: var(--cu-surface);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 12px;
          flex-wrap: wrap;
        }
        .cu-banner.warn {
          border-color: color-mix(in srgb, var(--cu-amber) 45%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-amber) 11%, var(--cu-surface));
          color: var(--cu-text);
        }
        .cu-banner.danger {
          border-color: color-mix(in srgb, var(--cu-danger) 48%, var(--cu-border));
          background: color-mix(in srgb, var(--cu-danger) 12%, var(--cu-surface));
          color: var(--cu-text);
        }

        /* Empty State */
        .cu-empty {
          padding: 26px 16px;
          text-align: center;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 8px;
          color: var(--cu-muted);
        }
        .cu-empty h3 {
          margin: 0;
          font-size: 13.5px;
          font-weight: 600;
          color: var(--cu-text);
          text-wrap: balance;
        }
        .cu-empty p {
          margin: 0;
          max-width: 340px;
          font-size: 12px;
          line-height: 1.5;
        }

        @container cu-pane (max-width: 440px) {
          .cu-topbar { padding: 7px 8px; }
          .cu-metric { padding: 4px 8px; }
          .cu-scroll { padding: 8px; }
        }
      `;

      async function cuOp(action, extra) {
        const resp = await fetch("/computer-use/op", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.assign({ action }, extra || {})),
        });
        const rawText = await resp.text().catch(() => "");
        let data = null;
        try {
          data = rawText ? JSON.parse(rawText) : null;
        } catch (_) {
          data = null;
        }
        if (!data || typeof data !== "object") {
          const ct = resp.headers.get("content-type") || "unknown";
          const snippet = rawText.trim().slice(0, 100);
          return {
            ok: false,
            http_status: resp.status,
            error: `接口未返回有效 JSON（HTTP ${resp.status}, ${ct}${snippet ? `: ${snippet}` : ""}）`,
          };
        }
        if (!resp.ok && data.ok !== false) {
          return Object.assign({ ok: false, http_status: resp.status }, data);
        }
        return data;
      }

      function useCaptureBlobUrl(filename) {
        const [blobUrl, setBlobUrl] = useState("");
        useEffect(() => {
          let cancelled = false;
          let created = "";
          if (!filename) {
            setBlobUrl("");
            return undefined;
          }
          fetch(`/computer-use/captures/${encodeURIComponent(filename)}`, { cache: "no-store" })
            .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
            .then((blob) => {
              if (cancelled) return;
              created = URL.createObjectURL(blob);
              setBlobUrl(created);
            })
            .catch(() => {
              if (!cancelled) setBlobUrl("");
            });
          return () => {
            cancelled = true;
            if (created) URL.revokeObjectURL(created);
          };
        }, [filename]);
        return blobUrl;
      }

      function findDeepestNodeAt(nodes, nx, ny) {
        if (!Array.isArray(nodes) || !nodes.length) return null;
        let best = null;
        let bestArea = Infinity;
        for (const n of nodes) {
          const r = n.rect_norm;
          if (!Array.isArray(r) || r.length < 4) continue;
          const [x, y, w, h] = r;
          if (w <= 0 || h <= 0) continue;
          if (nx >= x && nx <= x + w && ny >= y && ny <= y + h) {
            const area = w * h;
            if (area <= bestArea) {
              bestArea = area;
              best = n;
            }
          }
        }
        return best;
      }

      return {
        apply(ctx) {
          ctx.effect(() => {
            const style = document.createElement("style");
            style.setAttribute("data-wf-plugin-style", "computer-use");
            style.textContent = STYLE_TEXT;
            document.head.appendChild(style);
            return () => style.remove();
          });

          const workbench = ctx.get("workbench");
          const splitPane = ctx.get("splitPane");

          function notifyToast(msg, tone) {
            if (workbench && typeof workbench.showToast === "function") {
              workbench.showToast(msg, tone || "info");
            }
          }

          function injectRefToChat(label, content) {
            if (workbench && typeof workbench.appendComposerContext === "function") {
              workbench.appendComposerContext({
                id: `cu_${Date.now()}`,
                label,
                content,
              });
              notifyToast(`已引用到对话：${label}`, "success");
            } else if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(content).catch(() => {});
              notifyToast("已复制到剪贴板", "info");
            }
          }

          function useIsEnglish() {
            const read = () =>
              typeof document !== "undefined" &&
              String(document.documentElement.lang || "").toLowerCase().startsWith("en");
            const [isEn, setIsEn] = useState(read);
            useEffect(() => {
              if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
              const obs = new MutationObserver(() => setIsEn(read()));
              obs.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
              return () => obs.disconnect();
            }, []);
            return isEn;
          }

          // ================================================================
          // Compact Launcher ("main" slot: Dock popover / Inline chat card)
          // ================================================================
          function ComputerUseLauncher() {
            const isEn = useIsEnglish();
            const L = (zh, en) => (isEn ? en : zh);
            const [status, setStatus] = useState(null);
            const [busy, setBusy] = useState(false);
            const [err, setErr] = useState("");

            const refreshStatus = useCallback(async () => {
              setBusy(true);
              setErr("");
              try {
                const res = await cuOp("status");
                if (res && res.ok) {
                  setStatus(res);
                } else {
                  setErr(res?.error || "获取桌面操控状态失败");
                }
              } catch (e) {
                setErr(e?.message || "连接桌面引擎失败");
              } finally {
                setBusy(false);
              }
            }, []);

            useEffect(() => {
              void refreshStatus();
            }, [refreshStatus]);

            const bound = status?.bound || null;
            const stopped = Boolean(status?.emergency_stopped);

            const toggleStop = async () => {
              setBusy(true);
              try {
                const res = await cuOp("emergency_stop", { stopped: !stopped });
                if (res && res.ok) {
                  setStatus((prev) => Object.assign({}, prev || {}, { emergency_stopped: res.emergency_stopped }));
                  notifyToast(
                    res.emergency_stopped ? "已触发桌面操控急停" : "已恢复桌面操控",
                    res.emergency_stopped ? "warning" : "success"
                  );
                }
              } finally {
                setBusy(false);
              }
            };

            return h(
              "div",
              { className: "cu-root cu-mini", "data-testid": "computer-use-launcher" },
              h(
                "div",
                { className: "cu-card" },
                h(
                  "div",
                  { className: "cu-head" },
                  h(
                    "div",
                    { className: "cu-head-left" },
                    h("span", {
                      className: `cu-dot ${stopped ? "danger" : bound ? "ok" : ""}`,
                    }),
                    h("h3", { className: "cu-title" }, L("桌面协同操控", "Desktop Computer Use"))
                  ),
                  h(
                    "span",
                    { className: `cu-pill ${stopped ? "danger" : bound ? "ok" : ""}` },
                    stopped ? L("已急停", "Stopped") : bound ? L("已绑定窗口", "Bound") : L("待绑定", "Unbound")
                  )
                ),
                h(
                  "p",
                  { className: "cu-desc cu-ellipsis", title: bound ? `${bound.process_name} — ${bound.title}` : undefined },
                  bound
                    ? `${bound.process_name} · ${bound.title}`
                    : L(
                        "绑定任意桌面应用窗口后，AI 将通过 UIA 语义树、文本直读与局部标尺图高效协作。",
                        "Bind any desktop window to collaborate via UIA semantic trees, zero-OCR text reads, and ROI captures."
                      )
                ),
                err ? h("div", { className: "cu-banner danger" }, err) : null,
                h(
                  "div",
                  { className: "cu-btn-row" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "btn btn-sm btn-primary",
                      "data-testid": "cu-open-split-btn",
                      onClick: () => splitPane && splitPane.open && splitPane.open(),
                    },
                    L("打开桌面操控台", "Open Computer Use")
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `cu-btn sm ${stopped ? "danger-solid" : "danger-outline"}`,
                      disabled: busy,
                      onClick: toggleStop,
                    },
                    stopped ? L("恢复操控", "Resume") : L("急停 (Ctrl+Alt+Esc)", "E-Stop (Ctrl+Alt+Esc)")
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "cu-btn sm",
                      disabled: busy,
                      onClick: refreshStatus,
                    },
                    busy ? L("刷新中…", "Refreshing…") : L("刷新", "Refresh")
                  )
                )
              )
            );
          }

          // ================================================================
          // Full Studio Panel ("split_pane" & "floating" slots)
          // ================================================================
          function ComputerUseWorkspace() {
            const isEn = useIsEnglish();
            const L = (zh, en) => (isEn ? en : zh);
            const [status, setStatus] = useState(null);
            const [windows, setWindows] = useState([]);
            const [winMenuOpen, setWinMenuOpen] = useState(false);
            const [winQuery, setWinQuery] = useState("");
            const [tab, setTab] = useState("preview"); // preview | controls | log
            const [nodes, setNodes] = useState([]);
            const [dialogs, setDialogs] = useState([]);
            const [capture, setCapture] = useState(null);
            const [somOn, setSomOn] = useState(true);
            const [gridOn, setGridOn] = useState(false);
            const [busy, setBusy] = useState("");
            const [error, setError] = useState("");
            const [highRiskConfirm, setHighRiskConfirm] = useState(null);

            const [pickedPt, setPickedPt] = useState(null);
            const [dragRect, setDragRect] = useState(null);
            const dragStartRef = useRef(null);
            const imgRef = useRef(null);
            const pickerWrapRef = useRef(null);

            const [roleFilter, setRoleFilter] = useState("all");
            const [nodeSearch, setNodeSearch] = useState("");
            const [quickInput, setQuickInput] = useState("");

            const [logTargetRef, setLogTargetRef] = useState("");
            const [logMenuOpen, setLogMenuOpen] = useState(false);
            const [logTailLines, setLogTailLines] = useState(120);
            const [logResult, setLogResult] = useState(null);
            const logPickerWrapRef = useRef(null);

            const blobUrl = useCaptureBlobUrl(capture?.filename || "");

            const bound = status?.bound || null;
            const stopped = Boolean(status?.emergency_stopped);

            useEffect(() => {
              if (!splitPane || typeof splitPane.setHeaderBadge !== "function") return;
              if (stopped) {
                splitPane.setHeaderBadge(L("已急停", "E-Stop"));
              } else if (bound?.process_name) {
                splitPane.setHeaderBadge(bound.process_name);
              } else {
                splitPane.setHeaderBadge(null);
              }
            }, [stopped, bound?.process_name]);

            useEffect(() => {
              const onKey = (ev) => {
                if (ev.key === "Escape") {
                  if (winMenuOpen || logMenuOpen) {
                    ev.stopPropagation();
                    setWinMenuOpen(false);
                    setLogMenuOpen(false);
                  }
                }
              };
              const onDown = (ev) => {
                if (winMenuOpen && pickerWrapRef.current && !pickerWrapRef.current.contains(ev.target)) {
                  setWinMenuOpen(false);
                }
                if (logMenuOpen && logPickerWrapRef.current && !logPickerWrapRef.current.contains(ev.target)) {
                  setLogMenuOpen(false);
                }
              };
              document.addEventListener("keydown", onKey, true);
              document.addEventListener("mousedown", onDown);
              return () => {
                document.removeEventListener("keydown", onKey, true);
                document.removeEventListener("mousedown", onDown);
              };
            }, [winMenuOpen, logMenuOpen]);

            const refreshStatusAndWindows = useCallback(async () => {
              setBusy("sync");
              setError("");
              try {
                const [st, ws] = await Promise.all([
                  cuOp("status"),
                  cuOp("windows", { include_minimized: true }),
                ]);
                if (st && st.ok) setStatus(st);
                if (ws && ws.ok && Array.isArray(ws.windows)) {
                  setWindows(ws.windows);
                } else if (ws && !ws.ok && ws.error) {
                  setError(ws.error);
                }
              } catch (e) {
                setError(e?.message || "无法连接桌面操控服务");
              } finally {
                setBusy("");
              }
            }, []);

            useEffect(() => {
              void refreshStatusAndWindows();
            }, [refreshStatusAndWindows]);

            const runSnapshot = useCallback(
              async (opts) => {
                setBusy("snapshot");
                setError("");
                setHighRiskConfirm(null);
                try {
                  const wantSom = opts && opts.som !== undefined ? opts.som : somOn;
                  const wantGrid = opts && opts.grid !== undefined ? opts.grid : gridOn;
                  const res = await cuOp("snapshot", { som: wantSom, grid: wantGrid, max_nodes: 220 });
                  if (res && res.ok) {
                    setNodes(Array.isArray(res.nodes) ? res.nodes : []);
                    setDialogs(Array.isArray(res.active_dialogs) ? res.active_dialogs : []);
                    if (res.window) {
                      setStatus((prev) => Object.assign({}, prev || {}, { bound: res.window, emergency_stopped: res.emergency_stopped }));
                    }
                    if (res.screenshot && res.screenshot.filename) {
                      setCapture(res.screenshot);
                    }
                  } else {
                    setError(res?.error || "抓取 UIA 快照失败");
                  }
                } catch (e) {
                  setError(e?.message || "抓取 UIA 快照异常");
                } finally {
                  setBusy("");
                }
              },
              [somOn, gridOn]
            );

            const runScreenshot = useCallback(
              async (cropNorm, forceGrid) => {
                setBusy("screenshot");
                setError("");
                try {
                  if (!cropNorm && nodes.length === 0) {
                    const snapRes = await cuOp("snapshot", { som: false, grid: false, max_nodes: 220 });
                    if (snapRes && snapRes.ok && Array.isArray(snapRes.nodes)) {
                      setNodes(snapRes.nodes);
                      setDialogs(Array.isArray(snapRes.active_dialogs) ? snapRes.active_dialogs : []);
                    }
                  }
                  const res = await cuOp("screenshot", {
                    crop_norm: cropNorm || null,
                    som: somOn,
                    grid: forceGrid !== undefined ? forceGrid : gridOn,
                    show_last_action: true,
                    max_dim: 1280,
                  });
                  if (res && res.ok && res.filename) {
                    setCapture(res);
                  } else {
                    setError(res?.error || "单窗口截图失败");
                  }
                } catch (e) {
                  setError(e?.message || "单窗口截图异常");
                } finally {
                  setBusy("");
                }
              },
              [somOn, gridOn, nodes.length]
            );

            const bindWindow = async (win) => {
              setWinMenuOpen(false);
              setBusy("bind");
              setError("");
              setPickedPt(null);
              setCapture(null);
              setLogResult(null);
              try {
                const res = await cuOp("bind", { hwnd: win.hwnd, window_id: win.window_id });
                if (res && res.ok) {
                  setStatus((prev) => Object.assign({}, prev || {}, { bound: res.bound, emergency_stopped: res.emergency_stopped }));
                  notifyToast(`已绑定窗口：${win.process_name}`, "success");
                  await runSnapshot({ som: somOn, grid: gridOn });
                } else {
                  setError(res?.error || "绑定窗口失败");
                }
              } finally {
                setBusy("");
              }
            };

            const unbindWindow = async () => {
              setWinMenuOpen(false);
              setBusy("unbind");
              try {
                await cuOp("unbind");
                setStatus((prev) => Object.assign({}, prev || {}, { bound: null }));
                setNodes([]);
                setDialogs([]);
                setCapture(null);
                setPickedPt(null);
                setLogResult(null);
              } finally {
                setBusy("");
              }
            };

            const toggleEmergencyStop = async () => {
              setBusy("stop");
              try {
                const res = await cuOp("emergency_stop", { stopped: !stopped });
                if (res && res.ok) {
                  setStatus((prev) => Object.assign({}, prev || {}, { emergency_stopped: res.emergency_stopped }));
                  notifyToast(
                    res.emergency_stopped ? "已触发全局急停，所有桌面动作将立即中止" : "已解除急停",
                    res.emergency_stopped ? "warning" : "success"
                  );
                }
              } finally {
                setBusy("");
              }
            };

            const executeDirectAct = async (payload, toastText) => {
              setBusy("act");
              setError("");
              try {
                const res = await cuOp("act", {
                  payload: Object.assign({ snapshot_after: true }, payload),
                });
                if (res && res.ok) {
                  if (res.snapshot && Array.isArray(res.snapshot.nodes)) {
                    setNodes(res.snapshot.nodes);
                    setDialogs(Array.isArray(res.snapshot.active_dialogs) ? res.snapshot.active_dialogs : []);
                  }
                  if (toastText) notifyToast(toastText, "success");
                  setTimeout(() => {
                    void runScreenshot(capture?.crop_norm || null);
                  }, 180);
                } else if (res && res.code === "high_risk_confirmation_required" && res.target) {
                  setHighRiskConfirm(res.target);
                  setError(res.error || "命中高危控件，需要二次确认");
                } else {
                  setError(res?.error || "桌面操控执行失败");
                }
              } finally {
                setBusy("");
              }
            };

            const triggerControl = async (node, confirmHighRisk) => {
              if (!node) return;
              if (node.high_risk && !confirmHighRisk) {
                setHighRiskConfirm(node);
                return;
              }
              setHighRiskConfirm(null);
              await executeDirectAct(
                {
                  action: "invoke",
                  target_ref: node.ref_id,
                  confirm_high_risk: Boolean(confirmHighRisk),
                },
                `已触发 ${node.ref_id} (${node.name || node.role})`
              );
            };

            const readLogText = async (overrideRef) => {
              setBusy("read_text");
              setError("");
              try {
                const tref = overrideRef !== undefined ? overrideRef : logTargetRef;
                const res = await cuOp("read_text", {
                  target_ref: tref || null,
                  tail_lines: logTailLines,
                  max_chars: 16000,
                });
                if (res && res.ok) {
                  setLogResult(res);
                  if (res.target_ref) setLogTargetRef(res.target_ref);
                } else {
                  setError(res?.error || "读取控件文本失败");
                }
              } finally {
                setBusy("");
              }
            };

            const mapClientEventToNorm = (ev) => {
              const el = imgRef.current;
              if (!el) return null;
              const rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) return null;
              const rx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
              const ry = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
              const crop = capture?.crop_norm;
              const ox = crop ? crop[0] : 0;
              const oy = crop ? crop[1] : 0;
              const sw = crop ? crop[2] : 1000;
              const sh = crop ? crop[3] : 1000;
              return {
                rx,
                ry,
                nx: Math.round(ox + rx * sw),
                ny: Math.round(oy + ry * sh),
              };
            };

            const onStageMouseDown = (ev) => {
              if (ev.button !== 0) return;
              const pt = mapClientEventToNorm(ev);
              if (!pt) return;
              dragStartRef.current = pt;
              setDragRect(null);
            };

            const onStageMouseMove = (ev) => {
              if (!dragStartRef.current) return;
              const pt = mapClientEventToNorm(ev);
              if (!pt) return;
              const s = dragStartRef.current;
              const dist = Math.hypot(pt.rx - s.rx, pt.ry - s.ry);
              if (dist > 0.025) {
                setDragRect({
                  x0: Math.min(s.rx, pt.rx),
                  y0: Math.min(s.ry, pt.ry),
                  x1: Math.max(s.rx, pt.rx),
                  y1: Math.max(s.ry, pt.ry),
                  nx0: Math.min(s.nx, pt.nx),
                  ny0: Math.min(s.ny, pt.ny),
                  nx1: Math.max(s.nx, pt.nx),
                  ny1: Math.max(s.ny, pt.ny),
                });
              }
            };

            const onStageMouseUp = (ev) => {
              if (!dragStartRef.current) return;
              const pt = mapClientEventToNorm(ev);
              const activeDrag = dragRect;
              dragStartRef.current = null;
              setDragRect(null);
              if (activeDrag && activeDrag.nx1 - activeDrag.nx0 >= 25 && activeDrag.ny1 - activeDrag.ny0 >= 25) {
                void runScreenshot(
                  [
                    activeDrag.nx0,
                    activeDrag.ny0,
                    activeDrag.nx1 - activeDrag.nx0,
                    activeDrag.ny1 - activeDrag.ny0,
                  ],
                  true
                );
                return;
              }
              if (pt) {
                const hit = findDeepestNodeAt(nodes, pt.nx, pt.ny);
                setPickedPt({ rx: pt.rx, ry: pt.ry, nx: pt.nx, ny: pt.ny, node: hit });
              }
            };

            const filteredWindows = useMemo(() => {
              const q = winQuery.trim().toLowerCase();
              if (!q) return windows;
              return windows.filter(
                (w) =>
                  (w.title || "").toLowerCase().includes(q) ||
                  (w.process_name || "").toLowerCase().includes(q)
              );
            }, [windows, winQuery]);

            const filteredNodes = useMemo(() => {
              const q = nodeSearch.trim().toLowerCase();
              return nodes.filter((n) => {
                if (
                  roleFilter === "button" &&
                  !["button", "splitbutton", "hyperlink", "group", "custom", "text", "toolbar"].includes(n.role)
                )
                  return false;
                if (roleFilter === "input" && !["edit", "document", "spinner", "slider"].includes(n.role)) return false;
                if (
                  roleFilter === "menu" &&
                  !["combobox", "menuitem", "menubar", "tabitem", "listitem", "treeitem", "checkbox", "radiobutton", "headeritem"].includes(n.role)
                )
                  return false;
                if (roleFilter === "risk" && !n.high_risk) return false;
                if (!q) return true;
                return (
                  (n.ref_id || "").toLowerCase().includes(q) ||
                  (n.name || "").toLowerCase().includes(q) ||
                  (n.role || "").toLowerCase().includes(q) ||
                  (n.automation_id || "").toLowerCase().includes(q)
                );
              });
            }, [nodes, roleFilter, nodeSearch]);

            const readableNodes = useMemo(
              () => nodes.filter((n) => !n.is_password && ["document", "edit", "statusbar", "listitem", "text"].includes(n.role)),
              [nodes]
            );

            const highRiskCount = useMemo(() => nodes.filter((n) => Boolean(n.high_risk)).length, [nodes]);

            return h(
              "div",
              { className: "cu-root", "data-testid": "computer-use-workspace" },
              // 1. Top Control Bar
              h(
                "div",
                { className: "cu-topbar" },
                h(
                  "div",
                  { className: "cu-win-picker-wrap", ref: pickerWrapRef },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "cu-win-trigger",
                      "data-testid": "cu-window-picker-btn",
                      "aria-expanded": winMenuOpen,
                      onClick: () => {
                        const next = !winMenuOpen;
                        setWinMenuOpen(next);
                        if (next) void refreshStatusAndWindows();
                      },
                    },
                    h(
                      "span",
                      { className: "cu-win-trigger-label" },
                      h("span", { className: `cu-dot ${stopped ? "danger" : bound ? "ok" : ""}` }),
                      h(
                        "span",
                        {
                          className: "cu-ellipsis",
                          title: bound ? `${bound.process_name} — ${bound.title}` : L("选择要绑定的目标桌面窗口", "Select target desktop window"),
                        },
                        bound ? `${bound.process_name} · ${bound.title}` : L("选择目标桌面窗口…", "Select target window…")
                      )
                    ),
                    h("span", { style: { fontSize: "10px", opacity: 0.65, flexShrink: 0 } }, winMenuOpen ? "▲" : "▼")
                  ),
                  winMenuOpen
                    ? h(
                        "div",
                        { className: "cu-popover", "data-testid": "cu-window-popover", role: "listbox" },
                        h(
                          "div",
                          { className: "cu-popover-head" },
                          h("input", {
                            type: "text",
                            className: "cu-search-input",
                            placeholder: L("筛选进程名或窗口标题…", "Filter process or title…"),
                            value: winQuery,
                            onChange: (e) => setWinQuery(e.target.value),
                            autoFocus: true,
                          }),
                          h(
                            "button",
                            {
                              type: "button",
                              className: "cu-btn sm",
                              onClick: refreshStatusAndWindows,
                            },
                            L("刷新", "Refresh")
                          ),
                          bound
                            ? h(
                                "button",
                                {
                                  type: "button",
                                  className: "cu-btn sm",
                                  onClick: unbindWindow,
                                },
                                L("解绑", "Unbind")
                              )
                            : null
                        ),
                        h(
                          "div",
                          { className: "cu-popover-list" },
                          filteredWindows.length === 0
                            ? h(
                                "div",
                                { style: { padding: "14px 10px", textAlign: "center", color: "var(--cu-muted)", fontSize: "12px" } },
                                L("未找到可绑定的桌面窗口（已自动排除本应用与系统安全窗口）", "No bindable windows found (Orlo and OS security windows are excluded)")
                              )
                            : filteredWindows.map((w) =>
                                h(
                                  "button",
                                  {
                                    key: w.window_id,
                                    type: "button",
                                    className: `cu-popover-item ${bound && bound.hwnd === w.hwnd ? "is-selected" : ""}`,
                                    onClick: () => bindWindow(w),
                                  },
                                  h(
                                    "div",
                                    { className: "cu-popover-item-main" },
                                    h("div", { className: "cu-popover-item-title", title: w.title }, w.title || L("(无标题)", "(Untitled)")),
                                    h(
                                      "div",
                                      { className: "cu-popover-item-meta" },
                                      `${w.process_name || "unknown"} · ${w.rect_phys?.[2] || 0}×${w.rect_phys?.[3] || 0} @ ${w.dpi || 96}dpi`
                                    )
                                  ),
                                  w.is_minimized ? h("span", { className: "cu-pill" }, L("最小化", "Minimized")) : null,
                                  bound && bound.hwnd === w.hwnd ? h("span", { className: "cu-pill ok" }, L("已绑定", "Bound")) : null
                                )
                              )
                        )
                      )
                    : null
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "cu-btn sm",
                    "data-testid": "cu-snapshot-btn",
                    disabled: !bound || Boolean(busy),
                    onClick: () => runSnapshot({ som: somOn, grid: gridOn }),
                  },
                  busy === "snapshot" ? L("抓取中…", "Capturing…") : L("抓取快照", "Snapshot")
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: `cu-btn sm ${somOn ? "active" : ""}`,
                    title: L("在截图上叠加 @uN 控件编号框", "Overlay @uN control markers on screenshot"),
                    onClick: () => setSomOn((v) => !v),
                  },
                  "SoM"
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: `cu-btn sm ${gridOn ? "active" : ""}`,
                    title: L("在截图上叠加 0..1000 归一化坐标标尺网格", "Overlay 0..1000 normalized coordinate grid"),
                    onClick: () => setGridOn((v) => !v),
                  },
                  L("网格", "Grid")
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: `cu-btn sm ${stopped ? "danger-solid" : "danger-outline"}`,
                    "data-testid": "cu-emergency-stop-btn",
                    title: L("全局急停开关（快捷键 Ctrl+Alt+Esc）", "Global emergency stop (Ctrl+Alt+Esc)"),
                    onClick: toggleEmergencyStop,
                  },
                  stopped ? L("已急停 · 恢复", "Stopped · Resume") : L("急停", "E-Stop")
                )
              ),

              // 2. Telemetry Strip (Hairline-divided tabular-nums)
              h(
                "div",
                { className: "cu-telemetry", "data-testid": "cu-telemetry" },
                h(
                  "div",
                  { className: "cu-metric" },
                  h("span", { className: "cu-metric-k" }, L("引擎", "Engine")),
                  h("span", { className: "cu-metric-v" }, status?.engine || "rust-win32-uia")
                ),
                h(
                  "div",
                  { className: "cu-metric" },
                  h("span", { className: "cu-metric-k" }, L("UIA 控件", "UIA Nodes")),
                  h("span", { className: "cu-metric-v" }, String(nodes.length))
                ),
                h(
                  "div",
                  { className: "cu-metric" },
                  h("span", { className: "cu-metric-k" }, L("弹窗", "Dialogs")),
                  h("span", { className: "cu-metric-v" }, String(dialogs.length))
                ),
                h(
                  "div",
                  { className: "cu-metric" },
                  h("span", { className: "cu-metric-k" }, L("高危护栏", "Guards")),
                  h("span", { className: "cu-metric-v" }, String(highRiskCount))
                ),
                bound
                  ? h(
                      "div",
                      { className: "cu-metric" },
                      h("span", { className: "cu-metric-k" }, "DPI"),
                      h("span", { className: "cu-metric-v" }, `${bound.dpi || 96}`)
                    )
                  : null
              ),

              // 3. Segmented Tabs
              h(
                "div",
                { className: "cu-tabs-bar" },
                h(
                  "div",
                  { className: "cu-tabs", role: "tablist" },
                  [
                    { id: "preview", label: L("画面与点选", "Preview & Pick") },
                    { id: "controls", label: L(`控件树 (${nodes.length})`, `Controls (${nodes.length})`) },
                    { id: "log", label: L("文本/日志直读", "Direct Text") },
                  ].map((item) =>
                    h(
                      "button",
                      {
                        key: item.id,
                        type: "button",
                        role: "tab",
                        "aria-selected": tab === item.id,
                        "data-testid": `cu-tab-${item.id}`,
                        className: `cu-tab ${tab === item.id ? "active" : ""}`,
                        onClick: () => setTab(item.id),
                      },
                      item.label
                    )
                  )
                ),
                tab === "preview" && bound
                  ? h(
                      "div",
                      { className: "cu-btn-row" },
                      capture?.crop_norm
                        ? h(
                            "button",
                            {
                              type: "button",
                              className: "cu-btn sm",
                              onClick: () => runScreenshot(null),
                            },
                            L("重置全窗", "Reset ROI")
                          )
                        : null,
                      h(
                        "button",
                        {
                          type: "button",
                          className: "cu-btn sm",
                          disabled: Boolean(busy),
                          onClick: () => runScreenshot(capture?.crop_norm || null),
                        },
                        busy === "screenshot" ? L("截图中…", "Capturing…") : L("刷新截图", "Refresh")
                      )
                    )
                  : null
              ),

              // 4. Main Content Area
              h(
                "div",
                { className: "cu-body" },
                h(
                  "div",
                  { className: "cu-scroll" },
                  stopped
                    ? h(
                        "div",
                        { className: "cu-banner danger" },
                        h("span", null, "急停生效中：所有键鼠/控件操控已被拦截（按 Ctrl+Alt+Esc 可随时再次触发）。"),
                        h(
                          "button",
                          { type: "button", className: "cu-btn sm", onClick: toggleEmergencyStop },
                          "解除急停"
                        )
                      )
                    : null,
                  dialogs.length > 0
                    ? h(
                        "div",
                        { className: "cu-banner warn" },
                        h(
                          "span",
                          null,
                          `检测到 ${dialogs.length} 个活动模态弹窗：${dialogs.map((d) => d.title || d.class_name).join(" / ")}（已优先置顶到控件树）`
                        )
                      )
                    : null,
                  highRiskConfirm
                    ? h(
                        "div",
                        { className: "cu-banner danger" },
                        h(
                          "span",
                          null,
                          `高危确认：${highRiskConfirm.ref_id}「${highRiskConfirm.name}」命中护栏词「${highRiskConfirm.high_risk}」，确认触发？`
                        ),
                        h(
                          "div",
                          { className: "cu-btn-row" },
                          h(
                            "button",
                            {
                              type: "button",
                              className: "cu-btn sm danger-solid",
                              onClick: () => triggerControl(highRiskConfirm, true),
                            },
                            "确认执行"
                          ),
                          h(
                            "button",
                            {
                              type: "button",
                              className: "cu-btn sm",
                              onClick: () => setHighRiskConfirm(null),
                            },
                            "取消"
                          )
                        )
                      )
                    : null,
                  error ? h("div", { className: "cu-banner danger" }, error) : null,

                  !bound
                    ? h(
                        "div",
                        { className: "cu-empty" },
                        h("h3", null, L("尚未绑定目标桌面窗口", "No Target Window Bound")),
                        h(
                          "p",
                          null,
                          L(
                            "请先在顶部选择目标桌面窗口（如本地 IDE、构建/测试上位机、调试工具或任意 Windows 应用）。绑定后支持后台 UIA 控件定位、文本/日志免 OCR 直读与单窗口局部高清截图。",
                            "Choose a desktop window above (IDE, build monitor, hardware utility, or any Windows app) to inspect its UIA control tree, read logs without OCR, and capture ROI snapshots."
                          )
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            className: "btn btn-sm btn-primary",
                            onClick: () => {
                              setWinMenuOpen(true);
                              void refreshStatusAndWindows();
                            },
                          },
                          L("选择桌面窗口", "Select Window")
                        )
                      )
                    : tab === "preview"
                      ? [
                          h(
                            "div",
                            { key: "stage", className: "cu-stage-wrap" },
                            blobUrl
                              ? h(
                                  "div",
                                  {
                                    className: "cu-stage-inner",
                                    onMouseDown: onStageMouseDown,
                                    onMouseMove: onStageMouseMove,
                                    onMouseUp: onStageMouseUp,
                                  },
                                  h("img", {
                                    ref: imgRef,
                                    src: blobUrl,
                                    alt: "目标窗口预览（点击获取归一化坐标或 @uN，拖拽框选局部放大）",
                                    className: "cu-stage-img",
                                    draggable: false,
                                  }),
                                  dragRect
                                    ? h("div", {
                                        className: "cu-roi-box",
                                        style: {
                                          left: `${dragRect.x0 * 100}%`,
                                          top: `${dragRect.y0 * 100}%`,
                                          width: `${(dragRect.x1 - dragRect.x0) * 100}%`,
                                          height: `${(dragRect.y1 - dragRect.y0) * 100}%`,
                                        },
                                      })
                                    : null,
                                  pickedPt && !capture?.crop_norm
                                    ? h("div", {
                                        className: "cu-pick-pin",
                                        style: {
                                          left: `${pickedPt.rx * 100}%`,
                                          top: `${pickedPt.ry * 100}%`,
                                        },
                                      })
                                    : null
                                )
                              : h(
                                  "div",
                                  { className: "cu-empty" },
                                  h("h3", null, L("点击「抓取快照」或「刷新截图」获取窗口画面", "Click \"Snapshot\" or \"Refresh\" to Capture Window")),
                                  h("p", null, L("支持在预览图上点击定位 @uN / 归一化坐标，或拖拽框选局部高清放大。", "Click the preview to target @uN controls or normalized coordinates, or drag to zoom an ROI."))
                                )
                          ),
                          h(
                            "div",
                            { key: "insp", className: "cu-inspector" },
                            h(
                              "div",
                              { className: "cu-inspector-info" },
                              pickedPt
                                ? [
                                    h(
                                      "div",
                                      { key: "l1", className: "cu-node-line1" },
                                      h("span", { className: "cu-pill mono" }, `(${pickedPt.nx}, ${pickedPt.ny})`),
                                      pickedPt.node
                                        ? h("span", { className: "cu-pill ok mono" }, pickedPt.node.ref_id)
                                        : h("span", { className: "cu-pill" }, "画布坐标"),
                                      pickedPt.node?.high_risk
                                        ? h("span", { className: "cu-pill danger" }, "高危")
                                        : null,
                                      h(
                                        "span",
                                        { className: "cu-node-name" },
                                        pickedPt.node ? `${pickedPt.node.role} · ${pickedPt.node.name || "(未命名)"}` : "自绘区域（无 UIA 节点）"
                                      )
                                    ),
                                    h(
                                      "div",
                                      { key: "l2", className: "cu-node-meta" },
                                      "提示：单击定位控件/坐标，按住左键拖拽可框选局部 ROI 高清放大。"
                                    ),
                                  ]
                                : h(
                                    "div",
                                    { className: "cu-node-meta" },
                                    L(
                                      "单击预览图读取归一化坐标 [0..1000] 与命中控件；拖拽框选局部放大并开启坐标网格。",
                                      "Click preview to inspect normalized [0..1000] coordinates & UIA hits; drag to zoom an ROI."
                                    )
                                  )
                            ),
                            pickedPt
                              ? h(
                                  "div",
                                  { className: "cu-btn-row" },
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "btn btn-sm btn-primary",
                                      disabled: Boolean(busy),
                                      onClick: () => {
                                        const nd = pickedPt.node;
                                        const isBigCanvas =
                                          nd &&
                                          Array.isArray(nd.rect_norm) &&
                                          nd.rect_norm[2] >= 450 &&
                                          nd.rect_norm[3] >= 450;
                                        if (nd && !isBigCanvas) {
                                          void triggerControl(nd, false);
                                        } else {
                                          void executeDirectAct(
                                            {
                                              action: "click",
                                              x: pickedPt.nx,
                                              y: pickedPt.ny,
                                              prefer_background: false,
                                            },
                                            `已单击坐标 (${pickedPt.nx}, ${pickedPt.ny})`
                                          );
                                        }
                                      },
                                    },
                                    "单击"
                                  ),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "cu-btn sm",
                                      disabled: Boolean(busy),
                                      onClick: () =>
                                        void executeDirectAct(
                                          { action: "dblclick", x: pickedPt.nx, y: pickedPt.ny, prefer_background: false },
                                          `已双击 (${pickedPt.nx}, ${pickedPt.ny})`
                                        ),
                                    },
                                    "双击"
                                  ),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "cu-btn sm",
                                      disabled: Boolean(busy),
                                      onClick: () =>
                                        void executeDirectAct(
                                          { action: "right_click", x: pickedPt.nx, y: pickedPt.ny, prefer_background: false },
                                          `已右键 (${pickedPt.nx}, ${pickedPt.ny})`
                                        ),
                                    },
                                    "右键"
                                  ),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "cu-btn sm",
                                      disabled: Boolean(busy),
                                      title: "在该坐标处向上滚轮放大画布/波形",
                                      onClick: () =>
                                        void executeDirectAct(
                                          { action: "wheel", x: pickedPt.nx, y: pickedPt.ny, delta_y: 240 },
                                          "已放大"
                                        ),
                                    },
                                    "放大"
                                  ),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "cu-btn sm",
                                      disabled: Boolean(busy),
                                      title: "在该坐标处向下滚轮缩小画布/波形",
                                      onClick: () =>
                                        void executeDirectAct(
                                          { action: "wheel", x: pickedPt.nx, y: pickedPt.ny, delta_y: -240 },
                                          "已缩小"
                                        ),
                                    },
                                    "缩小"
                                  ),
                                  h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "cu-btn sm",
                                      onClick: () => {
                                        const nd = pickedPt.node;
                                        const lbl = nd
                                          ? `桌面控件 ${nd.ref_id} (${nd.name || nd.role})`
                                          : `桌面坐标 (${pickedPt.nx}, ${pickedPt.ny})`;
                                        const text = nd
                                          ? `[桌面控件引用] 窗口=${bound.process_name}「${bound.title}」 ref=${nd.ref_id} role=${nd.role} name="${nd.name}" center_norm=(${nd.center_norm[0]},${nd.center_norm[1]})；可通过 orlo_desktop_act / wf desktop act 操作或 orlo_desktop_screenshot 核对`
                                          : `[桌面坐标引用] 窗口=${bound.process_name}「${bound.title}」 norm=(${pickedPt.nx},${pickedPt.ny})；可通过 orlo_desktop_act(action="click", x=${pickedPt.nx}, y=${pickedPt.ny}) 或 wf desktop shot --crop 核对`;
                                        injectRefToChat(lbl, text);
                                      },
                                    },
                                    "引用到对话"
                                  )
                                )
                              : null
                          ),
                          h(
                            "div",
                            { key: "quickbar", className: "cu-inspector" },
                            h(
                              "div",
                              { className: "cu-btn-row", style: { flex: "1 1 100%" } },
                              h("input", {
                                type: "text",
                                className: "cu-search-input",
                                placeholder: L("输入快捷键（如 Ctrl+S / F7 / F8）或待粘贴文本…", "Enter shortcut (Ctrl+S / F7 / F8) or text to paste…"),
                                value: quickInput,
                                onChange: (e) => setQuickInput(e.target.value),
                                onKeyDown: (e) => {
                                  if (e.key === "Enter" && quickInput.trim() && !busy) {
                                    void executeDirectAct(
                                      { action: "key", key: quickInput.trim() },
                                      L(`已发送按键 ${quickInput.trim()}`, `Sent key ${quickInput.trim()}`)
                                    );
                                  }
                                },
                              }),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "cu-btn sm",
                                  disabled: Boolean(busy) || !quickInput.trim(),
                                  onClick: () =>
                                    void executeDirectAct(
                                      { action: "key", key: quickInput.trim() },
                                      L(`已发送按键 ${quickInput.trim()}`, `Sent key ${quickInput.trim()}`)
                                    ),
                                },
                                L("发按键", "Send Key")
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "cu-btn sm",
                                  disabled: Boolean(busy) || !quickInput.trim(),
                                  onClick: () =>
                                    void executeDirectAct(
                                      {
                                        action: "fill",
                                        text: quickInput,
                                        clear_first: false,
                                        x: pickedPt ? pickedPt.nx : undefined,
                                        y: pickedPt ? pickedPt.ny : undefined,
                                      },
                                      L("已通过 IME 安全剪贴板粘贴文本", "Pasted text via IME-safe clipboard")
                                    ),
                                },
                                L("粘贴文本", "Paste Text")
                              )
                            ),
                            h(
                              "div",
                              { className: "cu-btn-row" },
                              ["Esc", "Enter", "Space", "Ctrl+S", "F7", "F8"].map((k) =>
                                h(
                                  "button",
                                  {
                                    key: k,
                                    type: "button",
                                    className: "cu-btn sm",
                                    disabled: Boolean(busy),
                                    onClick: () =>
                                      void executeDirectAct({ action: "key", key: k }, `已发送 ${k}`),
                                  },
                                  k
                                )
                              )
                            )
                          ),
                        ]
                      : tab === "controls"
                        ? [
                            h(
                              "div",
                              { key: "fbar", className: "cu-filter-bar" },
                              h("input", {
                                type: "text",
                                className: "cu-search-input",
                                placeholder: "按 @uN、按钮文字或 AutomationId 过滤…",
                                value: nodeSearch,
                                onChange: (e) => setNodeSearch(e.target.value),
                              }),
                              [
                                { id: "all", label: "全部" },
                                { id: "button", label: "按钮·触发" },
                                { id: "input", label: "输入" },
                                { id: "menu", label: "菜单·标签" },
                                { id: "risk", label: "高危" },
                              ].map((f) =>
                                h(
                                  "button",
                                  {
                                    key: f.id,
                                    type: "button",
                                    className: `cu-btn sm ${roleFilter === f.id ? "active" : ""}`,
                                    onClick: () => setRoleFilter(f.id),
                                  },
                                  f.label
                                )
                              )
                            ),
                            filteredNodes.length === 0
                              ? h(
                                  "div",
                                  { key: "empty", className: "cu-empty" },
                                  h("h3", null, "暂无匹配控件"),
                                  h("p", null, "点击顶部「抓取快照」刷新当前窗口 UIA 语义树。")
                                )
                              : filteredNodes.map((n) =>
                                  h(
                                    "div",
                                    { key: n.ref_id, className: "cu-node-row" },
                                    h(
                                      "div",
                                      { className: "cu-node-main" },
                                      h(
                                        "div",
                                        { className: "cu-node-line1" },
                                        h("span", { className: "cu-pill mono" }, n.ref_id),
                                        h("span", { className: "cu-pill" }, n.role),
                                        n.in_dialog ? h("span", { className: "cu-pill warn" }, "弹窗") : null,
                                        n.high_risk ? h("span", { className: "cu-pill danger" }, "高危") : null,
                                        h("span", { className: "cu-node-name", title: n.name }, n.name || n.automation_id || "(未命名)")
                                      ),
                                      h(
                                        "div",
                                        { className: "cu-node-meta" },
                                        `center=(${n.center_norm?.[0]}, ${n.center_norm?.[1]})${n.automation_id ? ` · id=${n.automation_id}` : ""}${n.value ? ` · val=${n.value}` : ""}`
                                      )
                                    ),
                                    h(
                                      "div",
                                      { className: "cu-btn-row" },
                                      h(
                                        "button",
                                        {
                                          type: "button",
                                          className: "cu-btn sm",
                                          disabled: Boolean(busy),
                                          onClick: () => void triggerControl(n, false),
                                        },
                                        "触发"
                                      ),
                                      h(
                                        "button",
                                        {
                                          type: "button",
                                          className: "cu-btn sm",
                                          onClick: () =>
                                            injectRefToChat(
                                              `${n.ref_id} ${n.name || n.role}`,
                                              `[桌面控件引用] 窗口=${bound.process_name}「${bound.title}」 ref=${n.ref_id} role=${n.role} name="${n.name}" center_norm=(${n.center_norm[0]},${n.center_norm[1]})；可通过 orlo_desktop_act / wf desktop act 操作`
                                            ),
                                        },
                                        "引用"
                                      ),
                                      !n.is_password && ["document", "edit", "statusbar", "listitem"].includes(n.role)
                                        ? h(
                                            "button",
                                            {
                                              type: "button",
                                              className: "cu-btn sm",
                                              onClick: () => {
                                                setLogTargetRef(n.ref_id);
                                                setTab("log");
                                                void readLogText(n.ref_id);
                                              },
                                            },
                                            "读文本"
                                          )
                                        : null
                                    )
                                  )
                                ),
                          ]
                        : [
                            // Tab 3: Zero-OCR Direct Log / Build Output Reader
                            h(
                              "div",
                              { key: "logbar", className: "cu-filter-bar", style: { position: "relative" } },
                              h(
                                "div",
                                { ref: logPickerWrapRef, style: { position: "relative", flex: "1 1 180px", minWidth: "150px" } },
                                h(
                                  "button",
                                  {
                                    type: "button",
                                    className: "cu-win-trigger",
                                    onClick: () => setLogMenuOpen((v) => !v),
                                  },
                                  h(
                                    "span",
                                    { className: "cu-ellipsis" },
                                    logTargetRef ? `目标控件：${logTargetRef}` : "自动选择最大日志/输出框"
                                  ),
                                  h("span", { style: { fontSize: "10px", opacity: 0.65 } }, logMenuOpen ? "▲" : "▼")
                                ),
                                logMenuOpen
                                  ? h(
                                      "div",
                                      { className: "cu-popover" },
                                      h(
                                        "div",
                                        { className: "cu-popover-list" },
                                        h(
                                          "button",
                                          {
                                            type: "button",
                                            className: `cu-popover-item ${!logTargetRef ? "is-selected" : ""}`,
                                            onClick: () => {
                                              setLogTargetRef("");
                                              setLogMenuOpen(false);
                                            },
                                          },
                                          h("div", { className: "cu-popover-item-title" }, "自动选择最大输出/编辑框")
                                        ),
                                        readableNodes.map((rn) =>
                                          h(
                                            "button",
                                            {
                                              key: rn.ref_id,
                                              type: "button",
                                              className: `cu-popover-item ${logTargetRef === rn.ref_id ? "is-selected" : ""}`,
                                              onClick: () => {
                                                setLogTargetRef(rn.ref_id);
                                                setLogMenuOpen(false);
                                              },
                                            },
                                            h(
                                              "div",
                                              { className: "cu-popover-item-main" },
                                              h("div", { className: "cu-popover-item-title" }, `${rn.ref_id} · ${rn.name || rn.role}`),
                                              h("div", { className: "cu-popover-item-meta" }, rn.automation_id || rn.class_name || rn.role)
                                            )
                                          )
                                        )
                                      )
                                    )
                                  : null
                              ),
                              [80, 200, 500].map((n) =>
                                h(
                                  "button",
                                  {
                                    key: n,
                                    type: "button",
                                    className: `cu-btn sm ${logTailLines === n ? "active" : ""}`,
                                    onClick: () => setLogTailLines(n),
                                  },
                                  `末 ${n} 行`
                                )
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "btn btn-sm btn-primary",
                                  disabled: Boolean(busy),
                                  onClick: () => readLogText(),
                                },
                                busy === "read_text" ? "读取中…" : "免 OCR 读取"
                              ),
                              logResult?.text
                                ? h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "cu-btn sm",
                                      onClick: () =>
                                        injectRefToChat(
                                          `桌面日志 ${logResult.target_ref || ""}`.trim(),
                                          `[桌面输出日志 · ${bound.process_name} ${logResult.target_ref || ""}]\n${logResult.text}`
                                        ),
                                    },
                                    "引用日志到对话"
                                  )
                                : null
                            ),
                            logResult
                              ? h(
                                  "pre",
                                  { key: "logpre", className: "cu-log-pre" },
                                  logResult.text || "(控件当前无文本输出)"
                                )
                              : h(
                                  "div",
                                  { key: "logempty", className: "cu-empty" },
                                  h("h3", null, "直读目标窗口日志 / 文本输出"),
                                  h("p", null, "通过 UIA TextPattern / ValuePattern / WM_GETTEXT 毫秒级提取日志原文，免截图 OCR。")
                                ),
                          ]
                )
              )
            );
          }

          ctx.slots.register({ name: "main" }, ComputerUseLauncher);
          ctx.slots.register({ name: "split_pane" }, ComputerUseWorkspace);
          ctx.slots.register({ name: "floating" }, ComputerUseWorkspace);
        },
      };
    },
  });
})();
