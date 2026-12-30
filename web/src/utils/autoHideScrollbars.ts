/**
 * Zero-rerender overlay-feel scrollbar controller:
 * - Tracks per-element active scrolling (`data-scrolling="1"`) with idle fade-out
 * - Tracks right-edge hotzone proximity (`data-sb-edge="1"`) for wide stage panes
 *   so hovering the middle of a reading area does not keep a bright gray bar lit
 * - Locks thumb visibility (`data-sb-dragging="1"`) while dragging from the right edge
 * - Syncs soft vertical overflow fade flags (`data-fade-top="1"`, `data-fade-bottom="1"`)
 *   on the sidebar tree container without touching React state
 */

export interface VerticalFadeFlags {
  fadeTop: boolean;
  fadeBottom: boolean;
}

export interface RectBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function computeVerticalFadeFlags(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  thresholdPx = 6
): VerticalFadeFlags {
  if (scrollHeight - clientHeight <= thresholdPx) {
    return { fadeTop: false, fadeBottom: false };
  }
  return {
    fadeTop: scrollTop > thresholdPx,
    fadeBottom: scrollHeight - scrollTop - clientHeight > thresholdPx,
  };
}

export function isPointerInRightScrollbarHotzone(
  clientX: number,
  clientY: number,
  rect: RectBounds,
  hotzoneWidthPx = 26
): boolean {
  if (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  ) {
    return false;
  }
  return rect.right - clientX <= hotzoneWidthPx;
}

function setFlag(el: HTMLElement, attr: string, on: boolean): void {
  if (on) {
    if (el.getAttribute(attr) !== "1") el.setAttribute(attr, "1");
  } else if (el.hasAttribute(attr)) {
    el.removeAttribute(attr);
  }
}

export function syncElementScrollFades(el: HTMLElement | null): void {
  if (!el) return;
  const { fadeTop, fadeBottom } = computeVerticalFadeFlags(
    el.scrollTop,
    el.scrollHeight,
    el.clientHeight
  );
  setFlag(el, "data-fade-top", fadeTop);
  setFlag(el, "data-fade-bottom", fadeBottom);
}

function findEdgeStageScroller(target: EventTarget | null): HTMLElement | null {
  let node: HTMLElement | null =
    target instanceof HTMLElement
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;

  for (let depth = 0; node && depth < 12; depth += 1) {
    if (node.classList.contains("has-overlay-sb")) {
      return null;
    }
    if (node.clientWidth >= 380 && node.scrollHeight > node.clientHeight + 2) {
      const ov = getComputedStyle(node).overflowY;
      if (ov === "auto" || ov === "scroll" || ov === "overlay") {
        return node;
      }
    }
    node = node.parentElement;
  }

  const chat = document.querySelector(".ade-chat-scroll:not(.has-overlay-sb)");
  if (
    chat instanceof HTMLElement &&
    chat.clientWidth >= 380 &&
    chat.scrollHeight > chat.clientHeight + 2
  ) {
    return chat;
  }
  return null;
}

