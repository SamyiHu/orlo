import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  CircleDot,
  ExternalLink,
  Eye,
  Globe,
  Maximize2,
  Minimize2,
  Minus,
  PanelRightOpen,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  SquareTerminal,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useRunStore } from "../stores/runStore";
import { resolveSplitPaneEnabled, usePluginUiStore } from "../stores/pluginUiStore";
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
import { DshPluginHost, type SplitPaneRuntimeBridge } from "./DshPluginHost";
import { useI18n } from "../i18n";
import {
  clearFloatingEscapeHandled,
  markFloatingEscapeHandled,
  resolveFloatingLayerPromotion,
  shouldFloatingLayerHandleEscape,
} from "../utils/floatingLayer";
import { formatRunLogTime, normalizeRunLogEntry } from "../utils/runLogs";

function hasFloatingOverlayOcclusion(winId: string, winZ: number, minimized: boolean): boolean {
  if (minimized) return true;
  if (typeof document === "undefined") return false;
  if (document.querySelector("dialog[open]")) return true;
  const openPopovers = document.querySelectorAll("[popover]:popover-open");
  for (const el of openPopovers) {
    if (
      !el.classList.contains("wf-toast-stack") &&
      !el.classList.contains("ade-thread-hover-card") &&
      !el.classList.contains("floating-layer")
    ) {
      return true;
    }
  }
  const wins = useWindowStore.getState().windows;
  return wins.some((w) => w.id !== winId && !w.minimized && w.z > winZ);
}

