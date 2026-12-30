import React, { useEffect, useLayoutEffect, useRef } from "react";
import { measureRelativeBox, type RelativeBox } from "../utils/measureOffset";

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

interface PendingMeasureEntry {
  read: () => { box: RelativeBox | null; trackW: number; trackH: number } | null;
  write: (res: { box: RelativeBox | null; trackW: number; trackH: number } | null, instant: boolean) => void;
  instant: boolean;
}

/**
 * Shared read-then-write frame scheduler so mounting 6+ SlidingIndicatorTrack controls
 * simultaneously (e.g. switching Settings tabs) performs ONE batched layout read followed
 * by ONE batched style write — eliminating interleaved layout thrashing & double React renders.
 */
const pendingTracks = new Map<object, PendingMeasureEntry>();
let flushScheduled = false;

function flushPendingTracks() {
  flushScheduled = false;
  if (pendingTracks.size === 0) return;
  const batch = Array.from(pendingTracks.values());
  pendingTracks.clear();

  // Phase 1: READ all layout geometry first (zero DOM mutations in between)
  const measured = batch.map((entry) => ({
    entry,
    res: entry.read(),
  }));

  // Phase 2: WRITE all thumb styles directly (zero React re-renders)
  for (const { entry, res } of measured) {
    entry.write(res, entry.instant);
  }
}

function scheduleTrackMeasure(key: object, entry: PendingMeasureEntry) {
  const existing = pendingTracks.get(key);
  if (existing) {
    entry.instant = existing.instant && entry.instant;
  }
  pendingTracks.set(key, entry);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flushPendingTracks);
  }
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
  const thumbRef = useRef<HTMLSpanElement>(null);
  const tokenRef = useRef<object>({});
  const mountedRef = useRef(false);
  const lastKeySwitchTsRef = useRef<number>(0);
  const lastTrackSizeRef = useRef<{ w: number; h: number }>({ w: -1, h: -1 });
  const lastAppliedRef = useRef<string>("");

  const applyThumbStyle = (
    res: { box: RelativeBox | null; trackW: number; trackH: number } | null,
    asInstant: boolean
  ) => {
    const thumb = thumbRef.current;
    if (!thumb || !res) return;
    lastTrackSizeRef.current = { w: res.trackW, h: res.trackH };
    const box = res.box;
    if (!box || box.width <= 0 || box.height <= 0) {
      if (lastAppliedRef.current !== "hidden") {
        lastAppliedRef.current = "hidden";
        thumb.style.opacity = "0";
      }
      return;
    }
    const x = Math.round(box.x);
    const y = Math.round(box.y);
    const w = Math.round(box.width);
    const h = Math.round(box.height);
    const sig = `${x},${y},${w},${h}`;
    if (lastAppliedRef.current === sig) return;
    lastAppliedRef.current = sig;

    if (asInstant) {
      thumb.classList.add("is-instant");
    } else {
      thumb.classList.remove("is-instant");
    }
    thumb.style.opacity = "1";
    thumb.style.width = `${w}px`;
    thumb.style.height = `${h}px`;
    thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;

    if (asInstant) {
      requestAnimationFrame(() => {
        thumbRef.current?.classList.remove("is-instant");
      });
    }
  };

  const readTrackBox = () => {
    const track = trackRef.current;
    if (!track) return null;
    const activeEl = track.querySelector<HTMLElement>(".active");
    return {
      box: activeEl ? measureRelativeBox(activeEl, track) : null,
      trackW: track.offsetWidth,
      trackH: track.offsetHeight,
    };
  };

  useLayoutEffect(() => {
    const first = !mountedRef.current;
    mountedRef.current = true;
    if (!first) {
      lastKeySwitchTsRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
    }
    const token = tokenRef.current;
    scheduleTrackMeasure(token, {
      read: readTrackBox,
      write: applyThumbStyle,
      instant: first,
    });
    return () => {
      pendingTracks.delete(token);
    };
  }, [activeKey]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const token = tokenRef.current;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      const cr = entry?.contentRect;
      const nextW = cr ? Math.round(cr.width) : track.offsetWidth;
      const nextH = cr ? Math.round(cr.height) : track.offsetHeight;
      // Skip redundant initial mount callback when size already matches mount measurement
      if (
        lastTrackSizeRef.current.w >= 0 &&
        Math.abs(nextW - lastTrackSizeRef.current.w) <= 1 &&
        Math.abs(nextH - lastTrackSizeRef.current.h) <= 1
      ) {
        return;
      }
      // If the track resized right after a user selection switch (e.g. switching uiStyle or
      // uiDensity alters pill padding/font-size), keep the smooth transition alive instead of snapping!
      const nowTs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const inFlightSlide = nowTs - lastKeySwitchTsRef.current < 320;
      scheduleTrackMeasure(token, {
        read: readTrackBox,
        write: applyThumbStyle,
        instant: !inFlightSlide,
      });
    });
    ro.observe(track);
    return () => {
      ro.disconnect();
      pendingTracks.delete(token);
    };
  }, []);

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
        ref={thumbRef}
        aria-hidden="true"
        className="wf-sliding-thumb is-instant"
        style={{ opacity: 0 }}
      />
      {children}
    </div>
  );
};
