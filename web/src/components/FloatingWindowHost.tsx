import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  CircleDot,
  ExternalLink,
  Eye,
  Globe,
  Maximize2,
  Minimize2,
  Minus,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  SquareTerminal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useRunStore } from "../stores/runStore";
import { usePluginUiStore } from "../stores/pluginUiStore";
import { useWindowStore, type FloatingWindowItem } from "../stores/windowStore";
import { AcpTerminalWindow } from "./AcpTerminalWindow";
import { ArtifactPreviewPane } from "./ArtifactPreviewPane";
import { GateReviewWindow } from "./GateReviewWindow";
import { PerformanceWindow } from "./PerformanceWindow";
import {
  hasNativePluginRenderer,
  NativePluginView,
  PluginGlyph,
  resolvePluginIframeUrl,
} from "./PluginMiniWidget";
import { DshPluginHost } from "./DshPluginHost";

const PluginConsoleWindow: React.FC<{ pluginId?: string; url?: string; title: string }> = ({
  pluginId,
  url,
  title,
}) => {
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const saved = usePluginUiStore((s) => (pluginId ? s.windowRects[pluginId] : undefined));
  const saveWindowRect = usePluginUiStore((s) => s.saveWindowRect);

  const plugin = (overview?.plugins || []).find((p) => (p.tool_id || p.id) === pluginId) || null;
  const hasDshBundle = Boolean(plugin?.has_client_bundle && pluginId);
  const canNative = hasDshBundle || hasNativePluginRenderer(plugin);

  const [zoom, setZoom] = useState(saved?.zoom ?? 0.9);
  const [reloadKey, setReloadKey] = useState(0);
  const [viewMode, setViewMode] = useState<"native" | "web">(
    saved?.viewMode ? saved.viewMode : canNative && !url ? "native" : canNative ? "native" : "web"
  );

  const updateZoom = (next: number) => {
    const clamped = Math.min(2, Math.max(0.5, Number(next.toFixed(2))));
    setZoom(clamped);
    if (pluginId) saveWindowRect(pluginId, { zoom: clamped });
  };

  const updateViewMode = (mode: "native" | "web") => {
    setViewMode(mode);
    if (pluginId) saveWindowRect(pluginId, { viewMode: mode });
  };

  const showToolbar = Boolean(url) || (canNative && Boolean(url));

  return (
    <div className="ade-plugin-console">
      {showToolbar && (
        <div className="ade-plugin-console-bar">
          {canNative && url && (
            <div className="ade-plugin-mode-switch" role="group" aria-label="视图模式">
              <button
                type="button"
                className={viewMode === "native" ? "active" : ""}
                title="低开销原生轻量面板"
                onClick={() => updateViewMode("native")}
              >
                原生
              </button>
              <button
                type="button"
                className={viewMode === "web" ? "active" : ""}
                title="完整 Web 控制台"
                onClick={() => updateViewMode("web")}
              >
                网页
              </button>
            </div>
          )}
          <span className="mono truncate" style={{ fontSize: 11, color: "var(--text-muted)", flex: 1 }}>
            {url || pluginId || ""}
          </span>
          {viewMode === "web" && (
            <>
              <div className="ade-zoom-group">
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title="缩小控制台"
                  onClick={() => updateZoom(zoom - 0.1)}
                >
                  <ZoomOut size={12} />
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost mono"
                  title="重置 100%"
                  onClick={() => updateZoom(1)}
                  style={{ minWidth: 42 }}
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title="放大控制台"
                  onClick={() => updateZoom(zoom + 0.1)}
                >
                  <ZoomIn size={12} />
                </button>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="刷新插件页面"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                <RefreshCw size={12} />
              </button>
            </>
          )}
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="btn btn-xs btn-ghost"
              title="在外部浏览器打开"
            >
              <ExternalLink size={12} />
            </a>
          )}
        </div>
      )}
      {viewMode === "native" && hasDshBundle && pluginId ? (
        <div className="ade-plugin-console-native-wrap">
          <DshPluginHost
            pluginId={pluginId}
            routePrefix={pluginId}
            fallback={
              plugin ? <NativePluginView plugin={plugin} onShowToast={showToast} /> : undefined
            }
          />
        </div>
      ) : viewMode === "native" && canNative && plugin ? (
        <div className="ade-plugin-console-native-wrap">
          <NativePluginView
            plugin={plugin}
            onShowToast={showToast}
          />
        </div>
      ) : url ? (
        <div className="ade-plugin-console-frame-wrap">
          <iframe
            key={reloadKey}
            src={resolvePluginIframeUrl(plugin, url)}
            title={title}
            style={{
              width: `${100 / zoom}%`,
              height: `${100 / zoom}%`,
              transform: `scale(${zoom})`,
              transformOrigin: "top left",
              border: "none",
              background: "var(--bg-canvas)",
            }}
          />
        </div>
      ) : (
        <div className="ade-serial-empty" style={{ padding: 20 }}>
          未配置插件控制台地址。
        </div>
      )}
    </div>
  );
};

