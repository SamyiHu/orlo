// Orlo Tier 4 Reference Plugin: Built-In WebView2 Collaborative Browser Workspace
// 100% declarative & spec-compliant:
// - Uses ONLY host SDK services: ctx.get("splitPane"), ctx.get("embeddedWebview"), ctx.get("workbench")
// - Zero raw desktop IPC bridge access, zero native OS dropdowns, zero hardcoded business hex colors
// - Registers "main" (Dock / Floating / Inline launcher) and "split_pane" / "floating" (Workspace)
(function () {
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== "function") {
    return;
  }

  window.__ModuleLoader__.load({
    id: "ego-browser",
    factory: function (require) {
      const React = require("react");
      const { useCallback, useEffect, useRef, useState } = React;
      const h = React.createElement;

      const STYLE_TEXT = `
        .eb-root {
          --eb-bg: var(--dsw-alias-bg-base, var(--bg-canvas));
          --eb-surface: var(--dsw-alias-bg-layer-1, var(--surface-card, var(--bg-panel)));
          --eb-rail: var(--surface-rail, var(--bg-panel));
          --eb-input: var(--bg-input, color-mix(in srgb, var(--eb-bg) 70%, var(--eb-surface)));
          --eb-text: var(--dsw-alias-label-primary, var(--text));
          --eb-muted: var(--text-muted, color-mix(in srgb, var(--eb-text) 58%, var(--eb-surface)));
          --eb-subtle: var(--text-subtle, color-mix(in srgb, var(--eb-text) 42%, var(--eb-surface)));
          --eb-border: var(--border, color-mix(in srgb, var(--eb-text) 14%, var(--eb-surface)));
          --eb-border-strong: var(--border-strong, color-mix(in srgb, var(--eb-text) 24%, var(--eb-surface)));
          --eb-hover: var(--bg-hover, color-mix(in srgb, var(--eb-text) 7%, var(--eb-surface)));
          --eb-accent: var(--accent);
          --eb-emerald: var(--emerald);
          --eb-amber: var(--amber);
          --eb-danger: var(--danger);
          height: 100%;
          width: 100%;
          background: var(--eb-bg);
          color: var(--eb-text);
          font-size: 12.5px;
          box-sizing: border-box;
        }
        .eb-root * {
          box-sizing: border-box;
        }
        .eb-mini {
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          overflow: auto;
        }
        .ade-plugin-dsh-slot .eb-root.eb-mini {
          height: auto;
          padding: 12px 14px;
          background: transparent;
          overflow: visible;
        }
        .ade-plugin-dsh-slot .eb-root.eb-mini .eb-card {
          padding: 0;
          border: none;
          border-radius: 0;
          background: transparent;
          gap: 9px;
        }
        .eb-card {
          padding: 14px 16px;
          border-radius: var(--radius-card, 12px);
          border: 1px solid var(--eb-border);
          background: var(--eb-surface);
          display: flex;
          flex-direction: column;
          gap: 10px;
          text-align: left;
        }
        .eb-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          flex-wrap: wrap;
        }
        .eb-head-left {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }
        .eb-title {
          margin: 0;
          font-size: 13.5px;
          font-weight: 650;
          color: var(--eb-text);
          text-wrap: balance;
        }
        .eb-pill {
          display: inline-flex;
          align-items: center;
          padding: 3px 8px;
          border-radius: var(--radius-chip, 999px);
          border: 1px solid var(--eb-border);
          background: var(--eb-rail);
          font-size: 11px;
          font-weight: 500;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
          color: var(--eb-muted);
        }
        .eb-pill.ok {
          color: var(--eb-emerald);
          border-color: color-mix(in srgb, var(--eb-emerald) 38%, transparent);
          background: color-mix(in srgb, var(--eb-emerald) 10%, var(--eb-surface));
        }
        .eb-pill.warn {
          color: var(--eb-amber);
          border-color: color-mix(in srgb, var(--eb-amber) 40%, transparent);
          background: color-mix(in srgb, var(--eb-amber) 11%, var(--eb-surface));
        }
        .eb-pill.accent {
          color: var(--eb-accent);
          border-color: color-mix(in srgb, var(--eb-accent) 38%, transparent);
          background: color-mix(in srgb, var(--eb-accent) 11%, var(--eb-surface));
        }
        .eb-pill.danger {
          color: var(--eb-danger);
          border-color: color-mix(in srgb, var(--eb-danger) 40%, transparent);
          background: color-mix(in srgb, var(--eb-danger) 12%, var(--eb-surface));
        }
        .eb-desc {
          margin: 0;
          color: var(--eb-muted);
          line-height: 1.55;
          text-wrap: pretty;
        }
        .eb-row {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .eb-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          height: 26px;
          padding: 0 9px;
          border-radius: var(--radius-control, 8px);
          font-size: 11.5px;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
        }
        .eb-btn.is-icon {
          width: 26px;
          padding: 0;
        }
        .eb-btn:not(.btn-primary) {
          border: 1px solid var(--eb-border);
          background: var(--eb-surface);
          color: var(--eb-text);
          font-weight: 500;
          transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
        }
        .eb-btn.btn-primary {
          font-weight: 600;
        }
        .eb-btn:not(.btn-primary):hover:not(:disabled) {
          background: var(--eb-hover);
          border-color: var(--eb-border-strong);
        }
        .eb-btn:disabled {
          opacity: 0.52;
          cursor: not-allowed;
        }
        .eb-btn:not(.btn-primary).is-active {
          border-color: color-mix(in srgb, var(--eb-accent) 44%, transparent);
          background: color-mix(in srgb, var(--eb-accent) 12%, var(--eb-surface));
          color: var(--eb-accent);
        }
        .eb-btn:not(.btn-primary).is-warn-active {
          border-color: color-mix(in srgb, var(--eb-amber) 46%, transparent);
          background: color-mix(in srgb, var(--eb-amber) 14%, var(--eb-surface));
          color: var(--eb-amber);
          font-weight: 600;
        }
        .eb-split {
          display: flex;
          flex-direction: column;
          height: 100%;
          width: 100%;
          min-height: 0;
          overflow: hidden;
          container: eb-split / inline-size;
        }
        @container eb-split (max-width: 760px) {
          .eb-nav-row .eb-btn-label {
            display: none;
          }
          .eb-nav-row .eb-btn.has-label {
            padding: 0 6px;
            min-width: 26px;
          }
        }
        @container eb-split (max-width: 520px) {
          .eb-top-row .eb-space-label {
            display: none;
          }
        }
        .eb-nav-row {
          position: relative;
        }
        .eb-nav-row.is-loading::after {
          content: "";
          position: absolute;
          left: 0;
          bottom: -1px;
          height: 2px;
          width: 30%;
          background: var(--eb-accent);
          border-radius: 2px;
          animation: eb-loading-bar 1.1s ease-in-out infinite;
        }
        @keyframes eb-loading-bar {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(340%); }
        }
        .eb-spin svg {
          animation: eb-spin 0.9s linear infinite;
        }
        @keyframes eb-spin {
          to { transform: rotate(360deg); }
        }
        @media (prefers-reduced-motion: reduce) {
          .eb-nav-row.is-loading::after,
          .eb-spin svg {
            animation: none;
          }
          .eb-nav-row.is-loading::after {
            width: 100%;
            opacity: 0.6;
          }
        }
        html[data-perf-mode="lite"] .eb-nav-row.is-loading::after,
        html[data-perf-mode="lite"] .eb-spin svg {
          animation: none;
        }
        .eb-statusbar {
          display: flex;
          align-items: center;
          gap: 8px;
          height: 24px;
          padding: 0 10px;
          flex-shrink: 0;
          border-top: 1px solid var(--eb-border);
          background: var(--eb-surface);
          color: var(--eb-muted);
          font-size: 11px;
          line-height: 1;
          font-variant-numeric: tabular-nums;
          min-width: 0;
        }
        .eb-status-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: var(--eb-subtle);
          flex-shrink: 0;
        }
        .eb-status-dot.ok { background: var(--eb-emerald); }
        .eb-status-dot.busy { background: var(--eb-accent); }
        .eb-status-dot.warn { background: var(--eb-amber); }
        .eb-status-text {
          white-space: nowrap;
          flex-shrink: 0;
        }
        .eb-status-host {
          min-width: 0;
          flex: 1 1 auto;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: var(--eb-subtle);
        }
        .eb-status-meta {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .eb-split-bar-group {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          flex-wrap: wrap;
          min-width: 0;
        }
        .eb-seg {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          padding: 2px;
          border-radius: var(--radius-control, 8px);
          border: 1px solid var(--eb-border);
          background: var(--eb-rail);
          flex-shrink: 0;
        }
        .eb-seg-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 4px;
          height: 20px;
          padding: 0 7px;
          border-radius: calc(var(--radius-control, 8px) - 2px);
          border: 1px solid transparent;
          background: transparent;
          color: var(--eb-muted);
          font-size: 11px;
          font-weight: 500;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
          cursor: pointer;
          transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
        }
        .eb-seg-btn:hover {
          color: var(--eb-text);
          background: var(--eb-hover);
        }
        .eb-seg-btn.is-active {
          background: var(--eb-surface);
          color: var(--eb-text);
          border-color: var(--eb-border);
          font-weight: 600;
        }
        .eb-top-row {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 5px 10px;
          border-bottom: 1px solid var(--eb-border);
          background: var(--eb-surface);
          flex-shrink: 0;
          min-width: 0;
        }
        .eb-space-wrap {
          position: relative;
          flex-shrink: 0;
        }
        .eb-space-popover {
          position: absolute;
          top: calc(100% + 5px);
          left: 0;
          z-index: 60;
          min-width: 210px;
          padding: 6px;
          border-radius: var(--radius-card, 10px);
          border: 1px solid var(--eb-border-strong);
          background: var(--surface-popover, var(--eb-surface));
          box-shadow: var(--shadow-md, 0 8px 24px rgba(0, 0, 0, 0.24));
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .eb-vp-wrap {
          position: relative;
          flex-shrink: 0;
        }
        .eb-vp-popover {
          position: absolute;
          top: calc(100% + 5px);
          right: 0;
          z-index: 60;
          min-width: 228px;
          padding: 6px;
          border-radius: var(--radius-card, 10px);
          border: 1px solid var(--eb-border-strong);
          background: var(--surface-popover, var(--eb-surface));
          box-shadow: var(--shadow-md, 0 8px 24px rgba(0, 0, 0, 0.24));
          display: flex;
          flex-direction: column;
          gap: 3px;
        }
        .eb-vp-section {
          padding: 4px 8px 2px;
          font-size: 10.5px;
          font-weight: 600;
          color: var(--eb-subtle);
          border-top: 1px solid var(--eb-border);
          margin-top: 3px;
        }
        .eb-vp-meta {
          font-size: 11px;
          color: var(--eb-muted);
          font-variant-numeric: tabular-nums;
        }
        .eb-space-item {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          width: 100%;
          height: 28px;
          padding: 0 8px;
          border-radius: var(--radius-control, 7px);
          border: 1px solid transparent;
          background: transparent;
          color: var(--eb-text);
          font-size: 12px;
          text-align: left;
          cursor: pointer;
          white-space: nowrap;
        }
        .eb-space-item:hover {
          background: var(--eb-hover);
        }
        .eb-space-item.is-active {
          background: color-mix(in srgb, var(--eb-accent) 12%, transparent);
          color: var(--eb-accent);
          font-weight: 600;
        }
        .eb-space-create {
          display: flex;
          align-items: center;
          gap: 4px;
          padding-top: 5px;
          margin-top: 2px;
          border-top: 1px solid var(--eb-border);
        }
        .eb-space-input {
          flex: 1;
          min-width: 0;
          height: 26px;
          padding: 0 7px;
          border-radius: var(--radius-input, 7px);
          border: 1px solid var(--eb-border);
          background: var(--eb-input);
          color: var(--eb-text);
          font-size: 11.5px;
          outline: none;
        }
        .eb-space-input:focus {
          border-color: var(--eb-accent);
        }
        .eb-tab-strip {
          display: flex;
          align-items: center;
          gap: 4px;
          flex: 1 1 auto;
          min-width: 0;
          overflow-x: auto;
          scrollbar-width: none;
        }
        .eb-tab-strip::-webkit-scrollbar {
          display: none;
        }
        .eb-tab {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          height: 24px;
          max-width: 176px;
          padding: 0 6px 0 8px;
          border-radius: var(--radius-control, 7px);
          border: 1px solid var(--eb-border);
          background: var(--eb-rail);
          color: var(--eb-muted);
          font-size: 11.5px;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
          cursor: pointer;
          transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
        }
        .eb-tab:hover {
          background: var(--eb-hover);
          color: var(--eb-text);
        }
        .eb-tab.is-active {
          background: var(--eb-surface);
          border-color: color-mix(in srgb, var(--eb-accent) 42%, var(--eb-border));
          color: var(--eb-text);
          font-weight: 600;
        }
        .eb-tab-label {
          min-width: 0;
          max-width: 128px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .eb-tab-close {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 16px;
          height: 16px;
          padding: 0;
          border: none;
          border-radius: 4px;
          background: transparent;
          color: var(--eb-subtle);
          cursor: pointer;
          flex-shrink: 0;
        }
        .eb-tab-close:hover {
          background: var(--eb-hover);
          color: var(--eb-text);
        }
        .eb-root :is(button, [role="tab"], input):focus-visible {
          outline: 2px solid var(--eb-accent);
          outline-offset: 1px;
        }
        .eb-tab[aria-disabled="true"] {
          cursor: not-allowed;
          opacity: 0.72;
        }
        .eb-space-input[aria-invalid="true"] {
          border-color: var(--eb-danger);
        }
        .eb-nav-row {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 6px 10px;
          border-bottom: 1px solid var(--eb-border);
          background: var(--eb-surface);
          flex-shrink: 0;
          flex-wrap: wrap;
        }
        .eb-url-form {
          display: flex;
          align-items: center;
          flex: 1 1 160px;
          min-width: 120px;
          gap: 4px;
        }
        .eb-url-input {
          width: 100%;
          min-width: 0;
          height: 26px;
          padding: 0 9px;
          border-radius: var(--radius-input, 8px);
          border: 1px solid var(--eb-border);
          background: var(--eb-input);
          color: var(--eb-text);
          font-size: 11.5px;
          outline: none;
          transition: border-color 120ms ease, box-shadow 120ms ease;
        }
        .eb-url-input:focus {
          border-color: var(--eb-accent);
          box-shadow: 0 0 0 2px color-mix(in srgb, var(--eb-accent) 18%, transparent);
        }
        .eb-err-count {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 15px;
          height: 15px;
          padding: 0 4px;
          border-radius: 999px;
          background: color-mix(in srgb, var(--eb-danger) 18%, var(--eb-surface));
          color: var(--eb-danger);
          font-size: 10px;
          font-weight: 650;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .eb-lock-banner {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 6px 12px;
          border-bottom: 1px solid var(--eb-border);
          background: color-mix(in srgb, var(--eb-amber) 10%, var(--eb-surface));
          color: var(--eb-amber);
          font-size: 12px;
          flex-shrink: 0;
        }
        .eb-lock-banner-text {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          min-width: 0;
          line-height: 1.4;
        }
        .eb-split-stage {
          position: relative;
          flex: 1 1 auto;
          min-height: 120px;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 18px;
          background: var(--eb-bg);
          overflow: auto;
        }
        .eb-stage-card {
          max-width: 440px;
          width: 100%;
        }
        .eb-console-drawer {
          height: 192px;
          flex-shrink: 0;
          display: flex;
          flex-direction: column;
          border-top: 1px solid var(--eb-border);
          background: var(--eb-surface);
          overflow: hidden;
        }
        .eb-console-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          padding: 5px 10px;
          border-bottom: 1px solid var(--eb-border);
          background: var(--eb-rail);
          flex-shrink: 0;
          flex-wrap: wrap;
        }
        .eb-console-title {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 11.5px;
          font-weight: 600;
          color: var(--eb-text);
          white-space: nowrap;
        }
        .eb-console-list {
          flex: 1 1 auto;
          min-height: 0;
          overflow-y: auto;
          scrollbar-gutter: stable;
          padding: 6px 8px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          font-size: 11.5px;
        }
        .eb-console-empty {
          color: var(--eb-muted);
          padding: 14px 8px;
          text-align: center;
          font-size: 12px;
        }
        .eb-console-row {
          display: flex;
          align-items: flex-start;
          gap: 6px;
          padding: 4px 6px;
          border-radius: 6px;
          border: 1px solid var(--eb-border);
          background: var(--eb-bg);
          line-height: 1.4;
        }
        .eb-console-lvl {
          display: inline-flex;
          align-items: center;
          padding: 2px 5px;
          border-radius: 4px;
          font-size: 10px;
          font-weight: 650;
          line-height: 1;
          white-space: nowrap;
          flex-shrink: 0;
          text-transform: uppercase;
          color: var(--eb-muted);
          background: var(--eb-rail);
          font-variant-numeric: tabular-nums;
        }
        .eb-console-lvl.ok {
          color: var(--eb-emerald);
          background: color-mix(in srgb, var(--eb-emerald) 14%, transparent);
        }
        .eb-console-lvl.accent {
          color: var(--eb-accent);
          background: color-mix(in srgb, var(--eb-accent) 14%, transparent);
        }
        .eb-console-lvl.error,
        .eb-console-lvl.network {
          color: var(--eb-danger);
          background: color-mix(in srgb, var(--eb-danger) 14%, transparent);
        }
        .eb-console-lvl.warn {
          color: var(--eb-amber);
          background: color-mix(in srgb, var(--eb-amber) 14%, transparent);
        }
        .eb-console-msg {
          min-width: 0;
          flex: 1;
          color: var(--eb-text);
          overflow-wrap: anywhere;
        }
        .eb-net-excerpt {
          margin-top: 2px;
          font-size: 10.5px;
          color: var(--eb-muted);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .eb-ico {
          flex-shrink: 0;
          display: inline-flex;
          align-items: center;
          justify-content: center;
        }
        .eb-ico.accent {
          color: var(--eb-accent);
        }
        .eb-ico.warn {
          color: var(--eb-amber);
        }
      `;

      function svgIcon(kind, size) {
        const s = size || 13;
        const common = {
          width: s,
          height: s,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        };
        if (kind === "lock") {
          return h(
            "svg",
            common,
            h("rect", { x: 4, y: 11, width: 16, height: 10, rx: 2 }),
            h("path", { d: "M8 11V7a4 4 0 0 1 8 0v4" })
          );
        }
        if (kind === "unlock") {
          return h(
            "svg",
            common,
            h("rect", { x: 4, y: 11, width: 16, height: 10, rx: 2 }),
            h("path", { d: "M8 11V7a4 4 0 0 1 7.6-1.7" })
          );
        }
        if (kind === "shield") {
          return h(
            "svg",
            common,
            h("path", { d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" }),
            h("path", { d: "M12 8v4" }),
            h("path", { d: "M12 16h.01" })
          );
        }
        if (kind === "refresh") {
          return h(
            "svg",
            common,
            h("path", { d: "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }),
            h("path", { d: "M3 3v5h5" }),
            h("path", { d: "M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" }),
            h("path", { d: "M16 16h5v5" })
          );
        }
        if (kind === "external") {
          return h(
            "svg",
            common,
            h("path", { d: "M15 3h6v6" }),
            h("path", { d: "M10 14 21 3" }),
            h("path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" })
          );
        }
        if (kind === "back") {
          return h("svg", common, h("path", { d: "m15 18-6-6 6-6" }));
        }
        if (kind === "forward") {
          return h("svg", common, h("path", { d: "m9 18 6-6-6-6" }));
        }
        if (kind === "plus") {
          return h(
            "svg",
            common,
            h("path", { d: "M12 5v14" }),
            h("path", { d: "M5 12h14" })
          );
        }
        if (kind === "x") {
          return h(
            "svg",
            common,
            h("path", { d: "M18 6 6 18" }),
            h("path", { d: "m6 6 12 12" })
          );
        }
        if (kind === "crosshair") {
          return h(
            "svg",
            common,
            h("circle", { cx: 12, cy: 12, r: 8 }),
            h("path", { d: "M22 12h-4" }),
            h("path", { d: "M6 12H2" }),
            h("path", { d: "M12 6V2" }),
            h("path", { d: "M12 22v-4" })
          );
        }
        if (kind === "terminal") {
          return h(
            "svg",
            common,
            h("polyline", { points: "4 17 10 11 4 5" }),
            h("line", { x1: 12, y1: 19, x2: 20, y2: 19 })
          );
        }
        if (kind === "bot") {
          return h(
            "svg",
            common,
            h("rect", { x: 4, y: 8, width: 16, height: 12, rx: 2 }),
            h("path", { d: "M12 8V4" }),
            h("path", { d: "M9 14h.01" }),
            h("path", { d: "M15 14h.01" })
          );
        }
        if (kind === "camera") {
          return h(
            "svg",
            common,
            h("path", {
              d: "M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z",
            }),
            h("circle", { cx: 12, cy: 13, r: 3 })
          );
        }
        if (kind === "code") {
          return h(
            "svg",
            common,
            h("polyline", { points: "16 18 22 12 16 6" }),
            h("polyline", { points: "8 6 2 12 8 18" })
          );
        }
        if (kind === "layers") {
          return h(
            "svg",
            common,
            h("polygon", { points: "12 2 2 7 12 12 22 7 12 2" }),
            h("polyline", { points: "2 17 12 22 22 17" }),
            h("polyline", { points: "2 12 12 17 22 12" })
          );
        }
        if (kind === "monitor") {
          return h(
            "svg",
            common,
            h("rect", { x: 2, y: 3, width: 20, height: 14, rx: 2 }),
            h("path", { d: "M8 21h8" }),
            h("path", { d: "M12 17v4" })
          );
        }
        if (kind === "check") {
          return h("svg", common, h("polyline", { points: "20 6 9 17 4 12" }));
        }
        if (kind === "chevron-down") {
          return h("svg", common, h("path", { d: "m6 9 6 6 6-6" }));
        }
        return h(
          "svg",
          common,
          h("circle", { cx: 12, cy: 12, r: 9 }),
          h("path", { d: "M3.6 9h16.8" }),
          h("path", { d: "M3.6 15h16.8" }),
          h("path", { d: "M12 3a14 14 0 0 1 0 18" }),
          h("path", { d: "M12 3a14 14 0 0 0 0 18" })
        );
      }

      function waitForSplitHostSettle(el) {
        return new Promise((resolve) => {
          let settled = false;
          let timerId = 0;
          let raf1 = 0;
          let raf2 = 0;
          const host =
            el && typeof el.closest === "function"
              ? el.closest(".ade-split-host")
              : null;

          const finish = () => {
            if (settled) return;
            settled = true;
            if (timerId) window.clearTimeout(timerId);
            if (raf1) cancelAnimationFrame(raf1);
            if (raf2) cancelAnimationFrame(raf2);
            if (host) host.removeEventListener("transitionend", onEnd);
            resolve();
          };

          const onEnd = (ev) => {
            if (ev.target !== host) return;
            if (
              ev.propertyName === "width" ||
              ev.propertyName === "transform" ||
              ev.propertyName === "flex-basis"
            ) {
              finish();
            }
          };

          raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => {
              const rect = el ? el.getBoundingClientRect() : null;
              const reduced =
                document.documentElement.getAttribute("data-perf-mode") === "lite" ||
                Boolean(
                  window.matchMedia &&
                    window.matchMedia("(prefers-reduced-motion: reduce)").matches
                );
              const entering = Boolean(host && host.classList.contains("is-entering"));
              const dur = host
                ? parseFloat(window.getComputedStyle(host).transitionDuration || "0")
                : 0;
              if (reduced || !host || (!entering && dur <= 0 && rect && rect.width >= 120)) {
                finish();
                return;
              }
              host.addEventListener("transitionend", onEnd);
              timerId = window.setTimeout(finish, 280);
            });
          });
        });
      }

      const SPACE_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

      function resolveNavigableInput(raw) {
        const s = String(raw || "").trim();
        if (!s) return s;
        if (/\s/.test(s)) return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
        if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/:]+\.[^/:]+:\d+/.test(s)) return s;
        if (/^(localhost|\[::1\]|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#]|$)/i.test(s)) return s;
        if (/^[^\s/?#]+\.[a-z0-9-]{2,}(:\d+)?([/?#]|$)/i.test(s)) return s;
        return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
      }

      function formatTabTitle(tab) {
        if (!tab) return "新标签页";
        const t = String(tab.title || "").trim();
        if (t && t !== "about:blank") return t;
        const u = String(tab.url || "").trim();
        if (!u || u === "about:blank") return "新标签页";
        try {
          const parsed = new URL(u);
          return parsed.host || u;
        } catch (_) {
          return u;
        }
      }

      return {
        apply(ctx) {
          ctx.effect(() => {
            const style = document.createElement("style");
            style.setAttribute("data-plugin-style", "ego-browser");
            style.textContent = STYLE_TEXT;
            document.head.appendChild(style);
            return () => style.remove();
          });

          const splitPane = ctx.get("splitPane");
          const embeddedWebview = ctx.get("embeddedWebview");
          const workbench = ctx.get("workbench");

          function notify(msg, tone) {
            if (workbench && typeof workbench.showToast === "function") {
              let text = String(msg == null ? "" : msg);
              if (tone === "error") text = text.replace(/^[a-z_]+:\s*/, "");
              workbench.showToast(text, tone || "info");
            }
          }

          function appendContextToComposer(chip, toastMsg) {
            if (workbench && typeof workbench.appendComposerContext === "function") {
              workbench.appendComposerContext(chip, toastMsg ? { toast: toastMsg } : undefined);
            } else if (toastMsg) {
              notify(toastMsg, "ok");
            }
          }

          // =========================================================================
          // Slot 1: "main" — Launcher Card (Dock Popover / Floating Window / Inline)
          // =========================================================================
          function BuiltinBrowserLauncher() {
            const isDesktop = Boolean(embeddedWebview && embeddedWebview.isSupported());
            const [embStatus, setEmbStatus] = useState(null);
            const [splitActive, setSplitActive] = useState(() =>
              Boolean(splitPane && splitPane.isActive())
            );

            const probeStatus = useCallback(async () => {
              if (embeddedWebview && embeddedWebview.isSupported()) {
                try {
                  const res = await embeddedWebview.status();
                  setEmbStatus(res);
                } catch (_) {}
              }
            }, []);

            useEffect(() => {
              void probeStatus();
            }, [probeStatus]);

            useEffect(() => {
              if (!splitPane || typeof splitPane.subscribe !== "function") return;
              let lastActive = Boolean(splitPane.isActive());
              return splitPane.subscribe(() => {
                const active = Boolean(splitPane.isActive());
                setSplitActive(active);
                if (active !== lastActive) {
                  lastActive = active;
                  void probeStatus();
                }
              });
            }, [probeStatus]);

            const openSplit = (opts) => {
              if (!splitPane) return;
              splitPane.open({
                engine: "embedded",
                locked: Boolean(opts?.locked),
                ts: Date.now(),
              });
            };

            const embTabCount = Array.isArray(embStatus?.tabs) ? embStatus.tabs.length : 0;
            const badge = !isDesktop
              ? { text: "桌面端生效", tone: "" }
              : embTabCount > 0
                ? { text: `内置浏览器 · ${embTabCount} 标签`, tone: "ok" }
                : { text: "内置 WebView2 已就绪", tone: "accent" };

            return h(
              "div",
              { className: "eb-root eb-mini", "data-testid": "ego-browser-launcher" },
              h(
                "div",
                { className: "eb-card" },
                h(
                  "div",
                  { className: "eb-head" },
                  h(
                    "div",
                    { className: "eb-head-left" },
                    h("span", { className: "eb-ico accent" }, svgIcon("globe", 15)),
                    h("h3", { className: "eb-title" }, "内置协同浏览器")
                  ),
                  h("span", { className: `eb-pill ${badge.tone}` }, badge.text)
                ),
                h(
                  "p",
                  { className: "eb-desc" },
                  "基于桌面端原生 Edge WebView2 子视图：支持多标签、独立登录态空间、元素点选引用、控制台与网络请求抓取、弹窗防卡死接管、单标签独立视口以及 orlo_browser_* AI 自动化。"
                ),
                h(
                  "div",
                  { className: "eb-row" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "btn btn-xs btn-primary eb-btn",
                      "data-testid": "ego-launcher-open-embedded-btn",
                      onClick: () => openSplit({ locked: false }),
                    },
                    splitActive ? "聚焦内置浏览器" : "打开内置浏览器"
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn",
                      onClick: () => openSplit({ locked: true }),
                    },
                    "录制锁定模式"
                  )
                )
              )
            );
          }

          // =========================================================================
          // Slot 2: "split_pane" / "floating" — Built-In WebView2 Browser Workspace
          // =========================================================================
          function BuiltinBrowserSplitView() {
            const isEmbDesktop = Boolean(embeddedWebview && embeddedWebview.isSupported());

            const slotRef = useRef(null);
            const spaceWrapRef = useRef(null);
            const vpWrapRef = useRef(null);
            const unmountedRef = useRef(false);

            const embActiveRef = useRef(false);
            const pickerPollTimerRef = useRef(0);
            const syncEmbeddedBoundsRef = useRef(null);
            const openEmbUrlFromLaunchRef = useRef(null);

            const initialParams = splitPane?.getLaunchParams?.() || null;
            const lastLaunchRef = useRef(initialParams);
            const pendingLaunchUrlRef = useRef(
              typeof initialParams?.url === "string" && initialParams.url.trim()
                ? initialParams.url.trim()
                : ""
            );

            const [manualLocked, setManualLocked] = useState(() =>
              Boolean(initialParams?.locked)
            );
            const [autoLockOnAi, setAutoLockOnAi] = useState(true);
            const [hostState, setHostState] = useState(() =>
              splitPane?.getHostState
                ? splitPane.getHostState()
                : {
                    surface: "split_pane",
                    surfaceRectKey: "",
                    aiTurning: false,
                    overlayOccluded: false,
                    dragging: false,
                    layoutMode: "split",
                    closing: false,
                  }
            );

            const [embState, setEmbState] = useState(() => ({
              supported: isEmbDesktop,
              active_space: "default",
              spaces: ["default", "dev"],
              active_tab_id: isEmbDesktop ? null : "preview-tab-1",
              tabs: isEmbDesktop
                ? []
                : [
                    {
                      tab_id: "preview-tab-1",
                      space: "default",
                      url: "about:blank",
                      title: "新标签页",
                    },
                  ],
              visible: false,
              locked: false,
              picker_active: false,
              console_error_count: 0,
              recent_dialogs: [],
              dialog_policy: "auto",
            }));
            const [urlDraft, setUrlDraft] = useState("");
            const [urlFocused, setUrlFocused] = useState(false);
            const urlFocusedRef = useRef(false);
            urlFocusedRef.current = urlFocused;
            const urlInputRef = useRef(null);
            const spacePopoverRef = useRef(null);
            const viewportPopoverRef = useRef(null);
            const embStatusSeqRef = useRef(0);
            const pickerInFlightRef = useRef(false);

            const [spaceMenuOpen, setSpaceMenuOpen] = useState(false);
            const [viewportMenuOpen, setViewportMenuOpen] = useState(false);
            const [newSpaceDraft, setNewSpaceDraft] = useState("");
            const [pickerActive, setPickerActive] = useState(false);
            const [consoleOpen, setConsoleOpen] = useState(false);
            const [drawerTab, setDrawerTab] = useState("console");
            const [consoleEntries, setConsoleEntries] = useState([]);
            const [networkEntries, setNetworkEntries] = useState([]);
            const [embBusy, setEmbBusy] = useState(false);

            const effectiveLocked = manualLocked || (autoLockOnAi && Boolean(hostState.aiTurning));
            const effectiveLockedRef = useRef(effectiveLocked);
            effectiveLockedRef.current = effectiveLocked;
            const aiLockActive = effectiveLocked && !manualLocked;
            const isHostDragging = Boolean(hostState.dragging);
            const effectiveOccluded = Boolean(
              hostState.overlayOccluded || isHostDragging
            );
            const effectiveOccludedRef = useRef(effectiveOccluded);
            effectiveOccludedRef.current = effectiveOccluded;

            const measureSlot = useCallback(() => {
              const el = slotRef.current;
              if (!el) return null;
              const r = el.getBoundingClientRect();
              if (r.width < 80 || r.height < 80) return null;
              let top = r.top;
              let height = r.height;
              let maxPopBottom = 0;
              for (const popEl of [spacePopoverRef.current, viewportPopoverRef.current]) {
                if (!popEl) continue;
                const pr = popEl.getBoundingClientRect();
                if (pr && pr.height > 0 && pr.bottom > maxPopBottom) {
                  maxPopBottom = pr.bottom;
                }
              }
              if (maxPopBottom > top - 2) {
                const inset = Math.ceil(maxPopBottom + 6 - top);
                if (inset > 0) {
                  top += inset;
                  height -= inset;
                }
              }
              if (height < 80) return null;
              return {
                x: r.left,
                y: top,
                width: r.width,
                height,
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
              };
            }, []);

            const clearPickerPoll = useCallback(() => {
              if (pickerPollTimerRef.current) {
                window.clearInterval(pickerPollTimerRef.current);
                pickerPollTimerRef.current = 0;
              }
            }, []);

            const hideNativeSurfaceNow = useCallback(() => {
              clearPickerPoll();
              if (embActiveRef.current && embeddedWebview && isEmbDesktop) {
                embActiveRef.current = false;
                void embeddedWebview.hideAll().catch(() => {});
              }
            }, [clearPickerPoll, isEmbDesktop]);

            // Subscribe to host split-pane state
            useEffect(() => {
              if (!splitPane || typeof splitPane.subscribe !== "function") return;
              const syncFromHost = () => {
                if (typeof splitPane.getHostState === "function") {
                  const next = splitPane.getHostState();
                  if (next.closing) {
                    hideNativeSurfaceNow();
                  } else if (
                    next.dragging &&
                    embActiveRef.current &&
                    embeddedWebview &&
                    isEmbDesktop
                  ) {
                    void embeddedWebview.syncBounds(null, false).catch(() => {});
                  }
                  setHostState((prev) =>
                    prev.surface === next.surface &&
                    prev.surfaceRectKey === next.surfaceRectKey &&
                    prev.aiTurning === next.aiTurning &&
                    prev.overlayOccluded === next.overlayOccluded &&
                    Boolean(prev.dragging) === Boolean(next.dragging) &&
                    prev.layoutMode === next.layoutMode &&
                    Boolean(prev.closing) === Boolean(next.closing)
                      ? prev
                      : next
                  );
                }
                if (typeof splitPane.getLaunchParams === "function") {
                  const lp = splitPane.getLaunchParams();
                  if (lp && lp !== lastLaunchRef.current) {
                    lastLaunchRef.current = lp;
                    if (typeof lp.locked === "boolean") {
                      setManualLocked(lp.locked);
                    }
                    const launchUrl =
                      typeof lp.url === "string" && lp.url.trim() ? lp.url.trim() : "";
                    if (launchUrl) {
                      pendingLaunchUrlRef.current = launchUrl;
                    }
                    if (lp.source === "ai" && embActiveRef.current) {
                      void syncEmbeddedBoundsRef.current?.(true);
                    }
                    if (launchUrl && embActiveRef.current) {
                      pendingLaunchUrlRef.current = "";
                      void openEmbUrlFromLaunchRef.current?.(launchUrl);
                    }
                  }
                }
              };
              syncFromHost();
              return splitPane.subscribe(syncFromHost);
            }, [hideNativeSurfaceNow, isEmbDesktop]);

            const prevClosingRef = useRef(Boolean(hostState.closing));
            useEffect(() => {
              const wasClosing = prevClosingRef.current;
              prevClosingRef.current = Boolean(hostState.closing);
              if (hostState.closing) {
                hideNativeSurfaceNow();
              } else if (
                wasClosing &&
                !unmountedRef.current &&
                isEmbDesktop &&
                !embActiveRef.current
              ) {
                embActiveRef.current = true;
                void syncEmbeddedBoundsRef.current?.();
              }
            }, [hostState.closing, hideNativeSurfaceNow, isEmbDesktop]);

            // Close Space / Viewport popovers on outside click / Escape
            useEffect(() => {
              if (!spaceMenuOpen && !viewportMenuOpen) return;
              const onDown = (e) => {
                const inSpace = spaceWrapRef.current && spaceWrapRef.current.contains(e.target);
                const inVp = vpWrapRef.current && vpWrapRef.current.contains(e.target);
                if (!inSpace) setSpaceMenuOpen(false);
                if (!inVp) setViewportMenuOpen(false);
              };
              const onKey = (e) => {
                if (e.key !== "Escape") return;
                let overlayOpen = false;
                try {
                  overlayOpen = Boolean(
                    document.querySelector("dialog[open], .sp-popover:popover-open")
                  );
                } catch (_) {
                  overlayOpen = Boolean(document.querySelector("dialog[open]"));
                }
                if (overlayOpen) return;
                e.stopImmediatePropagation();
                setSpaceMenuOpen(false);
                setViewportMenuOpen(false);
              };
              document.addEventListener("mousedown", onDown);
              document.addEventListener("keydown", onKey, true);
              return () => {
                document.removeEventListener("mousedown", onDown);
                document.removeEventListener("keydown", onKey, true);
              };
            }, [spaceMenuOpen, viewportMenuOpen]);

            const applyEmbState = useCallback((next) => {
              if (!next || unmountedRef.current) return;
              setEmbState(next);
              if (typeof next.picker_active === "boolean") {
                setPickerActive(next.picker_active);
              }
              if (!urlFocusedRef.current) {
                const activeTab = (next.tabs || []).find(
                  (t) => t.tab_id === next.active_tab_id
                );
                if (activeTab && typeof activeTab.url === "string") {
                  setUrlDraft(activeTab.url === "about:blank" ? "" : activeTab.url);
                } else if (!activeTab) {
                  setUrlDraft("");
                }
              }
            }, []);

            const syncEmbeddedBounds = useCallback(
              async (visibleOverride) => {
                if (
                  unmountedRef.current ||
                  !embeddedWebview ||
                  !isEmbDesktop ||
                  !embActiveRef.current
                ) {
                  return;
                }
                const hs = splitPane?.getHostState?.();
                if (hs?.closing) return;
                const occluded = Boolean(hs?.overlayOccluded || effectiveOccludedRef.current);
                const rect = measureSlot();
                const visible =
                  visibleOverride !== undefined
                    ? Boolean(visibleOverride) && !occluded && Boolean(rect)
                    : !occluded && Boolean(rect) && !document.hidden;
                try {
                  const res = await embeddedWebview.syncBounds(rect, visible);
                  applyEmbState(res);
                } catch (_) {}
              },
              [isEmbDesktop, measureSlot, applyEmbState]
            );
            syncEmbeddedBoundsRef.current = syncEmbeddedBounds;

            const refreshConsoleEntries = useCallback(
              async (clear) => {
                if (!embeddedWebview || !isEmbDesktop) {
                  if (clear) setConsoleEntries([]);
                  return;
                }
                try {
                  const res = await embeddedWebview.console({ clear: Boolean(clear) });
                  if (!unmountedRef.current) {
                    setConsoleEntries(Array.isArray(res?.entries) ? res.entries : []);
                    if (typeof res?.error_count === "number") {
                      setEmbState((prev) => ({
                        ...prev,
                        console_error_count: res.error_count,
                      }));
                    }
                  }
                } catch (_) {}
              },
              [isEmbDesktop]
            );

            const refreshNetworkEntries = useCallback(
              async (clear) => {
                if (!embeddedWebview || !isEmbDesktop || typeof embeddedWebview.network !== "function") {
                  if (clear) setNetworkEntries([]);
                  return;
                }
                try {
                  const res = await embeddedWebview.network({ clear: Boolean(clear) });
                  if (!unmountedRef.current) {
                    setNetworkEntries(Array.isArray(res?.entries) ? res.entries : []);
                  }
                } catch (_) {}
              },
              [isEmbDesktop]
            );

            // Mount & activate embedded WebView2
            useEffect(() => {
              if (!isEmbDesktop || !embeddedWebview) return;

              let cancelled = false;
              (async () => {
                await waitForSplitHostSettle(slotRef.current);
                if (cancelled || unmountedRef.current || splitPane?.getHostState?.()?.closing) {
                  return;
                }
                setEmbBusy(true);
                try {
                  const st = await embeddedWebview.status();
                  if (cancelled || unmountedRef.current || splitPane?.getHostState?.()?.closing) {
                    return;
                  }
                  const rect = measureSlot();
                  let next = st;
                  const activeSpaceTabs = (st?.tabs || []).filter(
                    (t) => t.space === (st.active_space || "default")
                  );
                  const pendingUrl = pendingLaunchUrlRef.current;
                  pendingLaunchUrlRef.current = "";
                  if (pendingUrl) {
                    const activeTab = activeSpaceTabs.find((t) => t.tab_id === st?.active_tab_id);
                    if (activeTab && (!activeTab.url || activeTab.url === "about:blank")) {
                      next = await embeddedWebview.navigate(pendingUrl, activeTab.tab_id);
                    } else {
                      next = await embeddedWebview.openTab({
                        space: st?.active_space || "default",
                        url: pendingUrl,
                        rect,
                        activate: true,
                      });
                    }
                  } else if (activeSpaceTabs.length === 0) {
                    next = await embeddedWebview.openTab({
                      space: st?.active_space || "default",
                      url: "about:blank",
                      rect,
                      activate: true,
                    });
                  }
                  if (cancelled || unmountedRef.current || splitPane?.getHostState?.()?.closing) {
                    void embeddedWebview.hideAll().catch(() => {});
                    return;
                  }
                  embActiveRef.current = true;
                  try {
                    const lockedSt = await embeddedWebview.setLocked(effectiveLockedRef.current);
                    if (lockedSt) next = lockedSt;
                  } catch (_) {}
                  if (cancelled || unmountedRef.current) return;
                  applyEmbState(next);
                  await syncEmbeddedBounds();
                } catch (err) {
                  if (!cancelled && !unmountedRef.current) {
                    notify(err?.message || String(err), "error");
                  }
                } finally {
                  if (!cancelled && !unmountedRef.current) setEmbBusy(false);
                }
              })();

              return () => {
                cancelled = true;
                clearPickerPoll();
                if (embActiveRef.current && embeddedWebview && isEmbDesktop) {
                  embActiveRef.current = false;
                  if (typeof embeddedWebview.setLocked === "function") {
                    void embeddedWebview.setLocked(false).catch(() => {});
                  }
                  void embeddedWebview.hideAll().catch(() => {});
                }
              };
            }, [isEmbDesktop, clearPickerPoll]);

            // Listen to Rust "wf:embedded-webview-event" live updates
            useEffect(() => {
              if (!isEmbDesktop || !embeddedWebview?.subscribe) return;
              let debounceId = 0;
              const unsubscribe = embeddedWebview.subscribe(() => {
                if (debounceId) window.clearTimeout(debounceId);
                debounceId = window.setTimeout(() => {
                  debounceId = 0;
                  const seq = ++embStatusSeqRef.current;
                  void embeddedWebview
                    .status()
                    .then((st) => {
                      if (seq === embStatusSeqRef.current) applyEmbState(st);
                    })
                    .catch(() => {});
                  if (consoleOpen) {
                    if (drawerTab === "network") {
                      void refreshNetworkEntries(false);
                    } else {
                      void refreshConsoleEntries(false);
                    }
                  }
                }, 80);
              });
              return () => {
                if (debounceId) window.clearTimeout(debounceId);
                if (typeof unsubscribe === "function") unsubscribe();
              };
            }, [
              isEmbDesktop,
              applyEmbState,
              consoleOpen,
              drawerTab,
              refreshConsoleEntries,
              refreshNetworkEntries,
            ]);

            // Propagate lock state into embedded WebView2
            useEffect(() => {
              if (!isEmbDesktop || !embeddedWebview || !embActiveRef.current) {
                return;
              }
              void embeddedWebview
                .setLocked(effectiveLocked)
                .then((st) => applyEmbState(st))
                .catch(() => {});
            }, [isEmbDesktop, effectiveLocked, applyEmbState]);

            // Sync embedded bounds whenever slot / viewport / occlusion / drawer changes
            useEffect(() => {
              if (!isEmbDesktop || !embeddedWebview) return;
              let rafId = 0;
              const schedule = () => {
                if (rafId) cancelAnimationFrame(rafId);
                rafId = requestAnimationFrame(() => {
                  void syncEmbeddedBounds();
                });
              };
              const el = slotRef.current;
              const host =
                el && typeof el.closest === "function" ? el.closest(".ade-split-host") : null;
              const ro =
                typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
              if (ro) {
                if (el) ro.observe(el);
                if (document.documentElement) ro.observe(document.documentElement);
              }
              const onTransitionEnd = (ev) => {
                if (
                  ev.propertyName === "width" ||
                  ev.propertyName === "transform" ||
                  ev.propertyName === "flex-basis"
                ) {
                  schedule();
                }
              };
              if (host) host.addEventListener("transitionend", onTransitionEnd);
              window.addEventListener("resize", schedule);
              window.addEventListener("focus", schedule);
              document.addEventListener("visibilitychange", schedule);
              schedule();
              return () => {
                if (rafId) cancelAnimationFrame(rafId);
                ro?.disconnect();
                if (host) host.removeEventListener("transitionend", onTransitionEnd);
                window.removeEventListener("resize", schedule);
                window.removeEventListener("focus", schedule);
                document.removeEventListener("visibilitychange", schedule);
              };
            }, [
              isEmbDesktop,
              syncEmbeddedBounds,
              effectiveOccluded,
              spaceMenuOpen,
              viewportMenuOpen,
              hostState.layoutMode,
              hostState.surfaceRectKey,
              consoleOpen,
            ]);

            // Poll picked element while visual picker is active
            useEffect(() => {
              clearPickerPoll();
              if (!pickerActive || !isEmbDesktop || !embeddedWebview) {
                return;
              }
              pickerPollTimerRef.current = window.setInterval(() => {
                if (pickerInFlightRef.current) return;
                pickerInFlightRef.current = true;
                void embeddedWebview
                  .pollPicked()
                  .then((res) => {
                    const picked = res?.picked;
                    if (!picked || unmountedRef.current || !pickerPollTimerRef.current) return;
                    clearPickerPoll();
                    setPickerActive(false);
                    void embeddedWebview.setPicker(false).catch(() => {});
                    const tag = String(picked.tag || "element").toLowerCase();
                    const selector = String(picked.selector || tag);
                    const textSnippet = String(picked.text || "").trim().slice(0, 220);
                    const htmlSnippet = String(picked.html_snippet || "").trim().slice(0, 360);
                    const lines = [
                      `URL: ${picked.url || ""}`,
                      `Selector: ${selector}`,
                      textSnippet ? `Text: ${textSnippet}` : "",
                      htmlSnippet ? `HTML: ${htmlSnippet}` : "",
                    ].filter(Boolean);
                    appendContextToComposer(
                      {
                        id: `browser:${selector}:${Date.now()}`,
                        kind: "browser",
                        label: `<${tag}> ${selector.slice(0, 36)}`,
                        value: picked.url || selector,
                        language: "text",
                        snippet: lines.join("\n"),
                      },
                      `已引用页面元素 <${tag}> 到对话输入框`
                    );
                  })
                  .catch(() => {})
                  .finally(() => {
                    pickerInFlightRef.current = false;
                  });
              }, 350);
              return () => clearPickerPoll();
            }, [pickerActive, isEmbDesktop, clearPickerPoll]);

            // Load console / network entries when drawer opens or tab changes
            useEffect(() => {
              if (!consoleOpen) return;
              if (drawerTab === "network") {
                void refreshNetworkEntries(false);
              } else {
                void refreshConsoleEntries(false);
              }
            }, [consoleOpen, drawerTab, refreshConsoleEntries, refreshNetworkEntries]);

            // Surface downloads so nothing lands on disk silently
            const lastDownloadKeyRef = useRef("");
            const lastDownload = embState && embState.last_download;
            useEffect(() => {
              if (!lastDownload) return;
              const key = `${lastDownload.seq ?? lastDownload.id ?? ""}:${lastDownload.state || ""}`;
              if (key === lastDownloadKeyRef.current) return;
              lastDownloadKeyRef.current = key;
              const rawTs = Number(lastDownload.ts || 0);
              const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
              if (tsMs && Date.now() - tsMs > 60000) return;
              const name = lastDownload.file_name || lastDownload.path || lastDownload.url || "文件";
              if (lastDownload.state === "started") {
                notify(`开始下载：${name}`, "info");
              } else if (lastDownload.state === "finished") {
                notify(`下载完成：${lastDownload.path || name}`, "ok");
              } else if (lastDownload.state === "failed") {
                notify(`下载失败：${name}`, "error");
              }
            }, [lastDownload]);

            // Surface intercepted JS dialogs (alert / confirm / prompt / beforeunload)
            const lastDialogSeqRef = useRef(0);
            const latestDialog =
              Array.isArray(embState?.recent_dialogs) && embState.recent_dialogs.length > 0
                ? embState.recent_dialogs[embState.recent_dialogs.length - 1]
                : null;
            useEffect(() => {
              if (!latestDialog || !latestDialog.seq) return;
              if (latestDialog.seq <= lastDialogSeqRef.current) return;
              lastDialogSeqRef.current = latestDialog.seq;
              const rawTs = Number(latestDialog.ts || 0);
              const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
              if (tsMs && Date.now() - tsMs > 60000) return;
              const actionTxt = latestDialog.accepted ? "已自动确认" : "已自动取消";
              const preview = String(latestDialog.message || "").trim().slice(0, 80);
              notify(
                `已安全接管页面 ${latestDialog.kind} 弹窗（${actionTxt}）${preview ? `：${preview}` : ""}`,
                "info"
              );
            }, [latestDialog]);

            // Master unmount cleanup
            useEffect(() => {
              unmountedRef.current = false;
              return () => {
                unmountedRef.current = true;
                hideNativeSurfaceNow();
                if (splitPane && typeof splitPane.setHeaderBadge === "function") {
                  splitPane.setHeaderBadge(null);
                }
              };
            }, [hideNativeSurfaceNow]);

            // Update host split-pane toolbar badge
            useEffect(() => {
              if (!splitPane || typeof splitPane.setHeaderBadge !== "function") return;
              if (!isEmbDesktop) {
                splitPane.setHeaderBadge({ text: "内置 · 预览", tone: "muted" });
              } else if (effectiveLocked) {
                splitPane.setHeaderBadge({ text: "内置 · 锁定", tone: "warn" });
              } else if (pickerActive) {
                splitPane.setHeaderBadge({ text: "点选元素中", tone: "accent" });
              } else if (embBusy) {
                splitPane.setHeaderBadge({ text: "加载中", tone: "accent" });
              } else if (embState?.visible) {
                splitPane.setHeaderBadge({ text: "内置 · 活跃", tone: "ok" });
              } else {
                splitPane.setHeaderBadge({ text: "内置浏览器", tone: "accent" });
              }
            }, [isEmbDesktop, effectiveLocked, pickerActive, embBusy, embState?.visible]);

            // =========================================================================
            // Interactive Handlers
            // =========================================================================
            const stopPickerIfActive = () => {
              if (!pickerActive) return;
              clearPickerPoll();
              setPickerActive(false);
              if (isEmbDesktop && embeddedWebview) {
                void embeddedWebview.setPicker(false).catch(() => {});
              }
            };

            const openEmbUrlFromLaunch = useCallback(
              async (rawUrl) => {
                const target = resolveNavigableInput(String(rawUrl || "").trim());
                if (!target) return;
                if (!isEmbDesktop || !embeddedWebview) {
                  setUrlDraft(target);
                  setEmbState((prev) => ({
                    ...prev,
                    tabs: prev.tabs.map((t) =>
                      t.tab_id === prev.active_tab_id
                        ? { ...t, url: target, title: formatTabTitle({ url: target }) }
                        : t
                    ),
                  }));
                  return;
                }
                try {
                  const st = await embeddedWebview.status();
                  const activeSpace = st?.active_space || "default";
                  const spaceList = (st?.tabs || []).filter(
                    (t) => !t.space || t.space === activeSpace
                  );
                  const curTab = spaceList.find((t) => t.tab_id === st?.active_tab_id);
                  let res;
                  if (curTab && (!curTab.url || curTab.url === "about:blank")) {
                    res = await embeddedWebview.navigate(target, curTab.tab_id);
                  } else {
                    res = await embeddedWebview.openTab({
                      space: activeSpace,
                      url: target,
                      rect: measureSlot(),
                      activate: true,
                    });
                  }
                  embActiveRef.current = true;
                  applyEmbState(res);
                  await syncEmbeddedBounds(true);
                } catch (err) {
                  notify(err?.message || String(err), "error");
                }
              },
              [isEmbDesktop, measureSlot, applyEmbState, syncEmbeddedBounds]
            );
            openEmbUrlFromLaunchRef.current = openEmbUrlFromLaunch;

            const handleEmbOpenExternal = async () => {
              const activeTab = (embState.tabs || []).find(
                (t) => t.tab_id === embState.active_tab_id
              );
              const candidateRaw =
                (activeTab && activeTab.url && activeTab.url !== "about:blank"
                  ? activeTab.url
                  : String(urlDraft || "").trim()) || "";
              if (!candidateRaw) {
                notify("当前没有可在外部浏览器打开的网址", "info");
                return;
              }
              const targetUrl = /^https?:\/\//i.test(candidateRaw)
                ? candidateRaw
                : resolveNavigableInput(candidateRaw);
              if (!/^https?:\/\//i.test(targetUrl)) {
                notify("仅支持在外部浏览器打开 http:// 或 https:// 网址", "info");
                return;
              }
              try {
                if (embeddedWebview && typeof embeddedWebview.openExternalUrl === "function") {
                  const res = await embeddedWebview.openExternalUrl(targetUrl);
                  if (res && res.ok === false) {
                    notify(res.error || "无法拉起外部浏览器", "error");
                  } else {
                    notify("已在系统默认外部浏览器中打开", "ok");
                  }
                } else {
                  window.open(targetUrl, "_blank", "noopener,noreferrer");
                }
              } catch (err) {
                notify(err?.message || "无法拉起外部浏览器", "error");
              }
            };

            const handleEmbNavigate = async (e) => {
              if (e && typeof e.preventDefault === "function") e.preventDefault();
              const rawInput = String(urlDraft || "").trim();
              if (!rawInput) return;
              const raw = resolveNavigableInput(rawInput);
              if (!isEmbDesktop || !embeddedWebview) {
                const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
                setUrlDraft(normalized);
                setEmbState((prev) => ({
                  ...prev,
                  tabs: prev.tabs.map((t) =>
                    t.tab_id === prev.active_tab_id
                      ? { ...t, url: normalized, title: formatTabTitle({ url: normalized }) }
                      : t
                  ),
                }));
                return;
              }
              try {
                const res = await embeddedWebview.navigate(raw, embState.active_tab_id);
                if (urlInputRef.current && typeof urlInputRef.current.blur === "function") {
                  urlInputRef.current.blur();
                }
                urlFocusedRef.current = false;
                applyEmbState(res);
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbHistory = async (dir) => {
              if (!isEmbDesktop || !embeddedWebview) {
                notify(`预览模式：${dir === "back" ? "后退" : dir === "forward" ? "前进" : "刷新"}`, "info");
                return;
              }
              try {
                const res = await embeddedWebview.history(dir, embState.active_tab_id);
                applyEmbState(res);
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbNewTab = async () => {
              if (!isEmbDesktop || !embeddedWebview) {
                const nextId = `preview-tab-${Date.now()}`;
                setEmbState((prev) => ({
                  ...prev,
                  active_tab_id: nextId,
                  tabs: [
                    ...prev.tabs,
                    {
                      tab_id: nextId,
                      space: prev.active_space,
                      url: "about:blank",
                      title: "新标签页",
                    },
                  ],
                }));
                setUrlDraft("");
                return;
              }
              try {
                const res = await embeddedWebview.openTab({
                  space: embState.active_space,
                  url: "about:blank",
                  rect: measureSlot(),
                  activate: true,
                });
                embActiveRef.current = true;
                applyEmbState(res);
                await syncEmbeddedBounds();
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbSwitchTab = async (tabId) => {
              if (!isEmbDesktop || !embeddedWebview) {
                setEmbState((prev) => {
                  const found = prev.tabs.find((t) => t.tab_id === tabId);
                  if (found) setUrlDraft(found.url === "about:blank" ? "" : found.url);
                  return { ...prev, active_tab_id: tabId };
                });
                return;
              }
              try {
                stopPickerIfActive();
                const res = await embeddedWebview.switchTab(tabId);
                applyEmbState(res);
                await syncEmbeddedBounds();
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbCloseTab = async (tabId) => {
              if (!isEmbDesktop || !embeddedWebview) {
                setEmbState((prev) => {
                  const remaining = prev.tabs.filter((t) => t.tab_id !== tabId);
                  const nextActive =
                    prev.active_tab_id === tabId
                      ? remaining[remaining.length - 1]?.tab_id || null
                      : prev.active_tab_id;
                  return { ...prev, tabs: remaining, active_tab_id: nextActive };
                });
                return;
              }
              try {
                stopPickerIfActive();
                let res = await embeddedWebview.closeTab(tabId);
                const activeSpace = res?.active_space || embState.active_space || "default";
                const left = (res?.tabs || []).filter((t) => (t.space || "default") === activeSpace);
                if (left.length === 0) {
                  res = await embeddedWebview.openTab({
                    space: activeSpace,
                    url: "about:blank",
                    rect: measureSlot(),
                    activate: true,
                  });
                }
                applyEmbState(res);
                await syncEmbeddedBounds();
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbSwitchSpace = async (spaceName) => {
              const clean = String(spaceName || "").trim();
              if (!clean) return;
              if (!SPACE_NAME_RE.test(clean)) {
                notify("空间名仅支持英文字母、数字、_ 与 -（1–32 个字符）", "error");
                return;
              }
              stopPickerIfActive();
              setSpaceMenuOpen(false);
              setNewSpaceDraft("");
              if (!isEmbDesktop || !embeddedWebview) {
                setEmbState((prev) => {
                  const spaces = prev.spaces.includes(clean)
                    ? prev.spaces
                    : [...prev.spaces, clean];
                  const existingTab = prev.tabs.find((t) => t.space === clean);
                  const nextTabId = existingTab ? existingTab.tab_id : `preview-tab-${Date.now()}`;
                  const tabs = existingTab
                    ? prev.tabs
                    : [
                        ...prev.tabs,
                        { tab_id: nextTabId, space: clean, url: "about:blank", title: `${clean} · 新标签页` },
                      ];
                  return { ...prev, active_space: clean, spaces, active_tab_id: nextTabId, tabs };
                });
                return;
              }
              try {
                const res = await embeddedWebview.switchSpace(clean, { rect: measureSlot() });
                embActiveRef.current = true;
                applyEmbState(res);
                await syncEmbeddedBounds();
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbTogglePicker = async () => {
              const next = !pickerActive;
              setPickerActive(next);
              if (!isEmbDesktop || !embeddedWebview) {
                if (next) {
                  notify("桌面端内置浏览器支持页面内可视化点选元素并引用到对话", "info");
                }
                return;
              }
              try {
                const res = await embeddedWebview.setPicker(next, embState.active_tab_id);
                applyEmbState(res);
                if (next) {
                  notify("点选模式已开启：请在右侧页面点击任意元素引用到对话", "info");
                }
              } catch (err) {
                setPickerActive(false);
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbScreenshot = async (opts) => {
              if (!isEmbDesktop || !embeddedWebview) {
                notify("桌面端内置浏览器支持一键截图保存至 runs/browser_captures/", "info");
                return;
              }
              setViewportMenuOpen(false);
              try {
                const payload =
                  opts && typeof opts === "object"
                    ? { tabId: embState.active_tab_id, ...opts }
                    : embState.active_tab_id;
                const res = await embeddedWebview.screenshot(payload);
                if (res?.ok) {
                  const dimLabel =
                    res.width && res.height ? ` (${res.width}×${res.height})` : "";
                  const offTag = res.offscreen ? "离屏" : "页面";
                  notify(
                    `已保存${offTag}截图${dimLabel}：${res.filename || "browser_captures"}`,
                    "ok"
                  );
                } else {
                  notify(res?.error || "截图失败", "error");
                }
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleEmbSetViewport = async (opts) => {
              if (!isEmbDesktop || !embeddedWebview || !embeddedWebview.setViewport) {
                notify("桌面端内置浏览器支持单标签独立视口分辨率切换与离屏渲染", "info");
                return;
              }
              setViewportMenuOpen(false);
              try {
                const next = await embeddedWebview.setViewport({
                  tabId: embState.active_tab_id,
                  ...(opts || {}),
                });
                applyEmbState(next);
                await syncEmbeddedBounds();
                const vp = next?.viewport;
                if (vp?.mode === "fixed" && vp.width && vp.height) {
                  notify(`已切换当前标签虚拟视口为 ${vp.width}×${vp.height}`, "ok");
                } else if (opts?.reset || opts?.mode === "auto") {
                  notify("已恢复当前标签自适应展开视图", "ok");
                }
              } catch (err) {
                notify(err?.message || String(err), "error");
              }
            };

            const handleQuoteDrawerLogs = () => {
              const activeTab = (embState.tabs || []).find(
                (t) => t.tab_id === embState.active_tab_id
              );
              if (drawerTab === "network") {
                if (networkEntries.length === 0) {
                  notify("当前暂无可引用的网络请求日志", "info");
                  return;
                }
                const list = networkEntries.slice(-15);
                const snippet = list
                  .map((e) => {
                    const base = `[${e.method || "GET"} ${e.status || 0} ${e.duration_ms ?? 0}ms] ${e.url || ""}`;
                    return e.response_excerpt ? `${base}\n  ${e.response_excerpt.slice(0, 200)}` : base;
                  })
                  .join("\n");
                appendContextToComposer(
                  {
                    id: `browser:network:${Date.now()}`,
                    kind: "browser",
                    label: `网络请求 (${list.length} 条)`,
                    value: activeTab?.url || "embedded-browser",
                    language: "text",
                    snippet,
                  },
                  `已引用 ${list.length} 条网络请求记录到对话输入框`
                );
                return;
              }

              const errors = consoleEntries.filter(
                (entry) => entry.level === "error" || entry.level === "network" || entry.level === "warn"
              );
              const list = errors.length > 0 ? errors : consoleEntries;
              if (list.length === 0) {
                notify("当前暂无可引用的控制台或网络日志", "info");
                return;
              }
              const snippet = list
                .slice(-15)
                .map((entry) =>
                  entry.status
                    ? `[${entry.level || "log"} HTTP ${entry.status}] ${entry.message || entry.url || ""}`
                    : `[${entry.level || "log"}] ${entry.message || ""}`
                )
                .join("\n");
              appendContextToComposer(
                {
                  id: `browser:console:${Date.now()}`,
                  kind: "browser",
                  label: `浏览器日志 (${list.length} 条)`,
                  value: activeTab?.url || "embedded-browser",
                  language: "text",
                  snippet,
                },
                `已引用 ${list.length} 条浏览器日志到对话输入框`
              );
            };

            // =========================================================================
            // Derived View Variables
            // =========================================================================
            const spaceTabs = (embState.tabs || []).filter(
              (t) => !t.space || t.space === embState.active_space
            );
            const activeEmbTab =
              (embState.tabs || []).find((t) => t.tab_id === embState.active_tab_id) || null;
            const tabLoading = Boolean(isEmbDesktop && activeEmbTab && activeEmbTab.loading);
            const canGoBack = Boolean(activeEmbTab) && activeEmbTab.can_go_back !== false;
            const canGoForward = Boolean(activeEmbTab) && activeEmbTab.can_go_forward !== false;
            const activeHost = (() => {
              const u = activeEmbTab && activeEmbTab.url;
              if (!u || u === "about:blank") return "";
              try {
                return new URL(u).host || u;
              } catch (_) {
                return u;
              }
            })();
            const knownSpaces = Array.from(
              new Set(["default", "dev", ...(embState.spaces || []), embState.active_space || "default"])
            );
            const consoleErrCount = Number(embState.console_error_count || 0);
            const dialogCount = Array.isArray(embState.recent_dialogs)
              ? embState.recent_dialogs.length
              : 0;

            const embStageHeading = !isEmbDesktop
              ? "内置浏览器（桌面端可用）"
              : isHostDragging
                ? activeEmbTab && activeEmbTab.title
                  ? activeEmbTab.title
                  : activeHost || "调整窗口位置中"
                : effectiveOccluded
                  ? "内置浏览器已临时避让顶层菜单/弹窗"
                  : !embState.active_tab_id
                    ? "暂无打开的标签页"
                    : "内置浏览器运行中";

            const embStageBody = !isEmbDesktop
              ? "当前为 Web 预览模式。在 Orlo 桌面端中，这里会直接显示内置浏览器页面：支持多空间保留登录状态、点选元素引用到对话、控制台与网络请求抓取、弹窗安全接管、单标签独立视口、截图，以及 AI 自动化操作。"
              : isHostDragging
                ? `${activeHost ? `${activeHost} · ` : ""}松开鼠标立即恢复画面显示。`
                : effectiveOccluded
                  ? "检测到弹窗、菜单或悬浮层打开，已自动暂隐浏览器页面防止遮挡；关闭后立即恢复显示。"
                  : !embState.active_tab_id
                    ? "点击标签栏右侧的 + 新建标签页，或在地址栏输入网址/关键词。"
                    : "页面加载中或处于空白页。可在上方地址栏输入网址或关键词。";

            return h(
              "div",
              {
                className: "eb-root eb-split",
                "data-testid": "ego-browser-split-view",
                "data-engine": "embedded",
              },
              // Row 1: Space Popover + Multi-Tab Strip
              h(
                "div",
                { className: "eb-top-row" },
                h(
                  "div",
                  { className: "eb-space-wrap", ref: spaceWrapRef },
                  h(
                    "button",
                    {
                      type: "button",
                      className: `eb-btn ${spaceMenuOpen ? "is-active" : ""}`,
                      "data-testid": "ego-emb-space-btn",
                      "aria-expanded": spaceMenuOpen,
                      disabled: aiLockActive,
                      title: `当前登录态空间：${embState.active_space || "default"}（点击切换或新建独立 Cookie 空间）`,
                      onClick: () => setSpaceMenuOpen((v) => !v),
                    },
                    svgIcon("layers", 12),
                    h("span", { className: "eb-space-label" }, embState.active_space || "default"),
                    svgIcon("chevron-down", 11)
                  ),
                  spaceMenuOpen
                    ? h(
                        "div",
                        {
                          className: "eb-space-popover",
                          ref: spacePopoverRef,
                          role: "menu",
                          "data-testid": "ego-emb-space-popover",
                        },
                        knownSpaces.map((sp) =>
                          h(
                            "button",
                            {
                              key: sp,
                              type: "button",
                              role: "menuitemradio",
                              "aria-checked": embState.active_space === sp,
                              className: `eb-space-item ${
                                embState.active_space === sp ? "is-active" : ""
                              }`,
                              "data-testid": `ego-emb-space-opt-${sp}`,
                              onClick: () => void handleEmbSwitchSpace(sp),
                            },
                            h("span", null, sp),
                            embState.active_space === sp
                              ? h("span", { className: "eb-pill accent" }, "当前")
                              : null
                          )
                        ),
                        h(
                          "form",
                          {
                            className: "eb-space-create",
                            onSubmit: (e) => {
                              e.preventDefault();
                              void handleEmbSwitchSpace(newSpaceDraft);
                            },
                          },
                          h("input", {
                            type: "text",
                            className: "eb-space-input mono",
                            "data-testid": "ego-emb-new-space-input",
                            placeholder: "新建空间（字母/数字/_-）",
                            "aria-label": "新建空间名称",
                            maxLength: 32,
                            "aria-invalid":
                              newSpaceDraft.trim() !== "" &&
                              !SPACE_NAME_RE.test(newSpaceDraft.trim()),
                            value: newSpaceDraft,
                            onChange: (e) => setNewSpaceDraft(e.target.value),
                          }),
                          h(
                            "button",
                            {
                              type: "submit",
                              className: "btn btn-xs btn-primary eb-btn",
                              "data-testid": "ego-emb-new-space-submit",
                              disabled: !SPACE_NAME_RE.test(newSpaceDraft.trim()),
                              title: "仅支持英文字母、数字、_ 与 -",
                            },
                            "新建"
                          )
                        )
                      )
                    : null
                ),
                h(
                  "div",
                  { className: "eb-tab-strip", role: "tablist", "aria-label": "浏览器标签页" },
                  spaceTabs.map((tab, tabIdx) => {
                    const active = tab.tab_id === embState.active_tab_id;
                    const label = formatTabTitle(tab);
                    const focusSiblingTab = (el, delta) => {
                      const strip = el && el.parentElement;
                      if (!strip) return;
                      const all = Array.from(strip.querySelectorAll('[role="tab"]'));
                      const i = all.indexOf(el);
                      const target = all[(i + delta + all.length) % all.length];
                      if (target && typeof target.focus === "function") target.focus();
                    };
                    return h(
                      "div",
                      {
                        key: tab.tab_id,
                        role: "tab",
                        "aria-selected": active,
                        "aria-disabled": aiLockActive || undefined,
                        tabIndex: active || (!embState.active_tab_id && tabIdx === 0) ? 0 : -1,
                        className: `eb-tab ${active ? "is-active" : ""}`,
                        "data-testid": `ego-emb-tab-${tab.tab_id}`,
                        title: `${label}${tab.url ? `\n${tab.url}` : ""}`,
                        onClick: () => {
                          if (!aiLockActive) void handleEmbSwitchTab(tab.tab_id);
                        },
                        onKeyDown: (e) => {
                          if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                            e.preventDefault();
                            focusSiblingTab(e.currentTarget, e.key === "ArrowRight" ? 1 : -1);
                          } else if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (!aiLockActive) void handleEmbSwitchTab(tab.tab_id);
                          } else if (e.key === "Delete") {
                            e.preventDefault();
                            if (!aiLockActive) void handleEmbCloseTab(tab.tab_id);
                          }
                        },
                      },
                      h("span", { className: "eb-tab-label" }, label),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "eb-tab-close",
                          tabIndex: -1,
                          disabled: aiLockActive,
                          "aria-label": `关闭标签 ${label}（Delete）`,
                          title: "关闭标签页",
                          onClick: (e) => {
                            e.stopPropagation();
                            void handleEmbCloseTab(tab.tab_id);
                          },
                        },
                        svgIcon("x", 10)
                      )
                    );
                  }),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn is-icon",
                      "data-testid": "ego-emb-new-tab-btn",
                      disabled: aiLockActive,
                      title: "新建标签页",
                      "aria-label": "新建标签页",
                      onClick: () => void handleEmbNewTab(),
                    },
                    svgIcon("plus", 12)
                  )
                )
              ),
              // Row 2: Back / Forward / Reload + Address Bar + Action Tools
              h(
                "div",
                { className: `eb-nav-row ${tabLoading ? "is-loading" : ""}` },
                h(
                  "div",
                  { className: "eb-split-bar-group" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn is-icon",
                      disabled: aiLockActive || !canGoBack,
                      title: "后退",
                      "aria-label": "后退",
                      onClick: () => void handleEmbHistory("back"),
                    },
                    svgIcon("back", 12)
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn is-icon",
                      disabled: aiLockActive || !canGoForward,
                      title: "前进",
                      "aria-label": "前进",
                      onClick: () => void handleEmbHistory("forward"),
                    },
                    svgIcon("forward", 12)
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `eb-btn is-icon ${tabLoading ? "eb-spin" : ""}`,
                      disabled: aiLockActive || !activeEmbTab,
                      title: tabLoading ? "页面加载中…（点击重新加载）" : "刷新页面",
                      "aria-label": "刷新页面",
                      onClick: () => void handleEmbHistory("reload"),
                    },
                    svgIcon("refresh", 11.5)
                  )
                ),
                h(
                  "form",
                  { className: "eb-url-form", onSubmit: handleEmbNavigate },
                  h("input", {
                    type: "text",
                    className: "eb-url-input mono",
                    "data-testid": "ego-emb-url-input",
                    ref: urlInputRef,
                    "aria-label": "地址栏",
                    readOnly: aiLockActive,
                    placeholder: aiLockActive
                      ? "AI 正在操作此页面，地址栏暂时锁定"
                      : "输入网址或搜索关键词后按 Enter",
                    value: urlDraft,
                    onFocus: (e) => {
                      urlFocusedRef.current = true;
                      setUrlFocused(true);
                      if (e.target && typeof e.target.select === "function") e.target.select();
                    },
                    onBlur: () => {
                      urlFocusedRef.current = false;
                      setUrlFocused(false);
                    },
                    onKeyDown: (e) => {
                      if (e.key === "Escape") {
                        const activeTab = (embState.tabs || []).find(
                          (t) => t.tab_id === embState.active_tab_id
                        );
                        setUrlDraft(
                          activeTab && activeTab.url && activeTab.url !== "about:blank"
                            ? activeTab.url
                            : ""
                        );
                        e.currentTarget.blur();
                      }
                    },
                    onChange: (e) => setUrlDraft(e.target.value),
                  })
                ),
                h(
                  "div",
                  { className: "eb-split-bar-group" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: `eb-btn has-label ${pickerActive ? "is-active" : ""}`,
                      "data-testid": "ego-emb-picker-btn",
                      "aria-pressed": pickerActive,
                      "aria-label": pickerActive ? "点选中，点击取消" : "点选页面元素",
                      disabled: aiLockActive,
                      title: "可视化点选页面元素并直接引用到左侧聊天输入框",
                      onClick: () => void handleEmbTogglePicker(),
                    },
                    svgIcon("crosshair", 12),
                    h("span", { className: "eb-btn-label" }, pickerActive ? "点选中…" : "点选元素")
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `eb-btn has-label ${consoleOpen ? "is-active" : ""}`,
                      "data-testid": "ego-emb-console-btn",
                      "aria-pressed": consoleOpen,
                      "aria-label":
                        consoleErrCount > 0 ? `日志（${consoleErrCount} 条报错）` : "日志",
                      title: "查看捕获的控制台输出与完整网络请求日志",
                      onClick: () => setConsoleOpen((v) => !v),
                    },
                    svgIcon("terminal", 12),
                    h("span", { className: "eb-btn-label" }, "日志"),
                    consoleErrCount > 0
                      ? h(
                          "span",
                          {
                            className: "eb-err-count mono",
                            "data-testid": "ego-emb-console-badge",
                          },
                          consoleErrCount
                        )
                      : null
                  ),
                  (() => {
                    const vp = (activeEmbTab && activeEmbTab.viewport) ||
                      embState.viewport || {
                        mode: "auto",
                        auto_fit: true,
                        effective_zoom: 1,
                      };
                    const isFixed = vp.mode === "fixed" && vp.width && vp.height;
                    const zoomPct = Math.round((vp.effective_zoom || 1) * 100);
                    const vpLabel = isFixed
                      ? `${vp.width}×${vp.height}`
                      : zoomPct < 99
                        ? `自适应 ${zoomPct}%`
                        : "自适应";
                    const vpTitle = isFixed
                      ? `当前标签虚拟视口 ${vp.width}×${vp.height}（预览缩放 ${zoomPct}%）· 点击切换或离屏截图`
                      : zoomPct < 99
                        ? `自适应展开视图 · 已自动缩放至 ${zoomPct}% 防止宽页面裁切`
                        : "跟随展开视图（按标签独立配置）· 点击切换虚拟分辨率或离屏截图";
                    const presets = [
                      { label: "桌面 1280×800", width: 1280, height: 800, mobile: false },
                      { label: "宽屏 1440×900", width: 1440, height: 900, mobile: false },
                      { label: "全高清 1920×1080", width: 1920, height: 1080, mobile: false },
                      { label: "移动端 390×844", width: 390, height: 844, mobile: true },
                    ];
                    return h(
                      "div",
                      { className: "eb-vp-wrap", ref: vpWrapRef },
                      h(
                        "button",
                        {
                          type: "button",
                          className: `eb-btn has-label ${isFixed || viewportMenuOpen ? "is-active" : ""}`,
                          "data-testid": "ego-emb-viewport-btn",
                          "aria-expanded": viewportMenuOpen,
                          "aria-label": vpTitle,
                          title: vpTitle,
                          onClick: () => {
                            setSpaceMenuOpen(false);
                            setViewportMenuOpen((v) => !v);
                          },
                        },
                        svgIcon("monitor", 12),
                        h("span", { className: "eb-btn-label mono" }, vpLabel)
                      ),
                      viewportMenuOpen
                        ? h(
                            "div",
                            {
                              className: "eb-vp-popover",
                              ref: viewportPopoverRef,
                              "data-testid": "ego-emb-viewport-popover",
                              role: "menu",
                            },
                            h(
                              "button",
                              {
                                type: "button",
                                className: `eb-space-item ${!isFixed ? "is-active" : ""}`,
                                onClick: () => void handleEmbSetViewport({ reset: true }),
                              },
                              h("span", null, "自适应视图（跟随窗口）"),
                              !isFixed ? svgIcon("check", 12) : null
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                className: `eb-space-item ${vp.auto_fit !== false ? "is-active" : ""}`,
                                onClick: () =>
                                  void handleEmbSetViewport({
                                    autoFit: vp.auto_fit === false,
                                  }),
                              },
                              h("span", null, "超宽页面自动缩放适配"),
                              vp.auto_fit !== false ? svgIcon("check", 12) : null
                            ),
                            h("div", { className: "eb-vp-section" }, "当前标签虚拟分辨率"),
                            ...presets.map((p) => {
                              const active =
                                isFixed && vp.width === p.width && vp.height === p.height;
                              return h(
                                "button",
                                {
                                  key: p.label,
                                  type: "button",
                                  className: `eb-space-item ${active ? "is-active" : ""}`,
                                  onClick: () =>
                                    void handleEmbSetViewport({
                                      mode: "fixed",
                                      width: p.width,
                                      height: p.height,
                                      mobile: p.mobile,
                                      autoFit: vp.auto_fit !== false,
                                    }),
                                },
                                h("span", null, p.label),
                                active ? svgIcon("check", 12) : null
                              );
                            }),
                            h("div", { className: "eb-vp-section" }, "离屏宽屏验证截图"),
                            h(
                              "button",
                              {
                                type: "button",
                                className: "eb-space-item",
                                onClick: () =>
                                  void handleEmbScreenshot({ width: 1440, height: 900 }),
                              },
                              h("span", null, "离屏截图 1440×900"),
                              h("span", { className: "eb-vp-meta" }, "PNG")
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                className: "eb-space-item",
                                onClick: () =>
                                  void handleEmbScreenshot({ width: 1920, height: 1080 }),
                              },
                              h("span", null, "离屏截图 1920×1080"),
                              h("span", { className: "eb-vp-meta" }, "PNG")
                            )
                          )
                        : null
                    );
                  })(),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn is-icon",
                      "data-testid": "ego-emb-shot-btn",
                      title: "截取当前页面 PNG 保存到 runs/browser_captures/",
                      "aria-label": "页面截图",
                      onClick: () => void handleEmbScreenshot(),
                    },
                    svgIcon("camera", 12)
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `eb-btn has-label ${manualLocked ? "is-warn-active" : ""}`,
                      "data-testid": "ego-lock-toggle-btn",
                      "aria-pressed": manualLocked,
                      "aria-label": manualLocked ? "解除录制锁定" : "开启录制锁定",
                      title: manualLocked
                        ? "当前处于录制锁定，点击解除锁定"
                        : "开启录制锁定：防误触页面，保留 AI 自动化",
                      onClick: () => setManualLocked((v) => !v),
                    },
                    svgIcon(manualLocked ? "lock" : "unlock", 12),
                    h("span", { className: "eb-btn-label" }, manualLocked ? "解锁" : "锁定")
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: `eb-btn has-label ${autoLockOnAi ? "is-active" : ""}`,
                      "data-testid": "ego-auto-lock-toggle-btn",
                      "aria-pressed": autoLockOnAi,
                      "aria-label": "AI 执行时自动锁定",
                      title: "AI 执行任务期间自动锁定页面输入，完成后自动解锁",
                      onClick: () => setAutoLockOnAi((v) => !v),
                    },
                    svgIcon("bot", 12),
                    h("span", { className: "eb-btn-label" }, "AI 自动锁")
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn has-label",
                      "data-testid": "ego-emb-open-external-btn",
                      disabled: !activeHost && !String(urlDraft || "").trim(),
                      title: activeHost
                        ? `在系统外部浏览器中打开 ${activeHost}`
                        : "在系统外部浏览器中打开当前网页",
                      "aria-label": "在外部浏览器打开当前网页",
                      onClick: () => void handleEmbOpenExternal(),
                    },
                    svgIcon("external", 12),
                    h("span", { className: "eb-btn-label" }, "外置打开")
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "eb-btn is-icon",
                      "data-testid": "ego-emb-devtools-btn",
                      title: "打开 Edge DevTools 开发者工具",
                      "aria-label": "打开开发者工具",
                      onClick: () => {
                        if (!isEmbDesktop || !embeddedWebview) {
                          notify("桌面端内置浏览器支持直接打开原生 Edge DevTools", "info");
                          return;
                        }
                        void embeddedWebview.openDevtools(embState.active_tab_id).catch(() => {});
                      },
                    },
                    svgIcon("code", 12)
                  )
                )
              ),
              // Lock Banner
              effectiveLocked
                ? h(
                    "div",
                    { className: "eb-lock-banner", "data-testid": "ego-lock-banner" },
                    h(
                      "span",
                      { className: "eb-lock-banner-text" },
                      h("span", { className: "eb-ico warn" }, svgIcon("shield", 13)),
                      h(
                        "span",
                        null,
                        manualLocked
                          ? "录制锁定已开启：已屏蔽浏览器鼠标键盘输入以防误触（AI / MCP 可继续执行）"
                          : "AI 正在执行任务：已自动锁定浏览器输入，完成后自动解锁"
                      )
                    ),
                    manualLocked
                      ? h(
                          "button",
                          {
                            type: "button",
                            className: "eb-btn",
                            onClick: () => setManualLocked(false),
                          },
                          "立即解锁"
                        )
                      : null
                  )
                : null,
              // Main Viewport Stage (measured by ResizeObserver)
              h(
                "div",
                { ref: slotRef, className: "eb-split-stage" },
                h(
                  "div",
                  { className: "eb-card eb-stage-card" },
                  h(
                    "div",
                    { className: "eb-head-left" },
                    h(
                      "span",
                      { className: `eb-ico ${effectiveLocked ? "warn" : "accent"}` },
                      svgIcon("globe", 16)
                    ),
                    h("h3", { className: "eb-title" }, embStageHeading)
                  ),
                  h("p", { className: "eb-desc" }, embStageBody)
                )
              ),
              // Bottom Console & Network Drawer (dual-tab)
              consoleOpen
                ? h(
                    "div",
                    {
                      className: "eb-console-drawer",
                      "data-testid": "ego-emb-console-drawer",
                    },
                    h(
                      "div",
                      { className: "eb-console-head" },
                      h(
                        "div",
                        { className: "eb-console-title" },
                        svgIcon("terminal", 12),
                        h(
                          "div",
                          { className: "eb-seg", role: "tablist", "aria-label": "诊断日志页签" },
                          h(
                            "button",
                            {
                              type: "button",
                              role: "tab",
                              "aria-selected": drawerTab === "console",
                              className: `eb-seg-btn ${drawerTab === "console" ? "is-active" : ""}`,
                              "data-testid": "ego-emb-drawer-console-tab",
                              onClick: () => setDrawerTab("console"),
                            },
                            `控制台 (${consoleEntries.length})`
                          ),
                          h(
                            "button",
                            {
                              type: "button",
                              role: "tab",
                              "aria-selected": drawerTab === "network",
                              className: `eb-seg-btn ${drawerTab === "network" ? "is-active" : ""}`,
                              "data-testid": "ego-emb-drawer-network-tab",
                              onClick: () => setDrawerTab("network"),
                            },
                            `网络 (${networkEntries.length})`
                          )
                        )
                      ),
                      h(
                        "div",
                        { className: "eb-split-bar-group" },
                        h(
                          "button",
                          {
                            type: "button",
                            className: "eb-btn",
                            "data-testid": "ego-emb-quote-errors-btn",
                            onClick: handleQuoteDrawerLogs,
                          },
                          drawerTab === "network" ? "引用网络到对话" : "引用报错到对话"
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            className: "eb-btn",
                            onClick: () =>
                              void (drawerTab === "network"
                                ? refreshNetworkEntries(false)
                                : refreshConsoleEntries(false)),
                          },
                          "刷新"
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            className: "eb-btn",
                            onClick: () =>
                              void (drawerTab === "network"
                                ? refreshNetworkEntries(true)
                                : refreshConsoleEntries(true)),
                          },
                          "清空"
                        ),
                        h(
                          "button",
                          {
                            type: "button",
                            className: "eb-btn is-icon",
                            "aria-label": "关闭日志抽屉",
                            onClick: () => setConsoleOpen(false),
                          },
                          svgIcon("x", 11)
                        )
                      )
                    ),
                    drawerTab === "network"
                      ? h(
                          "div",
                          { className: "eb-console-list mono" },
                          networkEntries.length === 0
                            ? h(
                                "div",
                                { className: "eb-console-empty" },
                                "暂无捕获的网络请求（自动记录页面内 fetch / XHR 请求状态码、耗时与文本/JSON 响应摘要）。"
                              )
                            : networkEntries.map((entry, idx) => {
                                const st = Number(entry.status || 0);
                                const tone =
                                  st >= 200 && st < 300
                                    ? "ok"
                                    : st >= 300 && st < 400
                                      ? "accent"
                                      : "error";
                                return h(
                                  "div",
                                  { key: `${entry.ts || idx}-${idx}`, className: "eb-console-row" },
                                  h("span", { className: `eb-console-lvl ${tone}` }, `${entry.method || "GET"} ${st || "ERR"}`),
                                  h(
                                    "div",
                                    { className: "eb-console-msg" },
                                    h(
                                      "div",
                                      null,
                                      `${entry.url || ""}${
                                        typeof entry.duration_ms === "number" ? ` (${entry.duration_ms}ms)` : ""
                                      }`
                                    ),
                                    entry.response_excerpt
                                      ? h("div", { className: "eb-net-excerpt" }, entry.response_excerpt)
                                      : entry.error
                                        ? h("div", { className: "eb-net-excerpt" }, entry.error)
                                        : null
                                  )
                                );
                              })
                        )
                      : h(
                          "div",
                          { className: "eb-console-list mono" },
                          consoleEntries.length === 0
                            ? h(
                                "div",
                                { className: "eb-console-empty" },
                                "暂无控制台输出或失败网络请求（支持自动捕获 console.*、onerror 与非 2xx fetch/XHR）。"
                              )
                            : consoleEntries.map((entry, idx) =>
                                h(
                                  "div",
                                  { key: `${entry.ts || idx}-${idx}`, className: "eb-console-row" },
                                  h(
                                    "span",
                                    {
                                      className: `eb-console-lvl ${String(
                                        entry.level || "log"
                                      ).toLowerCase()}`,
                                    },
                                    entry.level || "log"
                                  ),
                                  h(
                                    "span",
                                    { className: "eb-console-msg" },
                                    entry.status
                                      ? `[HTTP ${entry.status}] ${entry.message || entry.url || ""}`
                                      : entry.message || ""
                                  )
                                )
                              )
                        )
                  )
                : null,
              // Bottom status footer
              h(
                "div",
                {
                  className: "eb-statusbar",
                  "data-testid": "ego-statusbar",
                  role: "status",
                  "aria-live": "polite",
                },
                (() => {
                  let tone = "ok";
                  let text = "就绪";
                  if (!isEmbDesktop) {
                    tone = "";
                    text = "Web 预览模式";
                  } else if (effectiveLocked) {
                    tone = "warn";
                    text = manualLocked ? "录制锁定中" : "AI 操作中";
                  } else if (embBusy || tabLoading) {
                    tone = "busy";
                    text = "加载中…";
                  } else if (!activeEmbTab) {
                    tone = "";
                    text = "暂无标签页";
                  }
                  return [
                    h("span", { key: "dot", className: `eb-status-dot ${tone}`, "aria-hidden": true }),
                    h("span", { key: "txt", className: "eb-status-text" }, text),
                    h(
                      "span",
                      {
                        key: "host",
                        className: "eb-status-host mono",
                        title: activeEmbTab ? activeEmbTab.url : undefined,
                      },
                      activeHost
                    ),
                    dialogCount > 0
                      ? h(
                          "span",
                          {
                            key: "dlg",
                            className: "eb-status-meta",
                            title: `已安全拦截 ${dialogCount} 次页面弹窗（策略：${embState.dialog_policy || "auto"}）`,
                          },
                          svgIcon("shield", 10),
                          `弹窗 ${dialogCount}`
                        )
                      : null,
                    h(
                      "span",
                      { key: "meta", className: "eb-status-meta" },
                      svgIcon("layers", 10),
                      embState.active_space || "default"
                    ),
                  ];
                })()
              )
            );
          }

          ctx.slots.register({ name: "main" }, BuiltinBrowserLauncher);
          ctx.slots.register({ name: "split_pane" }, BuiltinBrowserSplitView);
          ctx.slots.register({ name: "floating" }, BuiltinBrowserSplitView);
        },
      };
    },
  });
})();