const PluginConsoleWindow: React.FC<{
  win: FloatingWindowItem;
  pluginId?: string;
  url?: string;
  title: string;
  dragging?: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
}> = ({ win, pluginId, url, title, dragging = false, onToggleMaximize, onClose }) => {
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
  const [overlayOccluded, setOverlayOccluded] = useState<boolean>(() =>
    hasFloatingOverlayOcclusion(win.id, win.z, win.minimized)
  );

  useEffect(() => {
    if (!hasDshBundle || !plugin?.has_embedded_webview || typeof document === "undefined") {
      setOverlayOccluded(Boolean(win.minimized));
      return;
    }
    let rafId = 0;
    const syncOccluded = () => {
      const next = hasFloatingOverlayOcclusion(win.id, win.z, win.minimized);
      setOverlayOccluded((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(syncOccluded);
    };
    const unsubWins = useWindowStore.subscribe(schedule);
    document.addEventListener("toggle", schedule, true);
    document.addEventListener("close", schedule, true);
    syncOccluded();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      unsubWins();
      document.removeEventListener("toggle", schedule, true);
      document.removeEventListener("close", schedule, true);
    };
  }, [hasDshBundle, plugin?.has_embedded_webview, win.id, win.z, win.minimized]);

  const floatingSurfaceRuntime = React.useMemo<SplitPaneRuntimeBridge>(
    () => ({
      surface: "floating",
      surfaceRectKey: `${win.x},${win.y},${win.w},${win.h},${win.maximized ? 1 : 0},${win.minimized ? 1 : 0}`,
      layoutMode: win.maximized ? "full" : "split",
      aiTurning: false,
      overlayOccluded,
      dragging,
      closing: false,
      onToggleLayout: onToggleMaximize,
      onClose,
    }),
    [win.x, win.y, win.w, win.h, win.maximized, win.minimized, overlayOccluded, dragging, onToggleMaximize, onClose]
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
            slotName="floating"
            fallbackToMain
            splitPaneRuntime={floatingSurfaceRuntime}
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
  const { pick } = useI18n();
  const activeRun = useRunStore((s) => s.activeRun);
  const rawLogs = activeRun?.run_id === runId ? activeRun.logs || [] : [];
  const logs = rawLogs.map((entry) => normalizeRunLogEntry(entry));

  return (
    <div className="acp-stream" style={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 11.5 }}>
      {logs.length === 0 ? (
        <div style={{ color: "var(--text-subtle)", padding: 14 }}>
          {pick("暂无运行日志", "No run logs yet")}
        </div>
      ) : (
        logs.map((entry, idx) => (
          <div key={idx} style={{ display: "flex", gap: 8, lineHeight: 1.5 }}>
            <span style={{ color: "var(--text-subtle)", flexShrink: 0 }}>
              {formatRunLogTime(entry.ts)}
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
  const { pick } = useI18n();
  const focusWindow = useWindowStore((s) => s.focusWindow);
  const closeWindow = useWindowStore((s) => s.closeWindow);
  const toggleMinimize = useWindowStore((s) => s.toggleMinimize);
  const toggleMaximize = useWindowStore((s) => s.toggleMaximize);
  const moveWindow = useWindowStore((s) => s.moveWindow);
  const resizeWindow = useWindowStore((s) => s.resizeWindow);
  const overview = useRunStore((s) => s.overview);
  const pluginInfo =
    win.kind === "plugin_console" && win.pluginId
      ? (overview?.plugins || []).find((p) => (p.tool_id || p.id) === win.pluginId) || null
      : null;

  const winRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const onHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || win.maximized) return;
    if ((e.target as HTMLElement).closest("button")) return;
    focusWindow(win.id);

    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      handleEl.setPointerCapture(pointerId);
    } catch {
      // Ignore if pointer capture is unavailable in synthetic test events
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const origX = win.x;
    const origY = win.y;
    let moved = false;
    let curDx = 0;
    let curDy = 0;
    let rafId = 0;

    const applyTransform = () => {
      rafId = 0;
      const el = winRef.current;
      if (el) {
        el.style.transform = `translate3d(${curDx}px, ${curDy}px, 0)`;
      }
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const rawDx = ev.clientX - startX;
      const rawDy = ev.clientY - startY;
      if (!moved) {
        if (Math.hypot(rawDx, rawDy) < 3) return;
        moved = true;
        setIsDragging(true);
      }
      const vw = typeof window !== "undefined" ? window.innerWidth : 1920;
      const vh = typeof window !== "undefined" ? window.innerHeight : 1080;
      const clampedX = Math.max(-(win.w - 80), Math.min(vw - 80, origX + rawDx));
      const clampedY = Math.max(0, Math.min(vh - 44, origY + rawDy));
      curDx = Math.round(clampedX - origX);
      curDy = Math.round(clampedY - origY);
      if (!rafId) {
        rafId = requestAnimationFrame(applyTransform);
      }
    };

    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      try {
        if (handleEl.hasPointerCapture(pointerId)) {
          handleEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore
      }
      const el = winRef.current;
      if (el) {
        el.style.transform = "";
      }
      if (moved) {
        const finalX = origX + curDx;
        const finalY = origY + curDy;
        if (el) {
          el.style.left = `${finalX}px`;
          el.style.top = `${finalY}px`;
        }
        moveWindow(win.id, finalX, finalY);
        setIsDragging(false);
        if (win.kind === "plugin_console" && win.pluginId) {
          usePluginUiStore.getState().saveWindowRect(win.pluginId, {
            x: finalX,
            y: finalY,
            w: win.w,
            h: win.h,
          });
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || win.maximized) return;
    e.stopPropagation();
    focusWindow(win.id);

    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      handleEl.setPointerCapture(pointerId);
    } catch {
      // Ignore
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const origW = win.w;
    const origH = win.h;
    let moved = false;
    let curW = origW;
    let curH = origH;
    let rafId = 0;

    const applySize = () => {
      rafId = 0;
      const el = winRef.current;
      if (el) {
        el.style.width = `${curW}px`;
        el.style.height = `${curH}px`;
      }
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const rawDw = ev.clientX - startX;
      const rawDh = ev.clientY - startY;
      if (!moved) {
        if (Math.hypot(rawDw, rawDh) < 3) return;
        moved = true;
        setIsDragging(true);
      }
      curW = Math.max(400, Math.round(origW + rawDw));
      curH = Math.max(300, Math.round(origH + rawDh));
      if (!rafId) {
        rafId = requestAnimationFrame(applySize);
      }
    };

    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      try {
        if (handleEl.hasPointerCapture(pointerId)) {
          handleEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore
      }
      if (moved) {
        resizeWindow(win.id, curW, curH);
        setIsDragging(false);
        if (win.kind === "plugin_console" && win.pluginId) {
          usePluginUiStore.getState().saveWindowRect(win.pluginId, {
            x: win.x,
            y: win.y,
            w: curW,
            h: curH,
          });
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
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
      ref={winRef}
      className={`float-win ${isDragging ? "is-dragging" : ""}`}
      role="dialog"
      aria-label={win.title}
      style={{
        ...posStyle,
        zIndex: win.z,
        display: win.minimized ? "none" : "flex",
      }}
      onMouseDown={() => focusWindow(win.id)}
    >
      <div className="float-win-header" onPointerDown={onHeaderPointerDown} onDoubleClick={() => toggleMaximize(win.id)}>
        <div className="float-win-title">
          {win.kind === "plugin_console" && win.pluginId ? (
            <PluginGlyph plugin={pluginInfo} pluginId={win.pluginId} size={14} />
          ) : (
            <Icon size={14} style={{ color: iconColor, flexShrink: 0 }} />
          )}
          <span>{win.title}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
          {win.kind === "plugin_console" &&
            win.pluginId &&
            pluginInfo &&
            resolveSplitPaneEnabled(pluginInfo) && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title={pick("贴回右侧分栏", "Dock back to split pane")}
                aria-label={pick("贴回右侧分栏", "Dock back to split pane")}
                data-testid="float-win-dock-back-btn"
                onClick={() => {
                  const pid = win.pluginId!;
                  closeWindow(win.id);
                  usePluginUiStore.getState().openPluginSplitPane(pid);
                }}
              >
                <PanelRightOpen size={12.5} />
              </button>
            )}
          {win.kind === "plugin_console" && win.pluginId && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={pick("收起为三态悬浮球", "Collapse to floating orb")}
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
            title={pick("最小化到底部栏", "Minimize to dock")}
            onClick={() => toggleMinimize(win.id)}
          >
            <Minus size={13} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={win.maximized ? pick("还原窗口", "Restore") : pick("最大化", "Maximize")}
            onClick={() => toggleMaximize(win.id)}
          >
            {win.maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("关闭窗口", "Close window")}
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
          <PluginConsoleWindow
            win={win}
            pluginId={win.pluginId}
            url={win.url}
            title={win.title}
            dragging={isDragging}
            onToggleMaximize={() => toggleMaximize(win.id)}
            onClose={() => closeWindow(win.id)}
          />
        )}
        {win.kind === "artifact_preview" && win.artifact && (
          <ArtifactPreviewPane artifact={win.artifact} />
        )}
        {win.kind === "perf" && <PerformanceWindow />}
      </div>

      {!win.maximized && <div className="float-resize-handle" onPointerDown={onResizePointerDown} />}
    </div>
  );
};

export const FloatingWindowHost: React.FC = () => {
  const windows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);
  const closeWindow = useWindowStore((s) => s.closeWindow);
  const topLayerRef = useRef<HTMLDivElement | null>(null);
  const [modalHost, setModalHost] = useState<{ el: HTMLDialogElement; baselineZ: number } | null>(null);
  const modalHostElRef = useRef<HTMLDialogElement | null>(null);

  // Track the topmost open native `<dialog>` so floating windows opened or focused from
  // inside a modal (e.g. Settings -> PerformanceWindow or Ctrl+Shift+P) can portal into
  // that `<dialog>` and promote to the browser Top Layer via `showPopover()`.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncTopModal = () => {
      const openDialogs = Array.from(
        document.querySelectorAll<HTMLDialogElement>("dialog.wf-modal-dialog[open]")
      );
      const topDialog = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : null;
      if (topDialog === modalHostElRef.current) return;
      modalHostElRef.current = topDialog;
      if (!topDialog) {
        setModalHost(null);
        return;
      }
      const curWins = useWindowStore.getState().windows;
      const baselineZ = curWins.reduce((maxZ, w) => (w.z > maxZ ? w.z : maxZ), 0);
      setModalHost({ el: topDialog, baselineZ });
    };
    syncTopModal();
    const mo = new MutationObserver(syncTopModal);
    // `ModalDialog` always portals `<dialog>` as a direct child of <body> and opens it in the
    // same layout effect, so watching body's direct children is enough. Avoid `subtree: true`,
    // which would re-run this on every streamed chat token / DOM mutation.
    mo.observe(document.body, { childList: true });
    return () => mo.disconnect();
  }, []);

  const isPromotedAboveModal = resolveFloatingLayerPromotion(
    Boolean(modalHost?.el?.isConnected && modalHost.el.open),
    windows,
    modalHost?.baselineZ ?? 0
  );
  const promotedDialog = isPromotedAboveModal ? modalHost?.el ?? null : null;
  const topWindowZ = windows.reduce((maxZ, w) => (w.z > maxZ ? w.z : maxZ), 0);

  useLayoutEffect(() => {
    const el = topLayerRef.current;
    if (!el || typeof el.showPopover !== "function") return;
    if (!promotedDialog) {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
      } catch {
        // ignore
      }
      return;
    }
    try {
      if (el.matches(":popover-open")) el.hidePopover();
      el.showPopover();
    } catch {
      // fallback to in-dialog fixed positioning
    }
  }, [promotedDialog, windows.length, topWindowZ]);

  // Mutual exclusion: if a plugin opens in the right split pane (header, dock, ai_reveal,
  // or plugin splitPane.open()), close its floating console window so both surfaces never
  // contend for the same native child WebView2.
  useEffect(() => {
    return usePluginUiStore.subscribe((state, prev) => {
      const pid = state.activeSplitPluginId;
      if (!pid || pid === prev.activeSplitPluginId) return;
      const winId = `plugin-console-${pid}`;
      if (useWindowStore.getState().windows.some((w) => w.id === winId)) {
        useWindowStore.getState().closeWindow(winId);
      }
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      const inTextField = Boolean(
        target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")
      );
      // When the floating window sits ABOVE an open modal, a focused text field inside the
      // underlying modal (e.g. Settings' autofocused search box) must not steal Escape from the
      // visually-topmost floating window. Only text fields inside a floating window keep Escape.
      const textFieldBlocks =
        inTextField && (!isPromotedAboveModal || Boolean(target?.closest(".float-win")));
      const hasBlockingOverlay = Boolean(
        textFieldBlocks ||
        target?.closest(".ade-dsh-host-surface, .dshv-overlayDialog, .dshv-tour") ||
          document.querySelector(
            ".modal-backdrop, .sp-popover, .model-picker-popover, .ade-qsearch-backdrop, .wf-switcher-popover, .dshv-overlayDialog"
          )
      );
      const visible = useWindowStore.getState().windows.filter((w) => !w.minimized);
      const hasOpenModal = Boolean(document.querySelector("dialog.wf-modal-dialog[open]"));
      if (
        !shouldFloatingLayerHandleEscape({
          hasVisibleWindow: visible.length > 0,
          hasOpenModal,
          isPromotedAboveModal,
          hasBlockingOverlay,
        })
      ) {
        // This Escape is not ours (no promoted window left to close). Drop any stale guard
        // from a previous press whose async dialog `cancel` never arrived, so the modal
        // closes on this deliberate press instead of being swallowed. Runs in capture phase,
        // i.e. before the dialog's close-request handling of this same keypress.
        clearFloatingEscapeHandled();
        return;
      }
      const topWin = visible.reduce((a, b) => (b.z > a.z ? b : a));
      if (isPromotedAboveModal) {
        markFloatingEscapeHandled();
        e.preventDefault();
        e.stopPropagation();
      }
      closeWindow(topWin.id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closeWindow, isPromotedAboveModal]);

  const minimized = windows.filter((w) => w.minimized);

  const layerContent = (
    <>
      {windows.map((win) => (
        <DraggableWindow key={win.id} win={win} />
      ))}

      {minimized.length > 0 && (
        <div className="window-dock">
          {minimized.map((w) => (
            <button key={w.id} type="button" className="dock-pill" onClick={() => focusWindow(w.id)}>
              {w.kind === "gate" ? (
                <ShieldCheck size={13} style={{ color: "var(--amber)" }} />
              ) : w.kind === "run_logs" ? (
                <ScrollText size={13} style={{ color: "var(--cyan)" }} />
              ) : w.kind === "plugin_console" ? (
                <PluginGlyph
                  plugin={
                    (useRunStore.getState().overview?.plugins || []).find(
                      (p) => (p.tool_id || p.id) === w.pluginId
                    ) || null
                  }
                  pluginId={w.pluginId}
                  size={13}
                />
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

  if (promotedDialog) {
    return createPortal(
      <div
        ref={topLayerRef}
        {...({ popover: "manual" } as Record<string, string>)}
        className="floating-layer is-top-layer"
        data-top-layer-promoted="true"
      >
        {layerContent}
      </div>,
      promotedDialog
    );
  }

  return <div className="floating-layer">{layerContent}</div>;
};