export function installAutoHideScrollbars(scrollIdleMs = 720): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const timers = new WeakMap<HTMLElement, number>();
  const lastScrollResetAt = new WeakMap<HTMLElement, number>();
  let activeEdgeEl: HTMLElement | null = null;
  let draggingEl: HTMLElement | null = null;
  let moveTimer = 0;
  let lastX = -1;
  let lastY = -1;
  let lastEvalX = -1;
  let lastEvalY = -1;
  let lastTarget: EventTarget | null = null;
  let cachedScroller: HTMLElement | null = null;
  let cachedScrollerRect: RectBounds | null = null;
  let cachedRectAt = 0;

  const invalidateScrollerCache = () => {
    cachedScroller = null;
    cachedScrollerRect = null;
    cachedRectAt = 0;
  };

  const setActiveEdge = (next: HTMLElement | null) => {
    if (activeEdgeEl === next) return;
    if (activeEdgeEl) setFlag(activeEdgeEl, "data-sb-edge", false);
    activeEdgeEl = next;
    if (activeEdgeEl) setFlag(activeEdgeEl, "data-sb-edge", true);
  };

  const clearDragging = () => {
    if (!draggingEl) return;
    setFlag(draggingEl, "data-sb-dragging", false);
    draggingEl = null;
  };

  const onScroll = (e: Event) => {
    const rawTarget = e.target;
    if (!(rawTarget instanceof HTMLElement)) return;
    if (rawTarget.classList.contains("has-overlay-sb")) return;
    const now = performance.now();
    const prevAt = lastScrollResetAt.get(rawTarget) || 0;
    const alreadyScrolling = rawTarget.getAttribute("data-scrolling") === "1";

    if (!alreadyScrolling || now - prevAt >= 150) {
      lastScrollResetAt.set(rawTarget, now);
      if (!alreadyScrolling) {
        setFlag(rawTarget, "data-scrolling", true);
      }
      const prev = timers.get(rawTarget);
      if (prev !== undefined) window.clearTimeout(prev);
      const id = window.setTimeout(() => {
        setFlag(rawTarget, "data-scrolling", false);
        timers.delete(rawTarget);
        lastScrollResetAt.delete(rawTarget);
        if (rawTarget.classList.contains("ade-tree-scroll")) {
          syncElementScrollFades(rawTarget);
        }
      }, scrollIdleMs);
      timers.set(rawTarget, id);
      if (rawTarget.classList.contains("ade-tree-scroll")) {
        syncElementScrollFades(rawTarget);
      }
    }
  };

  const evaluatePointerEdge = () => {
    moveTimer = 0;
    if (lastX < 0 || lastY < 0) {
      setActiveEdge(null);
      return;
    }
    lastEvalX = lastX;
    lastEvalY = lastY;

    const now = performance.now();
    // Fast path: reuse cached scroller bounds for ~400ms while pointer remains inside it
    if (
      cachedScroller &&
      cachedScrollerRect &&
      now - cachedRectAt < 400 &&
      cachedScroller.isConnected &&
      lastTarget instanceof Node &&
      cachedScroller.contains(lastTarget)
    ) {
      if (isPointerInRightScrollbarHotzone(lastX, lastY, cachedScrollerRect, 26)) {
        setActiveEdge(cachedScroller);
      } else {
        setActiveEdge(null);
      }
      return;
    }

    const scroller = findEdgeStageScroller(lastTarget);
    if (!scroller) {
      invalidateScrollerCache();
      setActiveEdge(null);
      return;
    }
    const rect = scroller.getBoundingClientRect();
    cachedScroller = scroller;
    cachedScrollerRect = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
    };
    cachedRectAt = now;
    if (isPointerInRightScrollbarHotzone(lastX, lastY, cachedScrollerRect, 26)) {
      setActiveEdge(scroller);
    } else {
      setActiveEdge(null);
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    // Never probe layout or toggle `data-sb-edge` while the user is actively dragging a scrollbar thumb
    if (draggingEl) return;
    lastX = e.clientX;
    lastY = e.clientY;
    lastTarget = e.target;
    if (
      !moveTimer &&
      (Math.abs(lastX - lastEvalX) >= 4 || Math.abs(lastY - lastEvalY) >= 4)
    ) {
      // Throttle right-edge scrollbar proximity checks to ~16Hz instead of 144Hz forced layouts
      moveTimer = window.setTimeout(evaluatePointerEdge, 60);
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const scroller = findEdgeStageScroller(e.target);
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    if (isPointerInRightScrollbarHotzone(e.clientX, e.clientY, rect, 26)) {
      clearDragging();
      draggingEl = scroller;
      setFlag(scroller, "data-sb-dragging", true);
      setActiveEdge(scroller);
    }
  };

  const onPointerLeaveDoc = (e: MouseEvent) => {
    if (e.relatedTarget === null) {
      lastX = -1;
      lastY = -1;
      invalidateScrollerCache();
      setActiveEdge(null);
    }
  };

  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  document.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
  document.addEventListener("mouseout", onPointerLeaveDoc, { passive: true });
  window.addEventListener("resize", invalidateScrollerCache, { passive: true });
  window.addEventListener("pointerup", clearDragging, { passive: true });
  window.addEventListener("pointercancel", clearDragging, { passive: true });
  window.addEventListener("blur", clearDragging, { passive: true });

  return () => {
    if (moveTimer) window.clearTimeout(moveTimer);
    invalidateScrollerCache();
    setActiveEdge(null);
    clearDragging();
    document.removeEventListener("scroll", onScroll, { capture: true });
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerdown", onPointerDown, { capture: true });
    document.removeEventListener("mouseout", onPointerLeaveDoc);
    window.removeEventListener("resize", invalidateScrollerCache);
    window.removeEventListener("pointerup", clearDragging);
    window.removeEventListener("pointercancel", clearDragging);
    window.removeEventListener("blur", clearDragging);
  };
}
