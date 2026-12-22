import React, { useCallback, useLayoutEffect, useRef, useState } from "react";

export interface SlidingIndicatorTrackProps {
  /** Current active value key (used to re-measure the `.active` child on switch). */
  activeKey: string | number;
  className?: string;
  role?: string;
  ariaLabel?: string;
  testId?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

interface ThumbRect {
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
}

/**
 * M2: Wraps `.ag-seg-pill` or `.ade-pill-tabs` with a shared sliding active indicator
 * that smoothly translates and resizes to whichever child currently has `.active`.
 * Automatically handles multi-row wrapping via `(offsetLeft, offsetTop)` and resize changes.
 */
export const SlidingIndicatorTrack: React.FC<SlidingIndicatorTrackProps> = ({
  activeKey,
  className = "",
  role,
  ariaLabel,
  testId,
  style,
  children,
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false);
  const [instant, setInstant] = useState(true);
  const [rect, setRect] = useState<ThumbRect>({ x: 0, y: 0, w: 0, h: 0, visible: false });

  const measure = useCallback((asInstant: boolean) => {
    const track = trackRef.current;
    if (!track) return;
    const activeEl = track.querySelector<HTMLElement>(".active");
    if (!activeEl) {
      setRect((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const next: ThumbRect = {
      x: activeEl.offsetLeft,
      y: activeEl.offsetTop,
      w: activeEl.offsetWidth,
      h: activeEl.offsetHeight,
      visible: activeEl.offsetWidth > 0 && activeEl.offsetHeight > 0,
    };
    setInstant(asInstant);
    setRect((prev) =>
      prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h && prev.visible === next.visible
        ? prev
        : next
    );
  }, []);

  useLayoutEffect(() => {
    const first = !mountedRef.current;
    measure(first);
    if (first) {
      mountedRef.current = true;
      const raf = requestAnimationFrame(() => setInstant(false));
      return () => cancelAnimationFrame(raf);
    }
  }, [activeKey, measure]);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure(true));
    ro.observe(track);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div
      ref={trackRef}
      role={role}
      aria-label={ariaLabel}
      data-testid={testId}
      className={`${className} has-sliding-thumb`.trim()}
      style={style}
    >
      <span
        aria-hidden="true"
        className={`wf-sliding-thumb ${instant ? "is-instant" : ""}`}
        style={{
          opacity: rect.visible ? 1 : 0,
          width: rect.w,
          height: rect.h,
          transform: `translate3d(${rect.x}px, ${rect.y}px, 0)`,
        }}
      />
      {children}
    </div>
  );
};
