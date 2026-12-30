import React, { useEffect, useRef } from "react";

export interface ChatOverlayScrollbarProps {
  scrollRef: React.RefObject<HTMLDivElement | null>;
}

interface ScrollMetrics {
  clientH: number;
  scrollH: number;
  trackH: number;
  thumbH: number;
  maxScroll: number;
  maxTravel: number;
}

const MIN_THUMB_PX = 36;
const SCROLL_IDLE_MS = 720;

/**
 * 140Hz GPU-composited overlay scrollbar for `.ade-chat-scroll`.
 *
 * Why this exists:
 * - Chromium routes legacy `::-webkit-scrollbar` (`LayoutCustomScrollbar`) thumb dragging
 *   exclusively through the Blink Main Thread (`MainThreadScrollingReason::kCustomScrollbarScrolling`),
 *   dropping scrollbar drag frame rate to 10-17 FPS even when mouse-wheel scrolling runs at 140 FPS
 *   on the GPU Compositor Thread.
 * - By setting `scrollbar-width: none` on `.ade-chat-scroll.has-overlay-sb` and rendering an isolated
 *   `contain: layout style paint` thumb translated via `translate3d(0, y, 0)` with `ResizeObserver`-cached
 *   geometry and `requestAnimationFrame`-coalesced pointer capture, scrollbar thumb dragging runs at
 *   full native monitor refresh rate (120-144+ FPS) with 0 React re-renders and 0 layout thrashing.
 */