const RunLogsWindow: React.FC<{ runId: string }> = ({ runId }) => {
  const activeRun = useRunStore((s) => s.activeRun);
  const logs = activeRun?.run_id === runId ? activeRun.logs || [] : [];

  return (
    <div className="acp-stream" style={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 11.5 }}>
      {logs.length === 0 ? (
        <div style={{ color: "var(--text-subtle)", padding: 14 }}>暂无运行日志</div>
      ) : (
        logs.map((entry, idx) => (
          <div key={idx} style={{ display: "flex", gap: 8, lineHeight: 1.5 }}>
            <span style={{ color: "var(--text-subtle)", flexShrink: 0 }}>
              {entry.ts?.slice(11, 19) || ""}
            </span>
            <span
              style={{
                color:
                  entry.level === "ERROR"
                    ? "var(--danger)"
                    : entry.level === "WARN"
                    ? "var(--amber)"
                    : "var(--accent)",
                flexShrink: 0,
              }}
            >
              [{entry.step_id || "run"}]
            </span>
            <span style={{ color: "var(--text-secondary)", wordBreak: "break-word" }}>{entry.message}</span>
          </div>
        ))
      )}
    </div>
  );
};

const DraggableWindow: React.FC<{ win: FloatingWindowItem }> = ({ win }) => {
  const focusWindow = useWindowStore((s) => s.focusWindow);
  const closeWindow = useWindowStore((s) => s.closeWindow);
  const toggleMinimize = useWindowStore((s) => s.toggleMinimize);
  const toggleMaximize = useWindowStore((s) => s.toggleMaximize);
  const moveWindow = useWindowStore((s) => s.moveWindow);
  const resizeWindow = useWindowStore((s) => s.resizeWindow);

  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; origW: number; origH: number } | null>(null);

  const onHeaderDown = (e: React.MouseEvent) => {
    if (win.maximized) return;
    if ((e.target as HTMLElement).closest("button")) return;
    focusWindow(win.id);
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: win.x, origY: win.y };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      moveWindow(
        win.id,
        dragRef.current.origX + (ev.clientX - dragRef.current.startX),
        dragRef.current.origY + (ev.clientY - dragRef.current.startY)
      );
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (win.kind === "plugin_console" && win.pluginId) {
        const cur = useWindowStore.getState().windows.find((w) => w.id === win.id);
        if (cur) {
          usePluginUiStore.getState().saveWindowRect(win.pluginId, {
            x: cur.x,
            y: cur.y,
            w: cur.w,
            h: cur.h,
          });
        }
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const onResizeDown = (e: React.MouseEvent) => {
    if (win.maximized) return;
    e.stopPropagation();
    focusWindow(win.id);
    resizeRef.current = { startX: e.clientX, startY: e.clientY, origW: win.w, origH: win.h };
    const onMove = (ev: MouseEvent) => {
      if (!resizeRef.current) return;
      resizeWindow(
        win.id,
        resizeRef.current.origW + (ev.clientX - resizeRef.current.startX),
        resizeRef.current.origH + (ev.clientY - resizeRef.current.startY)
      );
    };
    const onUp = () => {
      resizeRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (win.kind === "plugin_console" && win.pluginId) {
        const cur = useWindowStore.getState().windows.find((w) => w.id === win.id);
        if (cur) {
          usePluginUiStore.getState().saveWindowRect(win.pluginId, {
            x: cur.x,
            y: cur.y,
            w: cur.w,
            h: cur.h,
          });
        }
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const Icon =
    win.kind === "gate"
      ? ShieldCheck
      : win.kind === "run_logs"
      ? ScrollText
      : win.kind === "plugin_console"
      ? Globe
      : win.kind === "artifact_preview"
      ? Eye
      : win.kind === "perf"
      ? Activity
      : SquareTerminal;
  const iconColor =
    win.kind === "gate"
      ? "var(--amber)"
      : win.kind === "run_logs"
      ? "var(--cyan)"
      : win.kind === "plugin_console"
      ? "var(--emerald)"
      : win.kind === "artifact_preview"
      ? "var(--accent)"
      : win.kind === "perf"
      ? "var(--emerald)"
      : "var(--violet)";

  const posStyle: React.CSSProperties = win.maximized
    ? { left: 16, top: 16, width: "calc(100vw - 32px)", height: "calc(100vh - 32px)" }
    : { left: win.x, top: win.y, width: win.w, height: win.h };

  return (
    <div
      className="float-win"
      role="dialog"
      aria-label={win.title}
      style={{
        ...posStyle,
        zIndex: win.z,
        display: win.minimized ? "none" : "flex",
      }}
      onMouseDown={() => focusWindow(win.id)}
    >
      <div className="float-win-header" onMouseDown={onHeaderDown} onDoubleClick={() => toggleMaximize(win.id)}>
        <div className="float-win-title">
          {win.kind === "plugin_console" && win.pluginId ? (
            <PluginGlyph pluginId={win.pluginId} size={14} />
          ) : (
            <Icon size={14} style={{ color: iconColor, flexShrink: 0 }} />
          )}
          <span>{win.title}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
          {win.kind === "plugin_console" && win.pluginId && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title="收起为三态悬浮球"
              onClick={() => {
                usePluginUiStore.getState().setBubbleEnabled(win.pluginId!, true);
                closeWindow(win.id);
              }}
            >
              <CircleDot size={12.5} />
            </button>
          )}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="最小化到底部栏"
            onClick={() => toggleMinimize(win.id)}
          >
            <Minus size={13} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={win.maximized ? "还原窗口" : "最大化"}
            onClick={() => toggleMaximize(win.id)}
          >
            {win.maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="关闭窗口"
            onClick={() => closeWindow(win.id)}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div className="float-win-body">
        {win.kind === "acp" && (
          <AcpTerminalWindow
            windowId={win.id}
            runId={win.runId}
            stepId={win.stepId}
            initialProviderId={win.providerId}
            initialSessionId={win.sessionId}
          />
        )}
        {win.kind === "gate" && win.stepId && (
          <GateReviewWindow windowId={win.id} runId={win.runId} stepId={win.stepId} />
        )}
        {win.kind === "run_logs" && <RunLogsWindow runId={win.runId} />}
        {win.kind === "plugin_console" && (win.url || win.pluginId) && (
          <PluginConsoleWindow pluginId={win.pluginId} url={win.url} title={win.title} />
        )}
        {win.kind === "artifact_preview" && win.artifact && (
          <ArtifactPreviewPane artifact={win.artifact} />
        )}
        {win.kind === "perf" && <PerformanceWindow />}
      </div>

      {!win.maximized && <div className="float-resize-handle" onMouseDown={onResizeDown} />}
    </div>
  );
};

export const FloatingWindowHost: React.FC = () => {
  const windows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);
  const closeWindow = useWindowStore((s) => s.closeWindow);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(".ade-dsh-host-surface, .dshv-overlayDialog, .dshv-tour, input, textarea, select") ||
        document.querySelector(".modal-backdrop, .sp-popover, .model-picker-popover, .ade-qsearch-backdrop, .wf-switcher-popover, .dshv-overlayDialog")
      ) {
        return;
      }
      const visible = useWindowStore.getState().windows.filter((w) => !w.minimized);
      if (visible.length === 0) return;
      const topWin = visible.reduce((a, b) => (b.z > a.z ? b : a));
      closeWindow(topWin.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeWindow]);

  const minimized = windows.filter((w) => w.minimized);

  return (
    <>
      <div className="floating-layer">
        {windows.map((win) => (
          <DraggableWindow key={win.id} win={win} />
        ))}
      </div>

      {minimized.length > 0 && (
        <div className="window-dock">
          {minimized.map((w) => (
            <button key={w.id} type="button" className="dock-pill" onClick={() => focusWindow(w.id)}>
              {w.kind === "gate" ? (
                <ShieldCheck size={13} style={{ color: "var(--amber)" }} />
              ) : w.kind === "run_logs" ? (
                <ScrollText size={13} style={{ color: "var(--cyan)" }} />
              ) : w.kind === "plugin_console" ? (
                <PluginGlyph pluginId={w.pluginId} size={13} />
              ) : (
                <SquareTerminal size={13} style={{ color: "var(--violet)" }} />
              )}
              <span>{w.title}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
};
