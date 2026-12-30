import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleDot, Maximize2, Pin, SlidersHorizontal } from "lucide-react";
import { makePluginWorkbenchTab, useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import {
  isPluginHeaderCapable,
  isPluginUiCapable,
  resolveBubbleEnabled,
  resolveDockVisible,
  resolveHeaderVisible,
  resolvePluginDockAction,
  resolvePluginShortLabel,
  resolveSplitPaneEnabled,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { useWindowStore } from "../stores/windowStore";
import type { PluginInfo } from "../types";
import { getPluginProxyUrl, PluginGlyph, PluginWidgetCard } from "./PluginMiniWidget";
import { useI18n } from "../i18n";

export function openPluginFloatingWindow(p: PluginInfo) {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return;
  const uiState = usePluginUiStore.getState();
  if (uiState.activeSplitPluginId === id) {
    uiState.closePluginSplitPane();
  }
  const saved = uiState.windowRects[id];
  const rawW = saved?.w ?? p.ui?.default_width ?? 920;
  const rawH = saved?.h ?? p.ui?.default_height ?? 640;
  const defaultW = p.has_embedded_webview ? Math.max(780, rawW) : rawW;
  const defaultH = p.has_embedded_webview ? Math.max(540, rawH) : rawH;
  useWindowStore.getState().openWindow({
    id: `plugin-console-${id}`,
    kind: "plugin_console",
    title: `${p.label || id} · 控制台`,
    runId: "",
    pluginId: id,
    url: p.web_url || undefined,
    w: defaultW,
    h: defaultH,
  });
}

export const PluginDockBar: React.FC<{
  threadKey: string;
  triggerOnly?: boolean;
  onShowToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}> = ({ threadKey, triggerOnly = false, onShowToast }) => {
  const { isEn, pick } = useI18n();
  const overview = useRunStore((s) => s.overview);
  const openWindows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);

  const dockVisible = usePluginUiStore((s) => s.dockVisible);
  const headerVisible = usePluginUiStore((s) => s.headerVisible);
  const bubbleEnabled = usePluginUiStore((s) => s.bubbleEnabled);
  const pinnedInThread = usePluginUiStore((s) => s.pinnedInThread);
  const openPopoverId = usePluginUiStore((s) => s.openDockPopoverId);
  const activeSplitPluginId = usePluginUiStore((s) => s.activeSplitPluginId);
  const setOpenPopoverId = usePluginUiStore((s) => s.setOpenDockPopoverId);
  const setDockVisible = usePluginUiStore((s) => s.setDockVisible);
  const setHeaderVisible = usePluginUiStore((s) => s.setHeaderVisible);
  const setBubbleEnabled = usePluginUiStore((s) => s.setBubbleEnabled);
  const togglePinInThread = usePluginUiStore((s) => s.togglePinInThread);
  const togglePluginSplitPane = usePluginUiStore((s) => s.togglePluginSplitPane);
  const liveDockSummaries = usePluginUiStore((s) => s.liveDockSummaries);
  const setLiveDockSummary = usePluginUiStore((s) => s.setLiveDockSummary);

  const [manageOpen, setManageOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [anchorPos, setAnchorPos] = useState<{ left: number; bottom: number } | null>(null);

  const capablePlugins = useMemo(() => {
    const list = (overview?.plugins || []) as PluginInfo[];
    return list.filter((p) => isPluginUiCapable(p));
  }, [overview?.plugins]);

  const visiblePlugins = useMemo(
    () => capablePlugins.filter((p) => resolveDockVisible(p, dockVisible)),
    [capablePlugins, dockVisible]
  );

  // Lightweight background status poll for serialkit when shown in dock (mirrors DSH DockSlot)
  const serialkitInDock = useMemo(
    () =>
      visiblePlugins.find(
        (p) => (p.tool_id || p.id) === "serialkit" && p.enabled
      ) || null,
    [visiblePlugins]
  );

  useEffect(() => {
    if (!serialkitInDock) return;
    let stopped = false;
    let lastSeq: number | null = null;
    let lastAt = Date.now();
    let timerId: number | null = null;

    const scheduleNext = (delayMs: number) => {
      if (stopped) return;
      timerId = window.setTimeout(() => void tick(), delayMs);
    };

    const tick = async () => {
      if (stopped) return;
      if (document.hidden) {
        scheduleNext(5000);
        return;
      }
      try {
        const resp = await fetch(getPluginProxyUrl("serialkit", "api/status"));
        if (!resp.ok) throw new Error(String(resp.status));
        const data = await resp.json();
        const active = data?.active ?? null;
        const seq = Number(data?.seq ?? 0);
        const now = Date.now();
        const elapsed = Math.max(0.2, (now - lastAt) / 1000);
        const rate =
          lastSeq === null ? 0 : Math.max(0, Math.round((seq - lastSeq) / elapsed));
        lastSeq = seq;
        lastAt = now;
        if (stopped) return;
        const isConn = Boolean(active);
        setLiveDockSummary("serialkit", {
          online: true,
          connected: isConn,
          label: isConn
            ? `${active?.config?.path ?? ""} · ${active?.config?.baudRate ?? ""}`
            : "未连接",
          rate,
        });
        scheduleNext(3000);
      } catch {
        if (!stopped) {
          setLiveDockSummary("serialkit", {
            online: false,
            connected: false,
            label: "Hub 离线",
            rate: 0,
          });
          scheduleNext(15000);
        }
      }
    };

    void tick();
    return () => {
      stopped = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [serialkitInDock, setLiveDockSummary]);

  // Position portal popover cleanly above the dock bar, clamped within viewport
  useLayoutEffect(() => {
    if (!openPopoverId && !manageOpen) {
      setAnchorPos(null);
      return;
    }
    const updatePos = () => {
      const el = wrapRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const popW = Math.min(openPopoverId ? 392 : 440, window.innerWidth - 24);
      const centerX = rect.left + rect.width / 2;
      const clampedLeft = Math.max(12, Math.min(window.innerWidth - 12 - popW, centerX - popW / 2));
      const bottom = Math.max(12, window.innerHeight - rect.top + 10);
      setAnchorPos({ left: Math.round(clampedLeft), bottom: Math.round(bottom) });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    window.addEventListener("scroll", updatePos, true);
    return () => {
      window.removeEventListener("resize", updatePos);
      window.removeEventListener("scroll", updatePos, true);
    };
  }, [openPopoverId, manageOpen]);

  // Promote active portal popover into native top-layer so modals/overlays never clip it
  const hasActivePopover = Boolean(openPopoverId);
  const hasAnchorPos = Boolean(anchorPos);
  useLayoutEffect(() => {
    if ((!hasActivePopover && !manageOpen) || !hasAnchorPos) return;
    const pop = popoverRef.current;
    if (pop && typeof (pop as any).showPopover === "function") {
      try {
        (pop as any).showPopover();
      } catch {
        // already open
      }
    }
    return () => {
      if (pop && typeof (pop as any).hidePopover === "function") {
        try {
          (pop as any).hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [hasActivePopover, manageOpen, hasAnchorPos, openPopoverId]);

  // Close popover / manager on Escape, modal open, or outside click
  useEffect(() => {
    if (!openPopoverId && !manageOpen) return;
    const onModalOpened = () => {
      setOpenPopoverId(null);
      setManageOpen(false);
    };
    window.addEventListener("wf:modal-opened", onModalOpened);
    return () => window.removeEventListener("wf:modal-opened", onModalOpened);
  }, [openPopoverId, manageOpen, setOpenPopoverId]);

  useEffect(() => {
    if (!openPopoverId && !manageOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenPopoverId(null);
        setManageOpen(false);
      }
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (wrapRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".sp-popover")) return;
      setOpenPopoverId(null);
      setManageOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [openPopoverId, manageOpen, setOpenPopoverId]);

  if (capablePlugins.length === 0) return null;

  const activePopoverPlugin =
    openPopoverId
      ? capablePlugins.find((p) => (p.tool_id || p.id) === openPopoverId) || null
      : null;

  const pinnedList = pinnedInThread[threadKey] || [];

  return (
    <div className={`ade-plugin-dock ${triggerOnly ? "is-trigger-only" : ""}`} ref={wrapRef}>
      {!triggerOnly && visiblePlugins.length > 0 && (
        <div className="ade-plugin-dock-chips" role="toolbar" aria-label="插件快捷小窗">
          {visiblePlugins.map((p) => {
            const pid = p.tool_id || p.id || "";
            const live = liveDockSummaries[pid];
            const dockAction = resolvePluginDockAction(p);
            const isOpen = openPopoverId === pid;
            const isSplitOpen = dockAction === "split_pane" && activeSplitPluginId === pid;
            const win = openWindows.find((w) => w.id === `plugin-console-${pid}`);
            const isFloatOpen = Boolean(win && !win.minimized);
            const isOnline = live
              ? live.connected || live.online
              : p.status === "ONLINE" || p.status === "ACTIVE";
            const dotClass = live
              ? live.connected
                ? "online"
                : live.online
                  ? "warn"
                  : ""
              : isOnline
                ? "online"
                : "";

            const chipText =
              pid === "serialkit" && live && live.connected
                ? `${live.label}${live.rate ? ` ${live.rate}/s` : ""}`
                : resolvePluginShortLabel(p, isEn);

            const statusNote =
              pid === "serialkit" && live && !live.connected
                ? `（${live.label}）`
                : "";

            const actionHint =
              dockAction === "split_pane"
                ? pick("单击切换右侧分栏 · 双击弹出悬浮窗", "Click to toggle split pane · Double-click to pop out")
                : dockAction === "floating"
                  ? pick("单击打开悬浮窗", "Click to open floating window")
                  : dockAction === "workbench"
                    ? pick("单击进入全屏工作台 · 双击弹出悬浮窗", "Click to open workbench · Double-click to pop out")
                    : pick("单击展开小窗 · 双击弹出悬浮窗", "Click to toggle widget · Double-click to pop out");

            return (
              <button
                key={pid}
                type="button"
                className={`ade-plugin-dock-chip ${isOpen || isSplitOpen ? "is-open" : ""} ${isFloatOpen ? "is-floating" : ""}`}
                aria-expanded={dockAction === "popover" ? isOpen : undefined}
                aria-pressed={dockAction === "split_pane" ? isSplitOpen : undefined}
                title={`${p.label || pid}${statusNote} · ${actionHint}`}
                onClick={() => {
                  setManageOpen(false);
                  if (dockAction === "split_pane" && resolveSplitPaneEnabled(p)) {
                    setOpenPopoverId(null);
                    togglePluginSplitPane(pid);
                    return;
                  }
                  if (dockAction === "floating") {
                    setOpenPopoverId(null);
                    if (win) {
                      focusWindow(win.id);
                    } else {
                      openPluginFloatingWindow(p);
                    }
                    return;
                  }
                  if (dockAction === "workbench") {
                    setOpenPopoverId(null);
                    useGraphStore.getState().setActiveTab(makePluginWorkbenchTab(pid));
                    return;
                  }
                  setOpenPopoverId(isOpen ? null : pid);
                }}
                onDoubleClick={() => {
                  setOpenPopoverId(null);
                  if (win) {
                    focusWindow(win.id);
                  } else {
                    openPluginFloatingWindow(p);
                  }
                }}
              >
                <span className="ade-plugin-dock-glyph">
                  <PluginGlyph plugin={p} pluginId={pid} size={12} />
                </span>
                <span className={`dot ${dotClass}`} style={{ width: 5, height: 5 }} />
                <span className="ade-plugin-dock-label">{chipText}</span>
              </button>
            );
          })}
        </div>
      )}

      <button
        type="button"
        className={`ade-plugin-dock-mgr-btn ${manageOpen ? "active" : ""}`}
        data-testid="plugin-dock-mgr-btn"
        aria-expanded={manageOpen}
        title={
          triggerOnly
            ? pick(
                `插件小窗与悬浮球（已安装 ${capablePlugins.length} 个插件，进入会话后显示底栏胶囊）`,
                `Plugin Widgets & Orbs (${capablePlugins.length} installed; footer pills appear inside threads)`
              )
            : pick("管理底栏插件小窗与悬浮球", "Manage plugin widgets & floating orbs")
        }
        onClick={() => {
          setOpenPopoverId(null);
          setManageOpen((v) => !v);
        }}
      >
        <SlidersHorizontal size={12} />
        {!triggerOnly && visiblePlugins.length === 0 && <span>{pick("插件小窗", "Widgets")}</span>}
      </button>

      {/* Upward Mini-Window Popover (Portaled to body so ancestor overflow never clips it) */}
      {activePopoverPlugin && anchorPos &&
        createPortal(
          (() => {
            const pid = activePopoverPlugin.tool_id || activePopoverPlugin.id || "";
            const isPinned = pinnedList.includes(pid);
            const isBubbleOn = resolveBubbleEnabled(activePopoverPlugin, bubbleEnabled);
            return (
              <div
                ref={popoverRef}
                popover="manual"
                className="ade-plugin-dock-popover"
                role="dialog"
                aria-label={activePopoverPlugin.label || pid}
                style={{ left: anchorPos.left, bottom: anchorPos.bottom }}
              >
                <PluginWidgetCard
                  plugin={activePopoverPlugin}
                  mode="popover"
                  isPinned={isPinned}
                  isBubbleOn={isBubbleOn}
                  onTogglePin={() => {
                    const nowPinned = togglePinInThread(threadKey, pid);
                    onShowToast?.(
                      nowPinned
                        ? pick(`已将「${activePopoverPlugin.label || pid}」钉入当前对话`, `Pinned "${activePopoverPlugin.label || pid}" into this thread`)
                        : pick(`已从当前对话移除「${activePopoverPlugin.label || pid}」`, `Unpinned "${activePopoverPlugin.label || pid}" from this thread`),
                      "info"
                    );
                  }}
                  onToggleBubble={() => {
                    const next = !isBubbleOn;
                    setBubbleEnabled(pid, next);
                    onShowToast?.(
                      next
                        ? pick(`已开启「${activePopoverPlugin.label || pid}」三态悬浮球`, `Enabled floating orb for "${activePopoverPlugin.label || pid}"`)
                        : pick(`已关闭「${activePopoverPlugin.label || pid}」悬浮球`, `Disabled floating orb for "${activePopoverPlugin.label || pid}"`),
                      "info"
                    );
                  }}
                  onOpenFloating={() => {
                    setOpenPopoverId(null);
                    openPluginFloatingWindow(activePopoverPlugin);
                  }}
                  onClose={() => setOpenPopoverId(null)}
                  onShowToast={onShowToast}
                />
              </div>
            );
          })(),
          document.body
        )}

      {/* Dock & Bubble Quick Configurator (Portaled to body) */}
      {manageOpen && anchorPos &&
        createPortal(
          <div
            ref={popoverRef}
            popover="manual"
            className="ade-plugin-dock-mgr-popover"
            data-testid="plugin-dock-mgr-popover"
            role="dialog"
            aria-label={pick("插件小窗配置", "Plugin widget settings")}
            style={{ left: anchorPos.left, bottom: anchorPos.bottom }}
          >
            <div className="ade-plugin-dock-mgr-head">
              <div className="ade-plugin-dock-mgr-head-row">
                <span className="ade-plugin-dock-mgr-title">{pick("插件小窗与悬浮球", "Plugin Widgets & Orbs")}</span>
                <span className="ade-plugin-dock-mgr-count">{capablePlugins.length}</span>
              </div>
              <span className="ade-plugin-dock-mgr-hint">
                {pick("实时控制底栏胶囊、对话钉住与桌面浮标", "Control footer pills, thread pins, and floating orbs")}
              </span>
            </div>
            <div className="ade-plugin-dock-mgr-list">
              {capablePlugins.map((p) => {
                const pid = p.tool_id || p.id || "";
                const inDock = resolveDockVisible(p, dockVisible);
                const headerCapable = isPluginHeaderCapable(p);
                const inHeader = headerCapable ? resolveHeaderVisible(p, headerVisible) : false;
                const inBubble = resolveBubbleEnabled(p, bubbleEnabled);
                const isPinned = pinnedList.includes(pid);
                const hasAnySurface = inDock || inHeader || isPinned || inBubble;
                const subText = p.web_url || (p.has_bridge ? pick("原生本地桥接", "Native local bridge") : pid);
                return (
                  <div key={pid} className="ade-plugin-dock-mgr-row">
                    <span className={`ade-plugin-dock-mgr-icon ${hasAnySurface ? "is-active" : ""}`}>
                      <PluginGlyph plugin={p} pluginId={pid} size={14} />
                    </span>
                    <div className="ade-plugin-dock-mgr-info">
                      <div className="ade-plugin-dock-mgr-name" title={p.label || pid}>
                        {p.label || pid}
                      </div>
                      <div className="ade-plugin-dock-mgr-sub mono" title={subText}>
                        {subText}
                      </div>
                    </div>
                    <div className="ade-plugin-dock-mgr-acts">
                      <div
                        className="ade-mgr-seg-group"
                        role="group"
                        aria-label={pick(`${p.label || pid} 显示位置`, `${p.label || pid} surfaces`)}
                      >
                        {headerCapable && (
                          <button
                            type="button"
                            className={`ade-mgr-toggle ${inHeader ? "on" : ""}`}
                            data-testid={`dock-mgr-header-toggle-${pid}`}
                            aria-pressed={inHeader}
                            disabled={!p.enabled}
                            title={
                              p.enabled
                                ? pick("在对话顶栏右侧显示快捷图标", "Show shortcut icon in chat header")
                                : pick("插件已停用，请先在插件管理中启用", "Plugin disabled — enable it in Engines & Plugins")
                            }
                            onClick={() => setHeaderVisible(pid, !inHeader)}
                          >
                            {pick("顶栏", "Top")}
                          </button>
                        )}
                        <button
                          type="button"
                          className={`ade-mgr-toggle ${inDock ? "on" : ""}`}
                          aria-pressed={inDock}
                          disabled={!p.enabled}
                          title={
                            p.enabled
                              ? pick("在输入框底栏显示快捷胶囊", "Show pill in composer footer")
                              : pick("插件已停用，请先在插件管理中启用", "Plugin disabled — enable it in Engines & Plugins")
                          }
                          onClick={() => setDockVisible(pid, !inDock)}
                        >
                          {pick("底栏", "Bar")}
                        </button>
                        <button
                          type="button"
                          className={`ade-mgr-toggle ${isPinned ? "on" : ""}`}
                          aria-pressed={isPinned}
                          title={pick("钉入当前对话上方", "Pin above current thread")}
                          onClick={() => togglePinInThread(threadKey, pid)}
                        >
                          <Pin size={10} />
                          <span>{pick("对话", "Pin")}</span>
                        </button>
                        <button
                          type="button"
                          className={`ade-mgr-toggle ${inBubble ? "on" : ""}`}
                          aria-pressed={inBubble}
                          disabled={!p.enabled}
                          title={
                            p.enabled
                              ? pick("开启可拖动三态悬浮球", "Enable draggable floating orb")
                              : pick("插件已停用，请先在插件管理中启用", "Plugin disabled — enable it in Engines & Plugins")
                          }
                          onClick={() => setBubbleEnabled(pid, !inBubble)}
                        >
                          <CircleDot size={10} />
                          <span>{pick("浮球", "Orb")}</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        className="ade-mgr-open-btn"
                        aria-label={pick("直接弹出独立悬浮窗", "Pop out floating window")}
                        title={pick("直接弹出独立悬浮窗", "Pop out floating window")}
                        onClick={() => {
                          setManageOpen(false);
                          openPluginFloatingWindow(p);
                        }}
                      >
                        <Maximize2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
