import { useEffect, useState, type RefObject } from "react";
import { useWindowStore, type FloatingWindowItem } from "../stores/windowStore";

export interface BoxRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface RectLike {
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export const FLOATING_OVERLAY_GEOMETRY_EVENT = "wf:floating-rect-changed";

export const NATIVE_SURFACE_SLOT_SELECTOR =
  "[data-native-surface-slot], .gf-stage, .gc-stage, .eb-split-stage";

export const PORTAL_POPOVER_SELECTOR =
  ".model-picker-popover, .wf-switcher-popover, .ade-u3-popover, .ade-file-ctx-menu, .ade-thread-menu, .sp-popover:not([popover])";

export const MODAL_BACKDROP_SELECTOR =
  ".modal-backdrop, .ade-prog-modal-backdrop, .ade-qsearch-backdrop, .ade-lightbox-backdrop, .wf-lightbox-backdrop";

export const OVERLAY_MUTATION_SELECTOR = `[popover], dialog, .float-win, .floating-layer, ${PORTAL_POPOVER_SELECTOR}, ${MODAL_BACKDROP_SELECTOR}`;

const PASSIVE_POPOVER_CLASSES = [
  "wf-toast-stack",
  "ade-thread-hover-card",
  "floating-layer",
  "window-dock",
];

const DEFAULT_OVERLAP_PAD_PX = 4;

const registeredNativeRects = new Map<string, BoxRect>();

export function toBoxRect(input: RectLike | null | undefined): BoxRect | null {
  if (!input || typeof input !== "object") return null;
  const left =
    typeof input.left === "number"
      ? input.left
      : typeof input.x === "number"
        ? input.x
        : NaN;
  const top =
    typeof input.top === "number"
      ? input.top
      : typeof input.y === "number"
        ? input.y
        : NaN;
  const right =
    typeof input.right === "number"
      ? input.right
      : typeof input.width === "number"
        ? left + input.width
        : NaN;
  const bottom =
    typeof input.bottom === "number"
      ? input.bottom
      : typeof input.height === "number"
        ? top + input.height
        : NaN;
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return null;
  }
  return { left, top, right, bottom };
}

export function isNonEmptyRect(r: BoxRect | null | undefined): r is BoxRect {
  return Boolean(
    r &&
      Number.isFinite(r.left) &&
      Number.isFinite(r.top) &&
      Number.isFinite(r.right) &&
      Number.isFinite(r.bottom) &&
      r.right - r.left >= 2 &&
      r.bottom - r.top >= 2
  );
}

export function rectsOverlap(
  a: BoxRect | null | undefined,
  b: BoxRect | null | undefined,
  padPx: number = DEFAULT_OVERLAP_PAD_PX
): boolean {
  if (!isNonEmptyRect(a) || !isNonEmptyRect(b)) return false;
  const pad = Number.isFinite(padPx) ? padPx : DEFAULT_OVERLAP_PAD_PX;
  return (
    a.left - pad < b.right &&
    a.right + pad > b.left &&
    a.top - pad < b.bottom &&
    a.bottom + pad > b.top
  );
}

export function notifyFloatingOverlayGeometryChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new Event(FLOATING_OVERLAY_GEOMETRY_EVENT));
  } catch {
    // ignore in minimal environments
  }
}

export function registerNativeSurfaceRect(
  pluginId: string | null | undefined,
  rect: RectLike | null | undefined
): void {
  const pid = (pluginId || "").trim();
  if (!pid) return;
  const box = toBoxRect(rect);
  if (!isNonEmptyRect(box)) return;
  const prev = registeredNativeRects.get(pid);
  if (
    prev &&
    Math.abs(prev.left - box.left) < 1 &&
    Math.abs(prev.top - box.top) < 1 &&
    Math.abs(prev.right - box.right) < 1 &&
    Math.abs(prev.bottom - box.bottom) < 1
  ) {
    return;
  }
  registeredNativeRects.set(pid, box);
  notifyFloatingOverlayGeometryChanged();
}

export function clearNativeSurfaceRect(pluginId: string | null | undefined): void {
  const pid = (pluginId || "").trim();
  if (!pid) return;
  if (registeredNativeRects.delete(pid)) {
    notifyFloatingOverlayGeometryChanged();
  }
}

