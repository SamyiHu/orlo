import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleDot, Maximize2, Pin, SlidersHorizontal } from "lucide-react";
import { useRunStore } from "../stores/runStore";
import {
  isPluginUiCapable,
  resolveBubbleEnabled,
  resolveDockVisible,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { useWindowStore } from "../stores/windowStore";
import type { PluginInfo } from "../types";
import { getPluginProxyUrl, PluginGlyph, PluginWidgetCard } from "./PluginMiniWidget";

function shortPluginLabel(p: PluginInfo): string {
  const id = p.tool_id || p.id || "";
  if (id === "serialkit") return "串口";
  if (id === "dsh-visio") return "Visio";
  if (id === "mcu-svd-cdb") return "MCU库";
  if (id === "local-media") return "本地媒体";
  const lbl = (p.label || id).trim();
  return lbl.length > 10 ? `${lbl.slice(0, 10)}…` : lbl;
}

export function openPluginFloatingWindow(p: PluginInfo) {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return;
  const saved = usePluginUiStore.getState().windowRects[id];
  const defaultW = saved?.w ?? p.ui?.default_width ?? 920;
  const defaultH = saved?.h ?? p.ui?.default_height ?? 620;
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
  const overview = useRunStore((s) => s.overview);
  const openWindows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);

  const dockVisible = usePluginUiStore((s) => s.dockVisible);
  const bubbleEnabled = usePluginUiStore((s) => s.bubbleEnabled);
  const pinnedInThread = usePluginUiStore((s) => s.pinnedInThread);
  const openPopoverId = usePluginUiStore((s) => s.openDockPopoverId);
  const setOpenPopoverId = usePluginUiStore((s) => s.setOpenDockPopoverId);
  const setDockVisible = usePluginUiStore((s) => s.setDockVisible);
  const setBubbleEnabled = usePluginUiStore((s) => s.setBubbleEnabled);
  const togglePinInThread = usePluginUiStore((s) => s.togglePinInThread);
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

  // Close popover / manager on Escape or outside click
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
      <div className="ade-plugin-dock-chips" role="toolbar" aria-label="插件快捷小窗">
        {!triggerOnly &&
          visiblePlugins.map((p) => {
            const pid = p.tool_id || p.id || "";
            const live = liveDockSummaries[pid];
            const isOpen = openPopoverId === pid;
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
                : shortPluginLabel(p);

            const statusNote =
              pid === "serialkit" && live && !live.connected
                ? `（${live.label}）`
                : "";

            return (
              <button
                key={pid}
                type="button"
                className={`ade-plugin-dock-chip ${isOpen ? "is-open" : ""} ${isFloatOpen ? "is-floating" : ""}`}
                aria-expanded={isOpen}
                title={`${p.label || pid}${statusNote} · 单击展开小窗 · 双击弹出悬浮窗`}
                onClick={() => {
                  setManageOpen(false);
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
                  <PluginGlyph pluginId={pid} size={12} />
                </span>
                <span className={`dot ${dotClass}`} style={{ width: 5, height: 5 }} />
                <span className="ade-plugin-dock-label">{chipText}</span>
              </button>
            );
          })}

        <button
          type="button"
          className={`ade-plugin-dock-mgr-btn ${manageOpen ? "active" : ""}`}
          data-testid="plugin-dock-mgr-btn"
          aria-expanded={manageOpen}
          title={
            triggerOnly
              ? `插件小窗与悬浮球（已安装 ${capablePlugins.length} 个插件，进入会话后显示底栏胶囊）`
              : "管理底栏插件小窗与悬浮球"
          }
          onClick={() => {
            setOpenPopoverId(null);
            setManageOpen((v) => !v);
          }}
        >
          <SlidersHorizontal size={12} />
          {!triggerOnly && visiblePlugins.length === 0 && <span>插件小窗</span>}
        </button>
      </div>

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
                        ? `已将「${activePopoverPlugin.label || pid}」钉入当前对话`
                        : `已从当前对话移除「${activePopoverPlugin.label || pid}」`,
                      "info"
                    );
                  }}
                  onToggleBubble={() => {
                    const next = !isBubbleOn;
                    setBubbleEnabled(pid, next);
                    onShowToast?.(
                      next
                        ? `已开启「${activePopoverPlugin.label || pid}」三态悬浮球`
                        : `已关闭「${activePopoverPlugin.label || pid}」悬浮球`,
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
            aria-label="插件小窗配置"
            style={{ left: anchorPos.left, bottom: anchorPos.bottom }}
          >
            <div className="ade-plugin-dock-mgr-head">
              <div className="ade-plugin-dock-mgr-head-row">
                <span className="ade-plugin-dock-mgr-title">插件小窗与悬浮球</span>
                <span className="ade-plugin-dock-mgr-count">{capablePlugins.length}</span>
              </div>
              <span className="ade-plugin-dock-mgr-hint">实时控制底栏胶囊、对话钉住与桌面浮标</span>
            </div>
            <div className="ade-plugin-dock-mgr-list">
              {capablePlugins.map((p) => {
                const pid = p.tool_id || p.id || "";
                const inDock = resolveDockVisible(p, dockVisible);
                const inBubble = resolveBubbleEnabled(p, bubbleEnabled);
                const isPinned = pinnedList.includes(pid);
                const hasAnySurface = inDock || isPinned || inBubble;
                const subText = p.web_url || (p.has_bridge ? "原生本地桥接" : pid);
                return (
                  <div key={pid} className="ade-plugin-dock-mgr-row">
                    <span className={`ade-plugin-dock-mgr-icon ${hasAnySurface ? "is-active" : ""}`}>
                      <PluginGlyph pluginId={pid} size={14} />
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
                        aria-label={`${p.label || pid} 显示位置`}
                      >
                        <button
                          type="button"
                          className={`ade-mgr-toggle ${inDock ? "on" : ""}`}
                          aria-pressed={inDock}
                          title="在输入框底栏显示快捷胶囊"
                          onClick={() => setDockVisible(pid, !inDock)}
                        >
                          底栏
                        </button>
                        <button
                          type="button"
                          className={`ade-mgr-toggle ${isPinned ? "on" : ""}`}
                          aria-pressed={isPinned}
                          title="钉入当前对话上方"
                          onClick={() => togglePinInThread(threadKey, pid)}
                        >
                          <Pin size={10} />
                          <span>对话</span>
                        </button>
                        <button
                          type="button"
                          className={`ade-mgr-toggle ${inBubble ? "on" : ""}`}
                          aria-pressed={inBubble}
                          title="开启可拖动三态悬浮球"
                          onClick={() => setBubbleEnabled(pid, !inBubble)}
                        >
                          <CircleDot size={10} />
                          <span>浮球</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        className="ade-mgr-open-btn"
                        aria-label="直接弹出独立悬浮窗"
                        title="直接弹出独立悬浮窗"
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