export const ChatOverlayScrollbar: React.FC<ChatOverlayScrollbarProps> = React.memo(({ scrollRef }) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const metricsRef = useRef<ScrollMetrics>({
    clientH: 0,
    scrollH: 0,
    trackH: 0,
    thumbH: MIN_THUMB_PX,
    maxScroll: 0,
    maxTravel: 0,
  });

  useEffect(() => {
    const scroller = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!scroller || !track || !thumb) return;

    let scrollRaf = 0;
    let measureRaf = 0;
    let dragRaf = 0;
    let idleTimer = 0;
    let lastIdleResetAt = 0;
    let activePointerId: number | null = null;
    let dragStartY = 0;
    let dragStartScrollTop = 0;
    let pendingClientY = 0;

    const syncThumbPosition = (scrollTop: number) => {
      const { maxScroll, maxTravel } = metricsRef.current;
      if (maxScroll <= 0 || maxTravel <= 0) {
        thumb.style.transform = "translate3d(0, 0px, 0)";
        return;
      }
      const ratio = Math.max(0, Math.min(1, scrollTop / maxScroll));
      const y = ratio * maxTravel;
      thumb.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    };

    const recomputeMetrics = () => {
      measureRaf = 0;
      const clientH = scroller.clientHeight;
      const scrollH = scroller.scrollHeight;
      const trackH = track.clientHeight;
      const overflowPx = scrollH - clientH;

      if (overflowPx <= 2 || clientH <= 0 || trackH <= 8) {
        metricsRef.current = {
          clientH,
          scrollH,
          trackH,
          thumbH: MIN_THUMB_PX,
          maxScroll: 0,
          maxTravel: 0,
        };
        if (track.dataset.overflow !== "0") {
          track.dataset.overflow = "0";
        }
        return;
      }

      const rawThumb = Math.round((clientH / scrollH) * trackH);
      const thumbH = Math.max(MIN_THUMB_PX, Math.min(trackH, rawThumb));
      const maxScroll = Math.max(1, overflowPx);
      const maxTravel = Math.max(1, trackH - thumbH);

      const prev = metricsRef.current;
      metricsRef.current = {
        clientH,
        scrollH,
        trackH,
        thumbH,
        maxScroll,
        maxTravel,
      };
      if (track.dataset.overflow !== "1") {
        track.dataset.overflow = "1";
      }
      if (prev.thumbH !== thumbH || !thumb.style.height) {
        thumb.style.height = `${thumbH}px`;
      }
      syncThumbPosition(scroller.scrollTop);
    };

    const scheduleRecompute = () => {
      if (measureRaf !== 0) return;
      measureRaf = window.requestAnimationFrame(recomputeMetrics);
    };

    const markScrollingActive = () => {
      const now = performance.now();
      const isAlreadyActive = track.dataset.scrolling === "1";
      if (!isAlreadyActive || now - lastIdleResetAt >= 150) {
        lastIdleResetAt = now;
        if (!isAlreadyActive) {
          track.dataset.scrolling = "1";
        }
        if (idleTimer !== 0) window.clearTimeout(idleTimer);
        idleTimer = window.setTimeout(() => {
          idleTimer = 0;
          delete track.dataset.scrolling;
        }, SCROLL_IDLE_MS);
      }
    };

    const onScroll = () => {
      markScrollingActive();
      if (activePointerId !== null) return;
      if (scrollRaf !== 0) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = 0;
        syncThumbPosition(scroller.scrollTop);
      });
    };

    const endDrag = (pointerId?: number) => {
      if (activePointerId === null) return;
      if (pointerId !== undefined && pointerId !== activePointerId) return;
      const pid = activePointerId;
      activePointerId = null;
      if (dragRaf !== 0) {
        window.cancelAnimationFrame(dragRaf);
        dragRaf = 0;
      }
      delete track.dataset.dragging;
      delete document.documentElement.dataset.sbDraggingGlobal;
      try {
        if (track.hasPointerCapture(pid)) {
          track.releasePointerCapture(pid);
        }
      } catch {
        // ignore if already released
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      recomputeMetrics();
      const { maxScroll, maxTravel, thumbH } = metricsRef.current;
      if (maxScroll <= 0 || maxTravel <= 0) return;

      e.preventDefault();
      e.stopPropagation();

      activePointerId = e.pointerId;
      pendingClientY = e.clientY;
      track.dataset.dragging = "1";
      document.documentElement.dataset.sbDraggingGlobal = "1";
      markScrollingActive();

      if (e.target !== thumb) {
        const trackRect = track.getBoundingClientRect();
        const clickOffset = e.clientY - trackRect.top - thumbH / 2;
        const clampedThumbY = Math.max(0, Math.min(maxTravel, clickOffset));
        const nextScrollTop = (clampedThumbY / maxTravel) * maxScroll;
        scroller.scrollTop = nextScrollTop;
        syncThumbPosition(nextScrollTop);
        dragStartY = e.clientY;
        dragStartScrollTop = nextScrollTop;
      } else {
        dragStartY = e.clientY;
        dragStartScrollTop = scroller.scrollTop;
      }

      try {
        track.setPointerCapture(e.pointerId);
      } catch {
        // fallback handled by window pointerup
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      pendingClientY = e.clientY;
      if (dragRaf !== 0) return;
      dragRaf = window.requestAnimationFrame(() => {
        dragRaf = 0;
        if (activePointerId === null) return;
        const { maxScroll, maxTravel } = metricsRef.current;
        if (maxScroll <= 0 || maxTravel <= 0) return;
        const deltaY = pendingClientY - dragStartY;
        const nextScrollTop = Math.max(
          0,
          Math.min(maxScroll, dragStartScrollTop + (deltaY / maxTravel) * maxScroll)
        );
        scroller.scrollTop = nextScrollTop;
        syncThumbPosition(nextScrollTop);
      });
    };

    const onPointerUp = (e: PointerEvent) => endDrag(e.pointerId);
    const onLostCapture = () => endDrag();
    const onWindowBlur = () => endDrag();

    let observedContentEl: Element | null = null;
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => scheduleRecompute())
        : null;
    const syncContentObserver = () => {
      if (!ro) return;
      const nextChild = scroller.firstElementChild;
      if (nextChild !== observedContentEl) {
        if (observedContentEl) ro.unobserve(observedContentEl);
        observedContentEl = nextChild;
        if (observedContentEl) ro.observe(observedContentEl);
      }
    };

    if (ro) {
      ro.observe(scroller);
      ro.observe(track);
      syncContentObserver();
    }

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            syncContentObserver();
            scheduleRecompute();
          })
        : null;
    mo?.observe(scroller, { childList: true });

    recomputeMetrics();

    scroller.addEventListener("scroll", onScroll, { passive: true });
    track.addEventListener("pointerdown", onPointerDown);
    track.addEventListener("pointermove", onPointerMove, { passive: true });
    track.addEventListener("pointerup", onPointerUp, { passive: true });
    track.addEventListener("pointercancel", onPointerUp, { passive: true });
    track.addEventListener("lostpointercapture", onLostCapture);
    window.addEventListener("blur", onWindowBlur, { passive: true });

    return () => {
      endDrag();
      if (scrollRaf !== 0) window.cancelAnimationFrame(scrollRaf);
      if (measureRaf !== 0) window.cancelAnimationFrame(measureRaf);
      if (dragRaf !== 0) window.cancelAnimationFrame(dragRaf);
      if (idleTimer !== 0) window.clearTimeout(idleTimer);
      ro?.disconnect();
      mo?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      track.removeEventListener("pointerdown", onPointerDown);
      track.removeEventListener("pointermove", onPointerMove);
      track.removeEventListener("pointerup", onPointerUp);
      track.removeEventListener("pointercancel", onPointerUp);
      track.removeEventListener("lostpointercapture", onLostCapture);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [scrollRef]);

  return (
    <div
      ref={trackRef}
      className="ade-overlay-sb-track"
      data-testid="chat-overlay-scrollbar"
      data-overflow="0"
      aria-hidden="true"
    >
      <div ref={thumbRef} className="ade-overlay-sb-thumb" />
    </div>
  );
});