export function getRegisteredNativeSurfaceRect(
  pluginId: string | null | undefined
): BoxRect | null {
  const pid = (pluginId || "").trim();
  if (!pid) return null;
  return registeredNativeRects.get(pid) ?? null;
}

export function resolveNativeSurfaceTargetRect(
  hostBodyEl: HTMLElement | null | undefined,
  pluginId?: string
): BoxRect | null {
  const bodyRect =
    hostBodyEl && typeof hostBodyEl.getBoundingClientRect === "function"
      ? toBoxRect(hostBodyEl.getBoundingClientRect())
      : null;

  if (hostBodyEl && typeof hostBodyEl.querySelector === "function") {
    try {
      const slotEl = hostBodyEl.querySelector<HTMLElement>(NATIVE_SURFACE_SLOT_SELECTOR);
      if (slotEl && typeof slotEl.getBoundingClientRect === "function") {
        const slotRect = toBoxRect(slotEl.getBoundingClientRect());
        if (isNonEmptyRect(slotRect)) {
          return slotRect;
        }
      }
    } catch {
      // ignore selector failures in synthetic environments
    }
  }

  const registered = getRegisteredNativeSurfaceRect(pluginId);
  if (isNonEmptyRect(registered)) {
    if (!isNonEmptyRect(bodyRect) || rectsOverlap(bodyRect, registered, 16)) {
      return registered;
    }
  }

  return isNonEmptyRect(bodyRect) ? bodyRect : null;
}

export interface NativeOcclusionCheckOptions {
  surface: "split_pane" | "floating";
  hostBodyEl: HTMLElement | null;
  pluginId?: string;
  selfWinId?: string;
  selfWinZ?: number;
  minimized?: boolean;
  hasLightbox?: boolean;
  floatingWindows?: Array<
    Pick<FloatingWindowItem, "id" | "x" | "y" | "w" | "h" | "z" | "minimized" | "maximized">
  >;
  padPx?: number;
}

function queryElementsSafe<T extends Element = HTMLElement>(selector: string): T[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return [];
  }
  try {
    return Array.from(document.querySelectorAll<T>(selector));
  } catch {
    return [];
  }
}

function isPassivePopover(el: Element): boolean {
  const cl = el.classList;
  if (!cl || typeof cl.contains !== "function") return false;
  for (let i = 0; i < PASSIVE_POPOVER_CLASSES.length; i++) {
    if (cl.contains(PASSIVE_POPOVER_CLASSES[i])) return true;
  }
  return false;
}

