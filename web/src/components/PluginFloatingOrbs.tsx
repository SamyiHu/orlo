import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useRunStore } from "../stores/runStore";
import {
  isPluginUiCapable,
  resolveBubbleEnabled,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { useWindowStore } from "../stores/windowStore";
import type { PluginInfo } from "../types";
import { openPluginFloatingWindow } from "./PluginDockBar";
import { PluginGlyph } from "./PluginMiniWidget";

const ORB_SIZE = 42;
const TOP_SAFE = 56;
const EDGE_MARGIN = 10;

function clampOrbPx(x: number, y: number): { x: number; y: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  return {
    x: Math.min(Math.max(x, EDGE_MARGIN), Math.max(EDGE_MARGIN, vw - ORB_SIZE - EDGE_MARGIN)),
    y: Math.min(Math.max(y, TOP_SAFE), Math.max(TOP_SAFE, vh - ORB_SIZE - EDGE_MARGIN)),
  };
}

const SinglePluginOrb: React.FC<{
  plugin: PluginInfo;
  index: number;
}> = ({ plugin, index }) => {
  const pid = plugin.tool_id || plugin.id || "";
  const savedPos = usePluginUiStore((s) => s.bubblePos[pid]);
  const setBubblePos = usePluginUiStore((s) => s.setBubblePos);
  const live = usePluginUiStore((s) => s.liveDockSummaries[pid]);
  const openWindows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);

  const [peek, setPeek] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1440,
    h: typeof window !== "undefined" ? window.innerHeight : 900,
  }));
  const [dragPx, setDragPx] = useState<{ x: number; y: number } | null>(null);
  const leaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const onResize = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    };
  }, []);

  // Hide orb while the plugin's floating window is open & visible (single entry)
  const existingWin = openWindows.find((w) => w.id === `plugin-console-${pid}`);
  if (existingWin && !existingWin.minimized) {
    return null;
  }

  const defaultPos = {
    x: Math.max(EDGE_MARGIN, viewport.w - ORB_SIZE - 22),
    y: Math.max(TOP_SAFE, viewport.h - ORB_SIZE - 96 - index * 54),
  };

  const resolvedPx = dragPx
    ? clampOrbPx(dragPx.x, dragPx.y)
    : savedPos
      ? clampOrbPx(savedPos.fx * viewport.w, savedPos.fy * viewport.h)
      : clampOrbPx(defaultPos.x, defaultPos.y);

  // Anchor to the right edge when parked on the right half so capsule expands leftward without jitter
  const anchorRight = resolvedPx.x + ORB_SIZE / 2 > viewport.w / 2;
  const rightOffset = Math.max(EDGE_MARGIN, viewport.w - resolvedPx.x - ORB_SIZE);

  const isOnline = live
    ? live.connected || live.online
    : plugin.status === "ONLINE" || plugin.status === "ACTIVE";
  const dotClass = live
    ? live.connected
      ? "online"
      : live.online
        ? "warn"
        : ""
    : isOnline
      ? "online"
      : "";

  const statusText =
    pid === "serialkit" && live
      ? live.label
      : isOnline
        ? "在线"
        : "待启动";

  const openTarget = () => {
    setPeek(false);
    if (existingWin) {
      focusWindow(existingWin.id);
    } else {
      openPluginFloatingWindow(plugin);
    }
  };

  const onPointerEnter = () => {
    if (dragging) return;
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    setPeek(true);
  };

  const onPointerLeave = () => {
    if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = window.setTimeout(() => {
      setPeek(false);
      leaveTimerRef.current = null;
    }, 200);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = resolvedPx.x;
    const origY = resolvedPx.y;
    const startedAt = Date.now();
    let moved = false;
    let lastPos = { x: origX, y: origY };

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 4) {
        moved = true;
        setDragging(true);
        setPeek(false);
      }
      if (moved) {
        lastPos = clampOrbPx(origX + dx, origY + dy);
        setDragPx(lastPos);
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (moved) {
        setDragging(false);
        setDragPx(null);
        setBubblePos(pid, {
          fx: lastPos.x / Math.max(1, window.innerWidth),
          fy: lastPos.y / Math.max(1, window.innerHeight),
        });
      } else if (Date.now() - startedAt < 450) {
        openTarget();
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const posStyle: React.CSSProperties = anchorRight
    ? { top: resolvedPx.y, right: rightOffset }
    : { top: resolvedPx.y, left: resolvedPx.x };

  return (
    <button
      type="button"
      className={`ade-plugin-orb ${peek ? "is-peek" : ""} ${dragging ? "is-dragging" : ""} ${anchorRight ? "anchor-right" : "anchor-left"}`}
      style={posStyle}
      aria-label={`${plugin.label || pid} 悬浮球`}
      aria-expanded={peek}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onPointerEnter}
      onBlur={onPointerLeave}
      onPointerDown={onPointerDown}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openTarget();
        }
      }}
    >
      <span className="ade-plugin-orb-icon">
        <PluginGlyph pluginId={pid} size={18} />
        <span className={`ade-plugin-orb-dot dot ${dotClass}`} />
      </span>
      <span className="ade-plugin-orb-text">
        <span className="ade-plugin-orb-title">{plugin.label || pid}</span>
        <span className="ade-plugin-orb-sub mono">{statusText}</span>
      </span>
      <ChevronRight size={13} className="ade-plugin-orb-arrow" />
    </button>
  );
};

export const PluginFloatingOrbs: React.FC = () => {
  const overview = useRunStore((s) => s.overview);
  const bubbleEnabled = usePluginUiStore((s) => s.bubbleEnabled);

  const activeOrbs = useMemo(() => {
    const list = (overview?.plugins || []) as PluginInfo[];
    return list.filter((p) => isPluginUiCapable(p) && resolveBubbleEnabled(p, bubbleEnabled));
  }, [overview?.plugins, bubbleEnabled]);

  if (activeOrbs.length === 0) return null;

  return (
    <div className="ade-plugin-orbs-layer" aria-label="插件悬浮球">
      {activeOrbs.map((p, idx) => (
        <SinglePluginOrb key={p.tool_id || p.id || idx} plugin={p} index={idx} />
      ))}
    </div>
  );
};
