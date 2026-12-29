import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  computeRequestedSplitWidth,
  resolveInitialPluginSplitWidth,
} from "../../stores/pluginUiStore";
import type { PluginInfo } from "../../types";

export interface UsePaneGeometryParams {
  workspaceRef: React.RefObject<HTMLDivElement | null>;
  drawerRef: React.RefObject<HTMLElement | null>;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  activeSplitKey: string;
  activeSplitIsFull: boolean;
  activeSplitPlugin: PluginInfo | null;
  activeSplitPluginId: string | null;
  splitPluginLaunchParams: Record<string, unknown> | null;
  pluginSplitLayoutMode: "split" | "full";
  setPluginSplitLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  minChatPx: number;
}

export function usePaneGeometry({
  workspaceRef,
  drawerRef,
  drawerOpen,
  setDrawerOpen,
  activeSplitKey,
  activeSplitIsFull,
  activeSplitPlugin,
  activeSplitPluginId,
  splitPluginLaunchParams,
  pluginSplitLayoutMode,
  setPluginSplitLayoutMode,
  minChatPx,
}: UsePaneGeometryParams) {
  const splitHostRef = useRef<HTMLDivElement | null>(null);
  const splitCloseTimerRef = useRef<number | null>(null);
  const [splitAnimPhase, setSplitAnimPhase] = useState<"open" | "closing">("open");
  const [frozenSplitCloseGeom, setFrozenSplitCloseGeom] = useState<{
    width: number;
    right: number;
  } | null>(null);

  const [splitPaneWidth, setSplitPaneWidth] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem("wf_split_pane_width");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 320 && n <= 1200 ? n : null;
    } catch {
      return null;
    }
  });

  const [drawerWidth, setDrawerWidth] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem("wf_drawer_width");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 220 && n <= 680 ? n : null;
    } catch {
      return null;
    }
  });

  const [resizingTarget, setResizingTarget] = useState<"split" | "drawer" | null>(null);

  const startPaneResize = useCallback(
    (target: "split" | "drawer", e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const wsRect = workspaceRef.current?.getBoundingClientRect();
      const wsWidth = wsRect?.width || window.innerWidth;
      const startX = e.clientX;
      const currentDrawerEl = drawerRef.current;
      const curDrawerW = drawerOpen
        ? currentDrawerEl?.getBoundingClientRect().width || drawerWidth || 320
        : 0;
      const splitEl = workspaceRef.current?.querySelector(
        ".ade-split-host.split, .ade-canvas-split.split, .ade-diff-review.split, .ade-code-preview.split"
      ) as HTMLElement | null;
      const startW =
        target === "drawer"
          ? curDrawerW
          : splitEl?.getBoundingClientRect().width || splitPaneWidth || 460;
      let latestW = startW;

      setResizingTarget(target);
      document.body.classList.add("ade-resizing");

      const splitActive = Boolean(activeSplitKey) && !activeSplitIsFull;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        if (target === "drawer") {
          const minOthers = splitActive ? minChatPx + 280 : 320;
          const maxW = Math.min(680, Math.max(220, wsWidth - minOthers));
          latestW = Math.round(Math.min(maxW, Math.max(220, startW - dx)));
          setDrawerWidth(latestW);
          if (splitActive && splitPaneWidth !== null) {
            const maxSplitForDrawer = Math.max(280, wsWidth - latestW - minChatPx);
            if (splitPaneWidth > maxSplitForDrawer) {
              setSplitPaneWidth(Math.round(maxSplitForDrawer));
            }
          }
        } else {
          const maxW = Math.max(280, wsWidth - curDrawerW - minChatPx);
          latestW = Math.round(Math.min(maxW, Math.max(280, startW - dx)));
          setSplitPaneWidth(latestW);
        }
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.classList.remove("ade-resizing");
        setResizingTarget(null);
        try {
          window.localStorage.setItem(
            target === "drawer" ? "wf_drawer_width" : "wf_split_pane_width",
            String(latestW)
          );
        } catch {
          // ignore storage quota errors
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [
      workspaceRef,
      drawerRef,
      drawerOpen,
      drawerWidth,
      splitPaneWidth,
      activeSplitKey,
      activeSplitIsFull,
      minChatPx,
    ]
  );

  // Close right drawer on Escape when no higher-priority overlay is open
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        document.querySelector(
          ".modal-backdrop, .sp-popover, .model-picker-popover, .ade-qsearch-backdrop, .wf-switcher-popover"
        )
      ) {
        return;
      }
      setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, setDrawerOpen]);

  const cancelPendingSplitClose = useCallback(() => {
    if (splitCloseTimerRef.current !== null) {
      window.clearTimeout(splitCloseTimerRef.current);
      splitCloseTimerRef.current = null;
    }
    setFrozenSplitCloseGeom(null);
  }, []);

  const requestCloseSplitPane = useCallback(
    (clearFn: () => void, isFullMode = false) => {
      cancelPendingSplitClose();
      const instant =
        typeof document !== "undefined" &&
        (document.documentElement.getAttribute("data-perf-mode") === "lite" ||
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
      if (instant || !splitHostRef.current) {
        clearFn();
        setSplitAnimPhase("open");
        return;
      }
      if (!isFullMode) {
        const hostRect = splitHostRef.current.getBoundingClientRect();
        const wsRect = workspaceRef.current?.getBoundingClientRect();
        const curW = Math.round(hostRect.width || splitPaneWidth || 440);
        const rightOffset = wsRect
          ? Math.max(0, Math.round(wsRect.right - hostRect.right))
          : 0;
        setFrozenSplitCloseGeom({ width: curW, right: rightOffset });
      }
      setSplitAnimPhase("closing");
      splitCloseTimerRef.current = window.setTimeout(() => {
        splitCloseTimerRef.current = null;
        clearFn();
        setFrozenSplitCloseGeom(null);
        setSplitAnimPhase("open");
      }, 140);
    },
    [cancelPendingSplitClose, splitPaneWidth, workspaceRef]
  );

  useEffect(
    () => () => {
      if (splitCloseTimerRef.current !== null) {
        window.clearTimeout(splitCloseTimerRef.current);
      }
    },
    []
  );

  useLayoutEffect(() => {
    cancelPendingSplitClose();
    setSplitAnimPhase("open");
  }, [activeSplitKey, cancelPendingSplitClose]);

  // Cancel any pending split-pane close animation ONLY when a new launch arrives
  // (never on splitAnimPhase transitioning to "closing" from clicking the close button).
  const splitAnimPhaseRef = useRef(splitAnimPhase);
  splitAnimPhaseRef.current = splitAnimPhase;
  const prevSplitLaunchParamsRef = useRef(splitPluginLaunchParams);
  useEffect(() => {
    const prevParams = prevSplitLaunchParamsRef.current;
    prevSplitLaunchParamsRef.current = splitPluginLaunchParams;
    if (
      splitPluginLaunchParams &&
      splitPluginLaunchParams !== prevParams &&
      activeSplitPluginId &&
      splitAnimPhaseRef.current === "closing"
    ) {
      cancelPendingSplitClose();
      setSplitAnimPhase("open");
    }
  }, [splitPluginLaunchParams, activeSplitPluginId, cancelPendingSplitClose]);

  const splitPaneWidthRef = useRef<number | null>(splitPaneWidth);
  splitPaneWidthRef.current = splitPaneWidth;
  const pluginSplitLayoutModeRef = useRef(pluginSplitLayoutMode);
  pluginSplitLayoutModeRef.current = pluginSplitLayoutMode;
  const drawerOpenRef = useRef(drawerOpen);
  drawerOpenRef.current = drawerOpen;
  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;

  const handleRequestPluginSplitMinWidth = useCallback(
    (minLogicalPx: number): boolean => {
      if (pluginSplitLayoutModeRef.current === "full") return true;
      const wsW =
        workspaceRef.current?.clientWidth ||
        Math.max(600, window.innerWidth - 240);
      const curDrawerW = drawerOpenRef.current
        ? drawerRef.current?.getBoundingClientRect().width || drawerWidthRef.current || 320
        : 0;
      const curStateW = splitPaneWidthRef.current ?? 0;
      const currentMeasuredW =
        splitHostRef.current?.getBoundingClientRect().width || curStateW;
      const res = computeRequestedSplitWidth({
        requestedPx: minLogicalPx,
        currentPx: Math.max(curStateW, currentMeasuredW),
        workspaceWidth: wsW,
        drawerWidth: curDrawerW,
        minChatPx,
        maxPct: 0.76,
        maxCapPx: 1200,
      });
      if (res.changed || curStateW < res.widthPx) {
        splitPaneWidthRef.current = res.widthPx;
        setSplitPaneWidth(res.widthPx);
      }
      return res.satisfied;
    },
    [workspaceRef, drawerRef, minChatPx]
  );

  // When a plugin split pane first opens with `ui.split_pane_default_width`, ensure the initial
  // width respects both the plugin default AND the narrow-workspace chat floor.
  const activeSplitPluginKey = activeSplitPlugin
    ? activeSplitPlugin.tool_id || activeSplitPlugin.id || ""
    : "";
  useLayoutEffect(() => {
    if (!activeSplitPluginKey || !activeSplitPlugin) return;
    setPluginSplitLayoutMode("split");
    const defW = activeSplitPlugin.ui?.split_pane_default_width;
    if (typeof defW !== "number" || !Number.isFinite(defW) || defW < 320) return;
    const wsW =
      workspaceRef.current?.clientWidth ||
      Math.max(600, window.innerWidth - 240);
    const curDrawerW = drawerOpen
      ? drawerRef.current?.getBoundingClientRect().width || drawerWidth || 320
      : 0;
    const targetW = resolveInitialPluginSplitWidth({
      defaultWidthPx: defW,
      savedSplitWidthPx: splitPaneWidth,
      workspaceWidth: wsW,
      drawerWidth: curDrawerW,
      minChatPx,
      maxPct: 0.76,
      maxCapPx: 1200,
    });
    if (splitPaneWidth === null || splitPaneWidth !== targetW) {
      setSplitPaneWidth(targetW);
    }
    // Intentionally triggers only when opening / switching to a plugin split pane.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSplitPluginKey]);

  const preferredPluginSplitWidth = (() => {
    if (!activeSplitPlugin) return null;
    const defW = activeSplitPlugin.ui?.split_pane_default_width;
    if (typeof defW !== "number" || !Number.isFinite(defW) || defW < 320 || defW > 1200) {
      return null;
    }
    const wsW =
      workspaceRef.current?.clientWidth ||
      (typeof window !== "undefined" ? Math.max(600, window.innerWidth - 240) : 1200);
    const curDrawerW = drawerOpen
      ? drawerRef.current?.getBoundingClientRect().width || drawerWidth || 320
      : 0;
    return resolveInitialPluginSplitWidth({
      defaultWidthPx: defW,
      savedSplitWidthPx: null,
      workspaceWidth: wsW,
      drawerWidth: curDrawerW,
      minChatPx,
      maxPct: 0.76,
      maxCapPx: 1200,
    });
  })();

  const resolvedSplitPaneWidth = splitPaneWidth ?? preferredPluginSplitWidth;
  const splitPaneStyle: React.CSSProperties | undefined = resolvedSplitPaneWidth
    ? ({ "--ade-split-w": `${resolvedSplitPaneWidth}px` } as React.CSSProperties)
    : undefined;
  const drawerStyle: React.CSSProperties | undefined =
    drawerOpen && drawerWidth ? { width: drawerWidth } : undefined;

  return {
    splitHostRef,
    splitAnimPhase,
    frozenSplitCloseGeom,
    splitPaneWidth,
    setSplitPaneWidth,
    drawerWidth,
    setDrawerWidth,
    resizingTarget,
    cancelPendingSplitClose,
    requestCloseSplitPane,
    startPaneResize,
    handleRequestPluginSplitMinWidth,
    splitPaneStyle,
    drawerStyle,
  };
}