export function computeNativeSurfaceOccluded(opts: NativeOcclusionCheckOptions): boolean {
  if (opts.minimized) return true;
  if (typeof document === "undefined") return false;
  if (opts.hasLightbox) return true;

  const padPx = opts.padPx ?? DEFAULT_OVERLAP_PAD_PX;

  // 1. Native <dialog open> modals cover the entire viewport with ::backdrop
  const openDialogs = queryElementsSafe<HTMLDialogElement>("dialog[open]");
  if (openDialogs.length > 0) {
    if (opts.surface === "split_pane") {
      return true;
    }
    const ownDlg =
      opts.hostBodyEl && typeof opts.hostBodyEl.closest === "function"
        ? opts.hostBodyEl.closest("dialog[open]")
        : null;
    if (!ownDlg || ownDlg !== openDialogs[openDialogs.length - 1]) {
      return true;
    }
  }

  // 2. Full-viewport non-<dialog> modal backdrops (Quick Search, Image Lightbox, legacy modals)
  const backdrops = queryElementsSafe<HTMLElement>(MODAL_BACKDROP_SELECTOR);
  for (const el of backdrops) {
    if (opts.hostBodyEl && typeof el.contains === "function" && el.contains(opts.hostBodyEl)) {
      continue;
    }
    const r = typeof el.getBoundingClientRect === "function" ? toBoxRect(el.getBoundingClientRect()) : null;
    if (isNonEmptyRect(r)) {
      return true;
    }
  }

  const targetRect = resolveNativeSurfaceTargetRect(opts.hostBodyEl, opts.pluginId);

  // 3. Top-Layer [popover]:popover-open elements — occlude ONLY if spatially overlapping targetRect
  const openPopovers = queryElementsSafe<HTMLElement>("[popover]:popover-open");
  for (const el of openPopovers) {
    if (isPassivePopover(el)) continue;
    if (opts.hostBodyEl && typeof el.contains === "function" && el.contains(opts.hostBodyEl)) {
      continue;
    }
    const r = typeof el.getBoundingClientRect === "function" ? toBoxRect(el.getBoundingClientRect()) : null;
    if (!isNonEmptyRect(r)) continue;
    if (!isNonEmptyRect(targetRect) || rectsOverlap(targetRect, r, padPx)) {
      return true;
    }
  }

  // 4. Non-[popover] portal menus/popovers (e.g. model picker, file context menu) — AABB check
  const portalMenus = queryElementsSafe<HTMLElement>(PORTAL_POPOVER_SELECTOR);
  for (const el of portalMenus) {
    if (opts.hostBodyEl && typeof el.contains === "function" && el.contains(opts.hostBodyEl)) {
      continue;
    }
    const r = typeof el.getBoundingClientRect === "function" ? toBoxRect(el.getBoundingClientRect()) : null;
    if (!isNonEmptyRect(r)) continue;
    if (!isNonEmptyRect(targetRect) || rectsOverlap(targetRect, r, padPx)) {
      return true;
    }
  }

  // 5. Floating windows (.float-win) — AABB check using live DOM rects (reflects live drag transform)
  const seenWinIds = new Set<string>();
  const winEls = queryElementsSafe<HTMLElement>(".float-win");
  for (const winEl of winEls) {
    const wid = winEl.dataset?.winId || "";
    if (wid) seenWinIds.add(wid);
    if (winEl.style?.display === "none") continue;
    if (opts.surface === "floating") {
      if (wid && wid === opts.selfWinId) continue;
      if (opts.hostBodyEl && typeof winEl.contains === "function" && winEl.contains(opts.hostBodyEl)) {
        continue;
      }
      const wz = Number(winEl.dataset?.winZ || winEl.style?.zIndex || 0);
      if (!(wz > (opts.selfWinZ ?? 0))) continue;
    }
    const r = typeof winEl.getBoundingClientRect === "function" ? toBoxRect(winEl.getBoundingClientRect()) : null;
    if (!isNonEmptyRect(r)) continue;
    if (!isNonEmptyRect(targetRect) || rectsOverlap(targetRect, r, padPx)) {
      return true;
    }
  }

  // 6. Store fallback for floating windows opened before React paints .float-win into DOM
  const storeWins = opts.floatingWindows || [];
  if (storeWins.length > 0) {
    const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1920;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 1080;
    for (const w of storeWins) {
      if (w.minimized || seenWinIds.has(w.id)) continue;
      if (opts.surface === "floating") {
        if (w.id === opts.selfWinId || !(w.z > (opts.selfWinZ ?? 0))) continue;
      }
      const wr: BoxRect = w.maximized
        ? { left: 16, top: 16, right: vw - 16, bottom: vh - 16 }
        : { left: w.x, top: w.y, right: w.x + w.w, bottom: w.y + w.h };
      if (!isNonEmptyRect(targetRect) || rectsOverlap(targetRect, wr, padPx)) {
        return true;
      }
    }
  }

  return false;
}

export interface UseNativeSurfaceOcclusionParams {
  enabled?: boolean;
  surface: "split_pane" | "floating";
  hostBodyRef: RefObject<HTMLElement | null>;
  pluginId?: string;
  selfWinId?: string;
  selfWinZ?: number;
  minimized?: boolean;
}

function readWindowStoreOcclusionSnapshot() {
  const s = useWindowStore.getState();
  return {
    hasLightbox: s.lightbox !== null,
    floatingWindows: s.windows,
  };
}

