// Orlo Reference Workbench Plugin: Project Mode (项目模式)
// Zero external dependencies; consumes React via host ModuleLoader and host SDK via ctx.get("workbench").
(function () {
  if (!window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== "function") {
    return;
  }

  window.__ModuleLoader__.load({
    id: "project-mode",
    factory: function (require) {
      const React = require("react");
      const { useCallback, useEffect, useMemo, useRef, useState } = React;
      const h = React.createElement;

      const STYLE_TEXT = `
        .pm-root {
          --pm-bg: var(--bg-canvas, #0f1115);
          --pm-surface: var(--surface-card, #161a21);
          --pm-elevated: var(--bg-elevated, #1c212b);
          --pm-text: var(--text, #e8ecf3);
          --pm-text-2: var(--text-secondary, color-mix(in srgb, var(--pm-text) 76%, transparent));
          --pm-muted: var(--text-muted, color-mix(in srgb, var(--pm-text) 52%, transparent));
          --pm-border: var(--border, color-mix(in srgb, var(--pm-text) 12%, transparent));
          --pm-border-soft: color-mix(in srgb, var(--pm-text) 7%, transparent);
          --pm-accent: var(--accent, #3b82f6);
          --pm-accent-soft: var(--accent-soft, color-mix(in srgb, var(--pm-accent) 13%, transparent));
          --pm-emerald: var(--emerald, #10b981);
          --pm-amber: var(--amber, #f59e0b);
          --pm-danger: var(--danger, #ef4444);
          --pm-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
          --pm-heading: var(--font-heading, var(--font-sans, inherit));
          --pm-radius-card: var(--radius-card, 12px);
          --pm-radius-ctrl: var(--radius-control, 8px);
          --pm-radius-chip: var(--radius-chip, 999px);

          container: pm-stage / inline-size;
          height: 100%;
          width: 100%;
          display: flex;
          flex-direction: column;
          min-height: 0;
          padding-bottom: 64px;
          overflow: hidden;
          background: transparent;
          color: var(--pm-text);
          font-size: 13px;
          box-sizing: border-box;
        }
        .pm-root * {
          box-sizing: border-box;
        }

        /* Restrained Architectural Header (inherits host [data-style] tokens) */
        .pm-banner {
          position: relative;
          flex-shrink: 0;
          padding: 16px 24px 14px;
          border-bottom: 1px solid var(--pm-border);
          background: color-mix(in srgb, var(--pm-surface) 88%, transparent);
          overflow: hidden;
        }
        .pm-banner-art {
          position: absolute;
          right: 16px;
          top: 50%;
          transform: translateY(-50%);
          width: 220px;
          height: 108px;
          pointer-events: none;
          opacity: 0.24;
          color: var(--pm-accent);
        }
        .pm-banner-inner {
          position: relative;
          z-index: 1;
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 16px;
          flex-wrap: wrap;
        }
        .pm-banner-left {
          min-width: 0;
          flex: 1 1 320px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .pm-eyebrow {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
          font-size: 10.5px;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: var(--pm-muted);
          font-weight: 600;
        }
        .pm-eyebrow-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: var(--pm-accent);
          flex-shrink: 0;
        }
        .pm-title-row {
          display: flex;
          align-items: baseline;
          gap: 10px;
          flex-wrap: wrap;
          min-width: 0;
        }
        .pm-title {
          margin: 0;
          font-family: var(--pm-heading);
          font-size: 20px;
          font-weight: 660;
          letter-spacing: -0.02em;
          line-height: 1.25;
          color: var(--pm-text);
          min-width: 0;
          text-wrap: balance;
        }
        .pm-meta-row {
          display: flex;
          align-items: center;
          gap: 10px;
          min-width: 0;
          font-size: 12px;
          color: var(--pm-muted);
        }
        .pm-path {
          font-family: var(--pm-mono);
          font-size: 11.5px;
          color: var(--pm-text-2);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .pm-banner-actions {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
          flex-wrap: wrap;
        }

        /* Hairline-divided tabular telemetry bar */
        .pm-telemetry-bar {
          position: relative;
          z-index: 1;
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          margin-top: 12px;
          padding-top: 10px;
          border-top: 1px solid var(--pm-border-soft);
          font-variant-numeric: tabular-nums;
        }
        .pm-telemetry-cell {
          display: flex;
          align-items: baseline;
          gap: 8px;
          padding: 0 12px;
          border-right: 1px solid var(--pm-border-soft);
          min-width: 0;
        }
        .pm-telemetry-cell:first-child {
          padding-left: 0;
        }
        .pm-telemetry-cell:last-child {
          border-right: none;
          padding-right: 0;
        }
        .pm-telemetry-label {
          font-size: 11px;
          color: var(--pm-muted);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .pm-telemetry-val {
          font-family: var(--pm-mono);
          font-size: 13px;
          font-weight: 600;
          color: var(--pm-text);
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
        }
        .pm-telemetry-val.is-accent {
          color: var(--pm-accent);
        }
        .pm-telemetry-val.is-emerald {
          color: var(--pm-emerald);
        }

        /* Shared Chips & Buttons */
        .pm-chip {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 3px 8px;
          border-radius: var(--pm-radius-chip);
          border: 1px solid var(--pm-border);
          background: color-mix(in srgb, var(--pm-elevated) 82%, transparent);
          color: var(--pm-text-2);
          font-size: 11px;
          font-weight: 500;
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
        }
        .pm-chip.mono {
          font-family: var(--pm-mono);
          font-variant-numeric: tabular-nums;
        }
        .pm-chip.accent {
          border-color: color-mix(in srgb, var(--pm-accent) 28%, transparent);
          background: var(--pm-accent-soft);
          color: var(--pm-accent);
        }
        .pm-chip.emerald {
          border-color: color-mix(in srgb, var(--pm-emerald) 30%, transparent);
          background: color-mix(in srgb, var(--pm-emerald) 12%, transparent);
          color: var(--pm-emerald);
        }
        .pm-chip.amber {
          border-color: color-mix(in srgb, var(--pm-amber) 30%, transparent);
          background: color-mix(in srgb, var(--pm-amber) 12%, transparent);
          color: var(--pm-amber);
        }
        .pm-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          height: 30px;
          padding: 0 11px;
          border-radius: var(--pm-radius-ctrl);
          border: 1px solid var(--pm-border);
          background: color-mix(in srgb, var(--pm-surface) 92%, transparent);
          color: var(--pm-text);
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
          transition: background 140ms ease, border-color 140ms ease, opacity 140ms ease;
        }
        .pm-btn:hover:not(:disabled) {
          background: color-mix(in srgb, var(--pm-text) 6%, var(--pm-surface));
          border-color: color-mix(in srgb, var(--pm-text) 22%, transparent);
        }
        .pm-btn:disabled {
          opacity: 0.52;
          cursor: not-allowed;
        }
        .pm-btn.sm {
          height: 25px;
          padding: 0 9px;
          font-size: 11.5px;
        }
        .pm-btn.ghost {
          background: transparent;
          border-color: transparent;
          color: var(--pm-text-2);
        }
        .pm-btn.ghost:hover:not(:disabled) {
          background: color-mix(in srgb, var(--pm-text) 7%, transparent);
          color: var(--pm-text);
        }
        .pm-btn.accent-outline {
          border-color: color-mix(in srgb, var(--pm-accent) 36%, transparent);
          background: var(--pm-accent-soft);
          color: var(--pm-accent);
        }
        .pm-btn.accent-outline:hover:not(:disabled) {
          background: color-mix(in srgb, var(--pm-accent) 20%, transparent);
        }

        /* Flat Horizontal Project Switcher Strip */
        .pm-strip {
          flex-shrink: 0;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px;
          padding: 8px 24px;
          border-bottom: 1px solid var(--pm-border);
          background: color-mix(in srgb, var(--pm-bg) 68%, transparent);
          overflow: visible;
        }
        .pm-proj-pill {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          height: 28px;
          padding: 0 10px;
          border-radius: var(--pm-radius-ctrl);
          border: 1px solid transparent;
          background: transparent;
          color: var(--pm-text-2);
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
          transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
        }
        .pm-proj-pill:hover {
          background: color-mix(in srgb, var(--pm-text) 6%, transparent);
          color: var(--pm-text);
        }
        .pm-proj-pill.active {
          background: var(--pm-accent-soft);
          border-color: color-mix(in srgb, var(--pm-accent) 32%, transparent);
          color: var(--pm-accent);
          font-weight: 600;
        }
        .pm-proj-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: var(--pm-muted);
          flex-shrink: 0;
        }
        .pm-proj-dot.git {
          background: var(--pm-emerald);
        }
        .pm-strip-sep {
          width: 1px;
          height: 16px;
          background: var(--pm-border);
          margin: 0 4px;
          flex-shrink: 0;
        }

        /* Borderless Flat 2-Column Hairline Ledger */
        .pm-scroll {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          overflow-x: hidden;
          scrollbar-gutter: stable;
        }
        .pm-ledger {
          display: grid;
          grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
          min-height: 100%;
          padding-bottom: 84px;
        }
        @container pm-stage (max-width: 720px) {
          .pm-banner {
            padding: 14px 16px 12px;
          }
          .pm-banner-art {
            display: none;
          }
          .pm-strip {
            padding: 8px 16px;
          }
          .pm-section {
            padding: 14px 16px 16px;
          }
          .pm-telemetry-bar {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            row-gap: 8px;
          }
          .pm-telemetry-cell:nth-child(2n) {
            border-right: none;
            padding-right: 0;
          }
          .pm-telemetry-cell:nth-child(2n + 1) {
            padding-left: 0;
          }
          .pm-ledger {
            grid-template-columns: minmax(0, 1fr);
          }
          .pm-col-left {
            border-right: none;
            border-bottom: 1px solid var(--pm-border);
          }
        }
        .pm-col {
          min-width: 0;
          display: flex;
          flex-direction: column;
        }
        .pm-col-left {
          border-right: 1px solid var(--pm-border);
        }
        .pm-section {
          padding: 16px 24px 18px;
          border-bottom: 1px solid var(--pm-border);
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .pm-section:last-child {
          border-bottom: none;
        }
        .pm-sec-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          min-width: 0;
        }
        .pm-sec-title-wrap {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }
        .pm-sec-title {
          margin: 0;
          font-size: 12.5px;
          font-weight: 650;
          letter-spacing: 0.01em;
          color: var(--pm-text);
          white-space: nowrap;
          flex-shrink: 0;
        }
        .pm-sec-sub {
          font-size: 11.5px;
          color: var(--pm-muted);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .pm-list {
          display: flex;
          flex-direction: column;
        }
        .pm-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 8px 4px;
          border-bottom: 1px solid var(--pm-border-soft);
          min-width: 0;
          transition: background 120ms ease;
        }
        .pm-row:last-child {
          border-bottom: none;
        }
        .pm-row:hover {
          background: color-mix(in srgb, var(--pm-text) 3.5%, transparent);
        }
        .pm-row-main {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          flex: 1;
        }
        .pm-row-text {
          display: flex;
          flex-direction: column;
          gap: 2px;
          min-width: 0;
          flex: 1;
        }
        .pm-row-title {
          font-size: 12.5px;
          font-weight: 500;
          color: var(--pm-text);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .pm-row-title.mono {
          font-family: var(--pm-mono);
          font-size: 12px;
          font-weight: 450;
        }
        .pm-row-sub {
          font-size: 11px;
          color: var(--pm-muted);
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .pm-row-actions {
          display: flex;
          align-items: center;
          gap: 8px;
          padding-right: 4px;
          flex-shrink: 0;
        }

        /* Git Status Letters & Diff Numbers */
        .pm-git-badge {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 19px;
          height: 19px;
          border-radius: 5px;
          font-family: var(--pm-mono);
          font-size: 11px;
          font-weight: 700;
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
        }
        .pm-git-badge.st-M {
          background: color-mix(in srgb, var(--pm-amber) 16%, transparent);
          color: var(--pm-amber);
        }
        .pm-git-badge.st-A {
          background: color-mix(in srgb, var(--pm-emerald) 16%, transparent);
          color: var(--pm-emerald);
        }
        .pm-git-badge.st-D {
          background: color-mix(in srgb, var(--pm-danger) 16%, transparent);
          color: var(--pm-danger);
        }
        .pm-git-badge.st-R {
          background: var(--pm-accent-soft);
          color: var(--pm-accent);
        }
        .pm-git-badge.st-U {
          background: color-mix(in srgb, var(--pm-text) 10%, transparent);
          color: var(--pm-muted);
        }
        .pm-stat-add {
          font-family: var(--pm-mono);
          font-variant-numeric: tabular-nums;
          font-size: 11px;
          color: var(--pm-emerald);
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
        }
        .pm-stat-del {
          font-family: var(--pm-mono);
          font-variant-numeric: tabular-nums;
          font-size: 11px;
          color: var(--pm-danger);
          white-space: nowrap;
          flex-shrink: 0;
          line-height: 1;
        }

        /* Inputs */
        .pm-input-row {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .pm-input {
          flex: 1;
          min-width: 0;
          height: 29px;
          padding: 0 10px;
          border-radius: var(--pm-radius-ctrl);
          border: 1px solid var(--pm-border);
          background: color-mix(in srgb, var(--pm-surface) 90%, transparent);
          color: var(--pm-text);
          font-size: 12px;
          outline: none;
          transition: border-color 140ms ease;
        }
        .pm-input::placeholder {
          color: var(--pm-muted);
        }
        .pm-input:focus {
          border-color: var(--pm-accent);
        }

        /* Thread Status Dot */
        .pm-status-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          flex-shrink: 0;
          background: var(--pm-muted);
        }
        .pm-status-dot.live {
          background: var(--pm-emerald);
        }
        .pm-status-dot.warn {
          background: var(--pm-amber);
        }
        .pm-status-dot.err {
          background: var(--pm-danger);
        }

        /* Empty States */
        .pm-empty {
          padding: 14px 4px;
          font-size: 12px;
          color: var(--pm-muted);
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .pm-zero-state {
          flex: 1;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 12px;
          padding: 40px 24px;
          text-align: center;
        }
        .pm-zero-state h3 {
          margin: 0;
          font-size: 16px;
          font-weight: 650;
          color: var(--pm-text);
        }
        .pm-zero-state p {
          margin: 0;
          max-width: 420px;
          font-size: 12.5px;
          line-height: 1.6;
          color: var(--pm-muted);
        }
      `;

      function formatRelTime(iso) {
        if (!iso) return "";
        const ts = Date.parse(iso);
        if (!Number.isFinite(ts)) return "";
        const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (diffSec < 60) return "刚刚";
        if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
        if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
        return `${Math.floor(diffSec / 86400)} 天前`;
      }

      function BlueprintArtwork() {
        return h(
          "svg",
          {
            className: "pm-banner-art",
            viewBox: "0 0 240 120",
            fill: "none",
            "aria-hidden": "true",
          },
          h("defs", null,
            h("pattern", { id: "pm-grid", width: "16", height: "16", patternUnits: "userSpaceOnUse" },
              h("path", { d: "M 16 0 L 0 0 0 16", stroke: "currentColor", strokeWidth: "0.6", strokeOpacity: "0.28" })
            )
          ),
          h("rect", { x: "8", y: "8", width: "224", height: "104", rx: "10", fill: "url(#pm-grid)", stroke: "currentColor", strokeOpacity: "0.22", strokeWidth: "0.9" }),
          h("circle", { cx: "168", cy: "60", r: "34", stroke: "currentColor", strokeWidth: "1", strokeOpacity: "0.34", strokeDasharray: "3 4" }),
          h("circle", { cx: "168", cy: "60", r: "18", stroke: "currentColor", strokeWidth: "1.1", strokeOpacity: "0.52" }),
          h("path", { d: "M42 78 L96 78 L124 44 L168 44", stroke: "currentColor", strokeWidth: "1.25", strokeOpacity: "0.62", strokeLinecap: "round", strokeLinejoin: "round" }),
          h("path", { d: "M96 78 L124 78 L150 60", stroke: "currentColor", strokeWidth: "1", strokeOpacity: "0.4", strokeLinecap: "round" }),
          h("circle", { cx: "42", cy: "78", r: "3.5", fill: "currentColor", fillOpacity: "0.7" }),
          h("circle", { cx: "96", cy: "78", r: "3.5", fill: "currentColor", fillOpacity: "0.7" }),
          h("circle", { cx: "124", cy: "44", r: "3.5", fill: "currentColor", fillOpacity: "0.7" }),
          h("circle", { cx: "168", cy: "60", r: "4.5", fill: "currentColor", fillOpacity: "0.88" })
        );
      }

      return {
        apply(ctx) {
          const wb = ctx.get("workbench");

          ctx.effect(() => {
            const style = document.createElement("style");
            style.setAttribute("data-dsh-style", "project-mode");
            style.textContent = STYLE_TEXT;
            document.head.appendChild(style);
            return () => {
              style.remove();
            };
          });

          function ProjectModeWorkbench() {
            const [snap, setSnap] = useState(() => (wb ? wb.getSnapshot() : {
              theme: "dark",
              style: "apple",
              selectedProjectId: "",
              projects: [],
              activeThreadId: null,
              threads: [],
              workflows: [],
              runs: [],
              bots: [],
              acpProviders: [],
            }));

            const [selectedWorktree, setSelectedWorktree] = useState("");
            const [diffData, setDiffData] = useState(null);
            const [diffLoading, setDiffLoading] = useState(false);
            const [worktrees, setWorktrees] = useState([]);
            const [wtLoading, setWtLoading] = useState(false);
            const [newWtName, setNewWtName] = useState("");
            const [creatingWt, setCreatingWt] = useState(false);

            const [fileQuery, setFileQuery] = useState("");
            const [fileItems, setFileItems] = useState([]);
            const [fileLoading, setFileLoading] = useState(false);

            const [wfFilter, setWfFilter] = useState("");
            const [runningActionId, setRunningActionId] = useState(null);
            const [refreshNonce, setRefreshNonce] = useState(0);
            const fileReqSeqRef = useRef(0);

            useEffect(() => {
              if (!wb) return undefined;
              setSnap(wb.getSnapshot());
              return wb.subscribe(() => {
                setSnap(wb.getSnapshot());
              });
            }, []);

            const projects = Array.isArray(snap.projects) ? snap.projects : [];

            useEffect(() => {
              if (!wb) return;
              wb.setNavBadge(projects.length > 0 ? projects.length : null);
            }, [projects.length]);

            const activeProject = useMemo(() => {
              if (projects.length === 0) return null;
              const matched = projects.find((p) => p.id === snap.selectedProjectId);
              return matched || projects[0];
            }, [projects, snap.selectedProjectId]);

            useEffect(() => {
              setSelectedWorktree("");
              setNewWtName("");
              setFileQuery("");
            }, [activeProject ? activeProject.id : ""]);

            const fetchGitState = useCallback(async () => {
              if (!wb || !activeProject) {
                setDiffData(null);
                setWorktrees([]);
                return;
              }
              if (!activeProject.is_git) {
                setDiffData({ nonGit: true, files: [], total_additions: 0, total_deletions: 0 });
                setWorktrees([]);
                return;
              }
              setDiffLoading(true);
              setWtLoading(true);
              try {
                const [diffRes, wtRes] = await Promise.allSettled([
                  wb.api.listProjectDiffFiles(activeProject.id, selectedWorktree || undefined),
                  wb.api.listWorktrees(activeProject.id),
                ]);
                if (diffRes.status === "fulfilled") {
                  setDiffData(diffRes.value);
                } else {
                  setDiffData({ error: diffRes.reason?.message || "读取 Git 变更失败", files: [], total_additions: 0, total_deletions: 0 });
                }
                if (wtRes.status === "fulfilled") {
                  setWorktrees(Array.isArray(wtRes.value?.worktrees) ? wtRes.value.worktrees : []);
                } else {
                  setWorktrees([]);
                }
              } finally {
                setDiffLoading(false);
                setWtLoading(false);
              }
            }, [activeProject ? activeProject.id : "", activeProject ? activeProject.is_git : false, selectedWorktree]);

            useEffect(() => {
              void fetchGitState();
            }, [fetchGitState, refreshNonce]);

            useEffect(() => {
              if (!wb || !activeProject) {
                setFileItems([]);
                return undefined;
              }
              const seq = ++fileReqSeqRef.current;
              const timer = window.setTimeout(async () => {
                setFileLoading(true);
                try {
                  const res = await wb.api.listProjectFiles(activeProject.id, {
                    q: fileQuery.trim() || undefined,
                    worktreePath: selectedWorktree || undefined,
                    limit: 24,
                  });
                  if (seq === fileReqSeqRef.current) {
                    setFileItems(Array.isArray(res?.files) ? res.files : []);
                  }
                } catch {
                  if (seq === fileReqSeqRef.current) setFileItems([]);
                } finally {
                  if (seq === fileReqSeqRef.current) setFileLoading(false);
                }
              }, 160);
              return () => window.clearTimeout(timer);
            }, [activeProject ? activeProject.id : "", selectedWorktree, fileQuery, refreshNonce]);

            const projectThreads = useMemo(() => {
              if (!activeProject) return [];
              const list = Array.isArray(snap.threads) ? snap.threads : [];
              return list
                .filter((t) => t.project_id === activeProject.id)
                .slice()
                .sort((a, b) => {
                  const ta = Date.parse(a.updated_at || a.created_at || "") || 0;
                  const tb = Date.parse(b.updated_at || b.created_at || "") || 0;
                  return tb - ta;
                });
            }, [snap.threads, activeProject ? activeProject.id : ""]);

            const filteredWorkflows = useMemo(() => {
              const list = Array.isArray(snap.workflows) ? snap.workflows : [];
              const q = wfFilter.trim().toLowerCase();
              if (!q) return list;
              return list.filter((wf) => {
                const hay = `${wf.name || ""} ${wf.id || ""} ${wf.description || ""} ${(wf.tags || []).join(" ")}`.toLowerCase();
                return hay.includes(q);
              });
            }, [snap.workflows, wfFilter]);

            const handlePickProject = async () => {
              if (!wb) return;
              const created = await wb.pickAndAddProject();
              if (created && created.id) {
                wb.selectProject(created.id);
                wb.showToast(`已添加项目「${created.name || created.id}」`, "ok");
              }
            };

            const handleCreateWorktree = async (e) => {
              e.preventDefault();
              if (!wb || !activeProject || !activeProject.is_git) return;
              const clean = newWtName.trim();
              if (!clean) {
                wb.showToast("请输入 Worktree 任务分支名称", "error");
                return;
              }
              setCreatingWt(true);
              try {
                await wb.api.createWorktree(activeProject.id, clean);
                setNewWtName("");
                wb.showToast(`已创建隔离分支 ${clean}`, "ok");
                setRefreshNonce((n) => n + 1);
              } catch (err) {
                wb.showToast(err?.message || "创建 Worktree 失败", "error");
              } finally {
                setCreatingWt(false);
              }
            };

            const handleRunQuickAction = async (act) => {
              if (!wb || !activeProject) return;
              setRunningActionId(act.id);
              try {
                const res = await wb.api.runQuickAction(activeProject.id, act.id, selectedWorktree || undefined);
                const ok = res?.exit_code === 0 || res?.ok !== false;
                wb.showToast(
                  ok ? `快捷命令「${act.label}」执行完成` : `快捷命令「${act.label}」返回异常`,
                  ok ? "ok" : "error"
                );
                setRefreshNonce((n) => n + 1);
              } catch (err) {
                wb.showToast(err?.message || `执行「${act.label}」失败`, "error");
              } finally {
                setRunningActionId(null);
              }
            };

            if (!wb) {
              return h("div", { className: "pm-root" },
                h("div", { className: "pm-zero-state" },
                  h("h3", null, "宿主未提供 workbench SDK"),
                  h("p", null, "请升级 Orlo 宿主后再打开「项目模式」工作台。")
                )
              );
            }

            if (!activeProject) {
              return h("div", { className: "pm-root", "data-testid": "project-mode-root" },
                h("div", { className: "pm-banner" },
                  h(BlueprintArtwork),
                  h("div", { className: "pm-banner-inner" },
                    h("div", { className: "pm-banner-left" },
                      h("div", { className: "pm-eyebrow" },
                        h("span", { className: "pm-eyebrow-dot" }),
                        h("span", null, "PROJECT FOCUS WORKBENCH")
                      ),
                      h("h2", { className: "pm-title" }, "项目模式"),
                      h("div", { className: "pm-meta-row" },
                        h("span", null, "单工程深度聚焦工作台 · 集中掌控代码树、Git 变更、Worktree 与专属会话")
                      )
                    )
                  )
                ),
                h("div", { className: "pm-zero-state" },
                  h("h3", null, "尚未登记本地工程目录"),
                  h("p", null, "添加一个 Git 仓库或本地工作目录，即可在此聚焦查看文件变更、隔离分支、专属会话与工作流。"),
                  h("button", {
                    type: "button",
                    className: "pm-btn btn-primary",
                    "data-testid": "pm-add-project-btn",
                    onClick: () => void handlePickProject(),
                  }, "+ 添加首个项目")
                )
              );
            }

            const diffFiles = Array.isArray(diffData?.files) ? diffData.files : [];
            const activeBranch = diffData?.branch || activeProject.default_branch || "main";
            const totalAdd = diffData?.total_additions || 0;
            const totalDel = diffData?.total_deletions || 0;
            const quickActions = Array.isArray(activeProject.quick_actions) ? activeProject.quick_actions : [];

            return h("div", { className: "pm-root", "data-testid": "project-mode-root" },
              // 1. Editorial Micro-Poster Banner
              h("section", { className: "pm-banner" },
                h(BlueprintArtwork),
                h("div", { className: "pm-banner-inner" },
                  h("div", { className: "pm-banner-left" },
                    h("div", { className: "pm-eyebrow" },
                      h("span", { className: "pm-eyebrow-dot" }),
                      h("span", null, "PROJECT FOCUS WORKBENCH"),
                      activeProject.is_git
                        ? h("span", { className: "pm-chip emerald mono" }, activeBranch)
                        : h("span", { className: "pm-chip" }, "本地目录"),
                      selectedWorktree && h("span", { className: "pm-chip accent mono" }, "Worktree 视图")
                    ),
                    h("div", { className: "pm-title-row" },
                      h("h2", { className: "pm-title", title: activeProject.name || activeProject.id }, activeProject.name || activeProject.id),
                      !activeProject.exists && h("span", { className: "pm-chip amber" }, "路径不存在")
                    ),
                    h("div", { className: "pm-meta-row" },
                      h("span", { className: "pm-path", title: selectedWorktree || activeProject.path }, selectedWorktree || activeProject.path),
                      activeProject.description && h("span", { className: "pm-sec-sub", title: activeProject.description }, "· " + activeProject.description)
                    )
                  ),
                  h("div", { className: "pm-banner-actions" },
                    h("button", {
                      type: "button",
                      className: "pm-btn btn-primary",
                      "data-testid": "pm-new-thread-btn",
                      onClick: () => wb.startNewThread({ projectId: activeProject.id, useWorktree: false }),
                    }, "新建项目对话"),
                    h("button", {
                      type: "button",
                      className: "pm-btn accent-outline",
                      "data-testid": "pm-new-worktree-thread-btn",
                      disabled: !activeProject.is_git,
                      title: activeProject.is_git ? "在独立 Git Worktree 分支发起隔离对话" : "仅 Git 仓库支持 Worktree 隔离对话",
                      onClick: () => wb.startNewThread({ projectId: activeProject.id, useWorktree: true }),
                    }, "新建 Worktree 隔离对话"),
                    h("button", {
                      type: "button",
                      className: "pm-btn",
                      "data-testid": "pm-refresh-btn",
                      onClick: () => setRefreshNonce((n) => n + 1),
                    }, diffLoading || wtLoading ? "刷新中…" : "刷新")
                  )
                ),
                h("div", { className: "pm-telemetry-bar", "aria-label": "当前项目运行概览" },
                  h("div", { className: "pm-telemetry-cell" },
                    h("span", { className: "pm-telemetry-label" }, "未提交变更"),
                    h("span", { className: `pm-telemetry-val ${diffFiles.length > 0 ? "is-accent" : ""}` },
                      activeProject.is_git ? `${diffFiles.length}` : "—"
                    )
                  ),
                  h("div", { className: "pm-telemetry-cell" },
                    h("span", { className: "pm-telemetry-label" }, "隔离分支"),
                    h("span", { className: "pm-telemetry-val" }, activeProject.is_git ? `${worktrees.length}` : "—")
                  ),
                  h("div", { className: "pm-telemetry-cell" },
                    h("span", { className: "pm-telemetry-label" }, "项目会话"),
                    h("span", { className: "pm-telemetry-val is-emerald" }, `${projectThreads.length}`)
                  ),
                  h("div", { className: "pm-telemetry-cell" },
                    h("span", { className: "pm-telemetry-label" }, "可用工作流"),
                    h("span", { className: "pm-telemetry-val" }, `${filteredWorkflows.length}`)
                  )
                )
              ),

              // 2. Flat Horizontal Project Switcher Strip
              h("nav", { className: "pm-strip", "aria-label": "项目切换" },
                projects.map((p) =>
                  h("button", {
                    key: p.id,
                    type: "button",
                    className: `pm-proj-pill ${p.id === activeProject.id ? "active" : ""}`,
                    "data-testid": `pm-proj-pill-${p.id}`,
                    title: p.path,
                    onClick: () => wb.selectProject(p.id),
                  },
                    h("span", { className: `pm-proj-dot ${p.is_git ? "git" : ""}` }),
                    h("span", null, p.name || p.id)
                  )
                ),
                h("span", { className: "pm-strip-sep" }),
                h("button", {
                  type: "button",
                  className: "pm-btn sm ghost",
                  "data-testid": "pm-add-project-btn",
                  onClick: () => void handlePickProject(),
                }, "+ 添加项目")
              ),

              // 3. Borderless Flat 2-Column Hairline Ledger
              h("div", { className: "pm-scroll" },
                h("div", { className: "pm-ledger" },
                  // Left Column: Git Diff, Worktrees, File Quick-Finder
                  h("div", { className: "pm-col pm-col-left" },
                    // Section A: Git Diff
                    h("section", { className: "pm-section" },
                      h("div", { className: "pm-sec-head" },
                        h("div", { className: "pm-sec-title-wrap" },
                          h("h3", { className: "pm-sec-title" }, "Git 变更"),
                          activeProject.is_git && h("span", { className: "pm-chip mono" }, `${diffFiles.length} 项`),
                          (totalAdd > 0 || totalDel > 0) && h("span", { className: "pm-stat-add" }, `+${totalAdd}`),
                          (totalAdd > 0 || totalDel > 0) && h("span", { className: "pm-stat-del" }, `-${totalDel}`)
                        ),
                        selectedWorktree && h("button", {
                          type: "button",
                          className: "pm-btn sm ghost",
                          onClick: () => setSelectedWorktree(""),
                        }, "切回主工作区")
                      ),
                      !activeProject.is_git
                        ? h("div", { className: "pm-empty" }, h("span", null, "当前项目为普通本地目录（非 Git 仓库）。"))
                        : diffData?.error
                          ? h("div", { className: "pm-empty" }, h("span", null, diffData.error))
                          : diffFiles.length === 0
                            ? h("div", { className: "pm-empty" }, h("span", null, diffLoading ? "正在扫描工作区变更…" : "工作区干净，暂无未提交变更。"))
                            : h("div", { className: "pm-list" },
                                diffFiles.slice(0, 30).map((f) => {
                                  const stKey = f.status === "?" ? "U" : (f.status || "M");
                                  return h("div", { key: f.path, className: "pm-row" },
                                    h("div", { className: "pm-row-main" },
                                      h("span", { className: `pm-git-badge st-${stKey}` }, f.status || "M"),
                                      h("span", { className: "pm-row-title mono", title: f.path }, f.path)
                                    ),
                                    h("div", { className: "pm-row-actions" },
                                      f.is_binary
                                        ? h("span", { className: "pm-chip mono" }, "BIN")
                                        : [
                                            h("span", { key: "a", className: "pm-stat-add" }, `+${f.additions || 0}`),
                                            h("span", { key: "d", className: "pm-stat-del" }, `-${f.deletions || 0}`),
                                          ]
                                    )
                                  );
                                })
                              )
                    ),

                    // Section B: Worktrees
                    h("section", { className: "pm-section" },
                      h("div", { className: "pm-sec-head" },
                        h("div", { className: "pm-sec-title-wrap" },
                          h("h3", { className: "pm-sec-title" }, "Worktree 隔离分支"),
                          h("span", { className: "pm-chip mono" }, `${worktrees.length}`)
                        )
                      ),
                      activeProject.is_git && h("form", { className: "pm-input-row", onSubmit: handleCreateWorktree },
                        h("input", {
                          className: "pm-input",
                          placeholder: "输入任务名创建隔离 Worktree，如 fix-uart-crc",
                          value: newWtName,
                          onChange: (e) => setNewWtName(e.target.value),
                        }),
                        h("button", {
                          type: "submit",
                          className: "pm-btn sm",
                          disabled: creatingWt || !newWtName.trim(),
                        }, creatingWt ? "创建中…" : "新建 Worktree")
                      ),
                      !activeProject.is_git
                        ? h("div", { className: "pm-empty" }, h("span", null, "初始化 Git 仓库后可创建并行隔离分支。"))
                        : worktrees.length === 0
                          ? h("div", { className: "pm-empty" }, h("span", null, wtLoading ? "正在读取分支列表…" : "暂无活跃 Worktree。"))
                          : h("div", { className: "pm-list" },
                              worktrees.map((wt) => {
                                const isSel = selectedWorktree === wt.path;
                                return h("div", { key: wt.path, className: "pm-row" },
                                  h("div", { className: "pm-row-text" },
                                    h("span", { className: "pm-row-title mono", title: wt.branch || wt.path }, wt.branch || "detached"),
                                    h("span", { className: "pm-row-sub mono", title: wt.path }, wt.path)
                                  ),
                                  h("div", { className: "pm-row-actions" },
                                    h("button", {
                                      type: "button",
                                      className: `pm-btn sm ${isSel ? "accent-outline" : "ghost"}`,
                                      onClick: () => setSelectedWorktree(isSel ? "" : wt.path),
                                    }, isSel ? "当前查看中" : "查看变更")
                                  )
                                );
                              })
                            )
                    ),

                    // Section C: Fuzzy Project File Quick-Finder
                    h("section", { className: "pm-section" },
                      h("div", { className: "pm-sec-head" },
                        h("div", { className: "pm-sec-title-wrap" },
                          h("h3", { className: "pm-sec-title" }, "项目代码树速查"),
                          h("span", { className: "pm-chip mono" }, fileLoading ? "…" : `${fileItems.length}`)
                        )
                      ),
                      h("div", { className: "pm-input-row" },
                        h("input", {
                          className: "pm-input",
                          placeholder: "输入路径或文件名片段模糊检索…",
                          value: fileQuery,
                          onChange: (e) => setFileQuery(e.target.value),
                        }),
                        fileQuery && h("button", {
                          type: "button",
                          className: "pm-btn sm ghost",
                          onClick: () => setFileQuery(""),
                        }, "清空")
                      ),
                      fileItems.length === 0
                        ? h("div", { className: "pm-empty" }, h("span", null, fileLoading ? "检索文件中…" : "未匹配到项目文件。"))
                        : h("div", { className: "pm-list" },
                            fileItems.map((fi) =>
                              h("div", { key: fi.path, className: "pm-row" },
                                h("div", { className: "pm-row-text" },
                                  h("span", { className: "pm-row-title mono", title: fi.path }, fi.name || fi.path),
                                  fi.dir && h("span", { className: "pm-row-sub mono", title: fi.dir }, fi.dir)
                                ),
                                fi.language && h("span", { className: "pm-chip mono" }, fi.language)
                              )
                            )
                          )
                    )
                  ),

                  // Right Column: Project Threads, Workflows, Quick Actions
                  h("div", { className: "pm-col pm-col-right" },
                    // Section D: Project Threads
                    h("section", { className: "pm-section" },
                      h("div", { className: "pm-sec-head" },
                        h("div", { className: "pm-sec-title-wrap" },
                          h("h3", { className: "pm-sec-title" }, "项目专属会话"),
                          h("span", { className: "pm-chip mono" }, `${projectThreads.length}`)
                        ),
                        h("button", {
                          type: "button",
                          className: "pm-btn sm ghost",
                          onClick: () => wb.startNewThread({ projectId: activeProject.id, useWorktree: false }),
                        }, "+ 新对话")
                      ),
                      projectThreads.length === 0
                        ? h("div", { className: "pm-empty" },
                            h("span", null, "该项目尚无专属对话记录。"),
                            h("button", {
                              type: "button",
                              className: "pm-btn sm accent-outline",
                              onClick: () => wb.startNewThread({ projectId: activeProject.id, useWorktree: false }),
                            }, "发起首个项目对话")
                          )
                        : h("div", { className: "pm-list" },
                            projectThreads.slice(0, 14).map((t) => {
                              const st = String(t.status || "").toUpperCase();
                              const dotCls = t.is_live || st === "RUNNING"
                                ? "live"
                                : st.includes("WAIT")
                                  ? "warn"
                                  : st === "FAILED"
                                    ? "err"
                                    : "";
                              const title = t.title || t.session_id;
                              return h("div", { key: t.session_id, className: "pm-row" },
                                h("div", { className: "pm-row-main" },
                                  h("span", { className: `pm-status-dot ${dotCls}`, title: st || "IDLE" }),
                                  h("div", { className: "pm-row-text" },
                                    h("span", { className: "pm-row-title", title }, title),
                                    h("span", { className: "pm-row-sub" },
                                      [
                                        t.provider_id || "ACP",
                                        t.worktree_path ? "Worktree" : null,
                                        formatRelTime(t.updated_at || t.created_at),
                                      ].filter(Boolean).join(" · ")
                                    )
                                  )
                                ),
                                h("div", { className: "pm-row-actions" },
                                  h("button", {
                                    type: "button",
                                    className: "pm-btn sm",
                                    onClick: () => wb.openThread(t.session_id),
                                  }, "继续 →")
                                )
                              );
                            })
                          )
                    ),

                    // Section E: Quick Actions (if configured on project)
                    quickActions.length > 0 && h("section", { className: "pm-section" },
                      h("div", { className: "pm-sec-head" },
                        h("div", { className: "pm-sec-title-wrap" },
                          h("h3", { className: "pm-sec-title" }, "工程快捷命令"),
                          h("span", { className: "pm-chip mono" }, `${quickActions.length}`)
                        )
                      ),
                      h("div", { className: "pm-list" },
                        quickActions.map((act) =>
                          h("div", { key: act.id, className: "pm-row" },
                            h("div", { className: "pm-row-text" },
                              h("span", { className: "pm-row-title", title: act.label }, act.label),
                              h("span", { className: "pm-row-sub mono", title: act.command }, act.command)
                            ),
                            h("button", {
                              type: "button",
                              className: "pm-btn sm",
                              disabled: runningActionId === act.id,
                              onClick: () => void handleRunQuickAction(act),
                            }, runningActionId === act.id ? "执行中…" : "运行")
                          )
                        )
                      )
                    ),

                    // Section F: Workflows
                    h("section", { className: "pm-section" },
                      h("div", { className: "pm-sec-head" },
                        h("div", { className: "pm-sec-title-wrap" },
                          h("h3", { className: "pm-sec-title" }, "关联工作流"),
                          h("span", { className: "pm-chip mono" }, `${filteredWorkflows.length}`)
                        ),
                        h("button", {
                          type: "button",
                          className: "pm-btn sm ghost",
                          onClick: () => wb.navigateToTab("studio"),
                        }, "全部画布 →")
                      ),
                      (snap.workflows || []).length > 5 && h("div", { className: "pm-input-row" },
                        h("input", {
                          className: "pm-input",
                          placeholder: "筛选工作流名称或标签…",
                          value: wfFilter,
                          onChange: (e) => setWfFilter(e.target.value),
                        })
                      ),
                      filteredWorkflows.length === 0
                        ? h("div", { className: "pm-empty" }, h("span", null, "未找到匹配的工作流。"))
                        : h("div", { className: "pm-list" },
                            filteredWorkflows.slice(0, 16).map((wf) => {
                              const stepCount = Array.isArray(wf.steps) ? wf.steps.length : 0;
                              return h("div", { key: wf.id, className: "pm-row" },
                                h("div", { className: "pm-row-text" },
                                  h("span", { className: "pm-row-title", title: wf.name || wf.id }, wf.name || wf.id),
                                  h("span", { className: "pm-row-sub", title: wf.description || wf.id },
                                    wf.description || wf.id
                                  )
                                ),
                                h("div", { className: "pm-row-actions" },
                                  h("span", { className: "pm-chip mono" }, `${stepCount} 步`),
                                  h("button", {
                                    type: "button",
                                    className: "pm-btn sm accent-outline",
                                    onClick: () => wb.openLaunchWorkflowModal(wf.id),
                                  }, "运行"),
                                  h("button", {
                                    type: "button",
                                    className: "pm-btn sm ghost",
                                    onClick: () => wb.openWorkflowInStudio(wf.id, "build"),
                                  }, "画布")
                                )
                              );
                            })
                          )
                    )
                  )
                )
              )
            );
          }

          ctx.slots.register({ name: "main" }, ProjectModeWorkbench);
        },
      };
    },
  });
})();
