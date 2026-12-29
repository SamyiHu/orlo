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

interface ObstructionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  preferLift: boolean;
}

const OBSTRUCTION_SELECTORS: Array<{ selector: string; preferLift: boolean; narrowOnly?: boolean }> = [
  { selector: ".ade-term-drawer", preferLift: true },
  { selector: ".ade-tour-float", preferLift: true },
  { selector: ".react-flow__panel.react-flow__minimap", preferLift: true },
  { selector: ".copilot-float-fab", preferLift: true },
  { selector: ".copilot-float-card", preferLift: true },
  { selector: ".ade-composer-dock", preferLift: true, narrowOnly: true },
  { selector: ".ade-drawer.open", preferLift: false },
  { selector: ".studio-body .inspector", preferLift: false },
];

function measureObstructions(vw: number): ObstructionRect[] {
  if (typeof document === "undefined") return [];
  const out: ObstructionRect[] = [];
  for (const spec of OBSTRUCTION_SELECTORS) {
    if (spec.narrowOnly && vw >= 1220) continue;
    const nodes = document.querySelectorAll<HTMLElement>(spec.selector);
    nodes.forEach((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) return;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return;
      out.push({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        preferLift: spec.preferLift,
      });
    });
  }
  return out;
}

function rectsOverlap(
  x: number,
  y: number,
  size: number,
  ob: ObstructionRect,
  pad = 10
): boolean {
  return (
    x + size > ob.left - pad &&
    x < ob.right + pad &&
    y + size > ob.top - pad &&
    y < ob.bottom + pad
  );
}

function clampOrbPx(x: number, y: number, vw?: number, vh?: number): { x: number; y: number } {
  const w = vw ?? (typeof window !== "undefined" ? window.innerWidth : 1440);
  const h = vh ?? (typeof window !== "undefined" ? window.innerHeight : 900);
  return {
    x: Math.min(Math.max(x, EDGE_MARGIN), Math.max(EDGE_MARGIN, w - ORB_SIZE - EDGE_MARGIN)),
    y: Math.min(Math.max(y, TOP_SAFE), Math.max(TOP_SAFE, h - ORB_SIZE - EDGE_MARGIN)),
  };
}

function resolveSafeOrbPx(
  rawX: number,
  rawY: number,
  vw: number,
  vh: number,
  obstructions: ObstructionRect[],
  index: number
): { x: number; y: number } {
  let { x, y } = clampOrbPx(rawX, rawY, vw, vh);
  for (let pass = 0; pass < 3; pass += 1) {
    let shifted = false;
    for (const ob of obstructions) {
      if (!rectsOverlap(x, y, ORB_SIZE, ob, 10)) continue;
      if (ob.preferLift) {
        const liftedY = ob.top - ORB_SIZE - 14 - index * 50;
        if (liftedY >= TOP_SAFE) {
          y = liftedY;
          shifted = true;
          continue;
        }
      }
      const leftX = ob.left - ORB_SIZE - 14;
      if (leftX >= EDGE_MARGIN) {
        x = leftX;
        shifted = true;
        continue;
      }
      const fallbackY = ob.top - ORB_SIZE - 14;
      if (fallbackY >= TOP_SAFE) {
        y = fallbackY;
        shifted = true;
      }
    }
    const clamped = clampOrbPx(x, y, vw, vh);
    x = clamped.x;
    y = clamped.y;
    if (!shifted) break;
  }
  return { x, y };
}

function useViewportObstructions() {
  const [state, setState] = useState<{ w: number; h: number; obstructions: ObstructionRect[] }>(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 1440;
    const h = typeof window !== "undefined" ? window.innerHeight : 900;
    return { w, h, obstructions: [] };
  });

  useEffect(() => {
    let rafId = 0;
    let settleTimer = 0;
    const measureNow = () => {
      rafId = 0;
      const w = window.innerWidth;
      const h = window.innerHeight;
      const obstructions = measureObstructions(w);
      setState((prev) => {
        if (
          prev.w === w &&
          prev.h === h &&
          prev.obstructions.length === obstructions.length &&
          prev.obstructions.every(
            (o, i) =>
              Math.abs(o.left - obstructions[i].left) < 2 &&
              Math.abs(o.top - obstructions[i].top) < 2 &&
              Math.abs(o.right - obstructions[i].right) < 2 &&
              Math.abs(o.bottom - obstructions[i].bottom) < 2
          )
        ) {
          return prev;
        }
        return { w, h, obstructions };
      });
    };
    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(measureNow);
    };
    const scheduleWithSettle = () => {
      schedule();
      if (settleTimer) window.clearTimeout(settleTimer);
      // Re-measure after CSS drawer/card slide transitions (180-240ms) settle
      settleTimer = window.setTimeout(() => {
        settleTimer = 0;
        schedule();
      }, 260);
    };
    scheduleWithSettle();
    window.addEventListener("resize", scheduleWithSettle);
    document.addEventListener("transitionend", schedule, true);
    document.addEventListener("animationend", schedule, true);
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleWithSettle)
        : null;
    if (mo && document.body) {
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style", "data-studio-tier"],
      });
    }
    return () => {
      if (settleTimer) window.clearTimeout(settleTimer);
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("resize", scheduleWithSettle);
      document.removeEventListener("transitionend", schedule, true);
      document.removeEventListener("animationend", schedule, true);
      mo?.disconnect();
    };
  }, []);

  return state;
}

const SinglePluginOrb: React.FC<{
  plugin: PluginInfo;
  index: number;
  viewport: { w: number; h: number; obstructions: ObstructionRect[] };
}> = ({ plugin, index, viewport }) => {
  const pid = plugin.tool_id || plugin.id || "";
  const savedPos = usePluginUiStore((s) => s.bubblePos[pid]);
  const setBubblePos = usePluginUiStore((s) => s.setBubblePos);
  const live = usePluginUiStore((s) => s.liveDockSummaries[pid]);
  const openWindows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);

  const [peek, setPeek] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragPx, setDragPx] = useState<{ x: number; y: number } | null>(null);
  const leaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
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
    ? clampOrbPx(dragPx.x, dragPx.y, viewport.w, viewport.h)
    : savedPos
      ? resolveSafeOrbPx(
          savedPos.fx * viewport.w,
          savedPos.fy * viewport.h,
          viewport.w,
          viewport.h,
          viewport.obstructions,
          index
        )
      : resolveSafeOrbPx(
          defaultPos.x,
          defaultPos.y,
          viewport.w,
          viewport.h,
          viewport.obstructions,
          index
        );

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
        <PluginGlyph plugin={plugin} pluginId={pid} size={18} />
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
  const viewport = useViewportObstructions();

  const activeOrbs = useMemo(() => {
    const list = (overview?.plugins || []) as PluginInfo[];
    return list.filter((p) => isPluginUiCapable(p) && resolveBubbleEnabled(p, bubbleEnabled));
  }, [overview?.plugins, bubbleEnabled]);

  if (activeOrbs.length === 0) return null;

  return (
    <div className="ade-plugin-orbs-layer" aria-label="插件悬浮球">
      {activeOrbs.map((p, idx) => (
        <SinglePluginOrb key={p.tool_id || p.id || idx} plugin={p} index={idx} viewport={viewport} />
      ))}
    </div>
  );
};