export function useNativeSurfaceOcclusion({
  enabled = true,
  surface,
  hostBodyRef,
  pluginId,
  selfWinId,
  selfWinZ,
  minimized = false,
}: UseNativeSurfaceOcclusionParams): boolean {
  const [overlayOccluded, setOverlayOccluded] = useState<boolean>(() => {
    if (!enabled) return Boolean(minimized);
    const snap = readWindowStoreOcclusionSnapshot();
    return computeNativeSurfaceOccluded({
      surface,
      hostBodyEl: hostBodyRef.current,
      pluginId,
      selfWinId,
      selfWinZ,
      minimized,
      hasLightbox: snap.hasLightbox,
      floatingWindows: snap.floatingWindows,
    });
  });

  useEffect(() => {
    if (!enabled || typeof document === "undefined") {
      setOverlayOccluded(Boolean(minimized));
      return;
    }

    let rafId = 0;
    const syncOccluded = () => {
      const snap = readWindowStoreOcclusionSnapshot();
      const next = computeNativeSurfaceOccluded({
        surface,
        hostBodyEl: hostBodyRef.current,
        pluginId,
        selfWinId,
        selfWinZ,
        minimized,
        hasLightbox: snap.hasLightbox,
        floatingWindows: snap.floatingWindows,
      });
      setOverlayOccluded((prev) => (prev === next ? prev : next));
    };

    // Coalesce into at most one check per animation frame without starving continuous drag/resize.
    const scheduleCheck = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncOccluded();
      });
    };

    const dialogObservers = new Map<HTMLDialogElement, MutationObserver>();
    const watchDialog = (dlg: HTMLDialogElement) => {
      if (dialogObservers.has(dlg) || typeof MutationObserver === "undefined") return;
      const obs = new MutationObserver(scheduleCheck);
      obs.observe(dlg, { attributes: true, attributeFilter: ["open"] });
      dialogObservers.set(dlg, obs);
    };
    const unwatchDialog = (dlg: HTMLDialogElement) => {
      const obs = dialogObservers.get(dlg);
      if (obs) {
        obs.disconnect();
        dialogObservers.delete(dlg);
      }
    };

    if (document.body) {
      for (const child of Array.from(document.body.children)) {
        if (child instanceof HTMLDialogElement) {
          watchDialog(child);
        }
      }
    }

    const nodeMatchesOverlay = (node: Node): boolean => {
      if (!(node instanceof Element)) return false;
      try {
        return (
          node.matches(OVERLAY_MUTATION_SELECTOR) ||
          Boolean(node.querySelector("dialog, .float-win"))
        );
      } catch {
        return false;
      }
    };

    const bodyMo =
      typeof MutationObserver !== "undefined" && document.body
        ? new MutationObserver((mutations) => {
            let relevant = false;
            for (const m of mutations) {
              for (const node of Array.from(m.addedNodes)) {
                if (node instanceof HTMLDialogElement) {
                  watchDialog(node);
                  relevant = true;
                } else if (nodeMatchesOverlay(node)) {
                  relevant = true;
                }
              }
              for (const node of Array.from(m.removedNodes)) {
                if (node instanceof HTMLDialogElement) {
                  unwatchDialog(node);
                  relevant = true;
                } else if (nodeMatchesOverlay(node)) {
                  relevant = true;
                }
              }
            }
            if (relevant) scheduleCheck();
          })
        : null;

    if (bodyMo && document.body) {
      bodyMo.observe(document.body, { childList: true });
    }

    const hostEl = hostBodyRef.current;
    const ro =
      typeof ResizeObserver !== "undefined" && hostEl
        ? new ResizeObserver(scheduleCheck)
        : null;
    if (ro && hostEl) {
      ro.observe(hostEl);
    }

    const unsubWins = useWindowStore.subscribe(scheduleCheck);
    document.addEventListener("toggle", scheduleCheck, true);
    document.addEventListener("close", scheduleCheck, true);
    document.addEventListener("scroll", scheduleCheck, { capture: true, passive: true });
    window.addEventListener("resize", scheduleCheck, { passive: true });
    window.addEventListener(FLOATING_OVERLAY_GEOMETRY_EVENT, scheduleCheck);
    syncOccluded();

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      bodyMo?.disconnect();
      ro?.disconnect();
      for (const obs of dialogObservers.values()) obs.disconnect();
      dialogObservers.clear();
      unsubWins();
      document.removeEventListener("toggle", scheduleCheck, true);
      document.removeEventListener("close", scheduleCheck, true);
      document.removeEventListener("scroll", scheduleCheck, true);
      window.removeEventListener("resize", scheduleCheck);
      window.removeEventListener(FLOATING_OVERLAY_GEOMETRY_EVENT, scheduleCheck);
    };
  }, [enabled, surface, hostBodyRef, pluginId, selfWinId, selfWinZ, minimized]);

  return overlayOccluded;
}
