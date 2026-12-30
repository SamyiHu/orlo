import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";

export interface TurnMinimapItem {
  key: string;
  index: number;
  title: string;
  replyPreview: string;
  createdAt?: string;
  isPending?: boolean;
}

export interface MinimapSlot {
  id: string;
  kind: "dot" | "pill";
  turn: TurnMinimapItem;
  turns: TurnMinimapItem[];
  rangeStart: number;
  rangeEnd: number;
  isActive: boolean;
}

/** Consecutive turns separated by >= 45 min (or a calendar day boundary) start a new session segment. */
const SESSION_GAP_MS = 45 * 60 * 1000;
/** Any turn/segment older than 2 hours relative to the thread's latest turn folds into a capsule pill. */
const FOLD_AGE_MS = 2 * 60 * 60 * 1000;
/** Cap recent individual dots so rapid marathon sprints stay clean and vertical. */
const MAX_RECENT_DOTS = 16;
/** Target turn count per folded capsule when splitting a large single-burst history block. */
const BURST_BUCKET_SIZE = 10;
/** Maximum number of folded capsule pills shown above recent dots. */
const MAX_CAPSULE_PILLS = 10;

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const TRIVIAL_REPLY_RE = /^(?:是|是的|好|好的|可以|继续|ok|yes|no|a|b|c|1|2|3|嗯|行|确认)[。！!.、\s]*$/i;

export function stripMarkdownForPreview(raw: string): string {
  if (!raw) return "";
  return String(raw)
    .replace(/```[a-zA-Z0-9_+-]*\s*/g, " ")
    .replace(/```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, " ")
    .replace(/\|/g, " ")
    .replace(/^\s{0,3}(?:#{1,6}|>+)\s*/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

export function parseTurnDate(iso?: string): Date | null {
  const raw = String(iso || "").trim();
  if (!raw) return null;
  let normalized = raw;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(normalized)) {
    normalized = normalized.replace(" ", "T");
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)) {
      normalized += "Z";
    }
  }
  const dt = new Date(normalized);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function localDayKey(dt: Date): string {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function formatHm(dt: Date): string {
  return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
}

export function formatTurnTimestamp(iso?: string, isEn = false): string {
  const dt = parseTurnDate(iso);
  if (!dt) return "";
  const y = dt.getFullYear();
  const m = dt.getMonth() + 1;
  const d = dt.getDate();
  if (isEn) return `${MONTHS_EN[dt.getMonth()]} ${d}, ${y} ${formatHm(dt)}`;
  return `${y}年${m}月${d}日 ${formatHm(dt)}`;
}

function formatTurnShortTime(iso?: string, fallbackIndex?: number): string {
  const dt = parseTurnDate(iso);
  if (dt) return formatHm(dt);
  return fallbackIndex ? `#${fallbackIndex}` : "";
}

function formatGroupMeta(bucket: TurnMinimapItem[], isEn = false): string {
  const countText = isEn ? `${bucket.length} ${bucket.length === 1 ? "turn" : "turns"}` : `${bucket.length} 轮`;
  const firstDt = bucket.map((t) => parseTurnDate(t.createdAt)).find(Boolean) || null;
  const lastDt = [...bucket].reverse().map((t) => parseTurnDate(t.createdAt)).find(Boolean) || null;
  if (!firstDt) {
    const start = bucket[0]?.index ?? 1;
    const end = bucket[bucket.length - 1]?.index ?? start;
    if (isEn) return start === end ? `Turn ${start}` : `Turns ${start}–${end} · ${countText}`;
    return start === end ? `第 ${start} 轮` : `第 ${start}–${end} 轮 · ${countText}`;
  }
  const m1 = firstDt.getMonth() + 1;
  const d1 = firstDt.getDate();
  const hm1 = formatHm(firstDt);
  if (isEn) {
    const mon1 = MONTHS_EN[firstDt.getMonth()];
    const wd1 = WEEKDAYS_EN[firstDt.getDay()];
    if (!lastDt || firstDt.getTime() === lastDt.getTime()) {
      return `${wd1}, ${mon1} ${d1}, ${hm1} · ${countText}`;
    }
    const hm2 = formatHm(lastDt);
    if (localDayKey(firstDt) === localDayKey(lastDt)) {
      return `${wd1}, ${mon1} ${d1}, ${hm1} – ${hm2} · ${countText}`;
    }
    const mon2 = MONTHS_EN[lastDt.getMonth()];
    const d2 = lastDt.getDate();
    return `${mon1} ${d1} ${hm1} – ${mon2} ${d2} ${hm2} · ${countText}`;
  }
  const wd1 = WEEKDAYS_ZH[firstDt.getDay()];
  if (!lastDt || firstDt.getTime() === lastDt.getTime()) {
    return `${m1}月${d1}日${wd1}, ${hm1} · ${countText}`;
  }
  const hm2 = formatHm(lastDt);
  if (localDayKey(firstDt) === localDayKey(lastDt)) {
    return `${m1}月${d1}日${wd1}, ${hm1} – ${hm2} · ${countText}`;
  }
  const m2 = lastDt.getMonth() + 1;
  const d2 = lastDt.getDate();
  return `${m1}月${d1}日 ${hm1} – ${m2}月${d2}日 ${hm2} · ${countText}`;
}

function pickGroupHeadline(bucket: TurnMinimapItem[], threadTitle?: string, isEn = false): string {
  const cleanThread = (threadTitle || "").trim();
  const meaningful = bucket.find(
    (t) => t.title.trim().length >= 5 && !TRIVIAL_REPLY_RE.test(t.title.trim())
  );
  if (meaningful) return meaningful.title;
  if (cleanThread) return cleanThread;
  return bucket[0]?.title || (isEn ? "Earlier Conversation" : "历史对话阶段");
}

function splitLargeBucket(bucket: TurnMinimapItem[], maxPerPill: number): TurnMinimapItem[][] {
  if (bucket.length <= maxPerPill) return [bucket];
  const count = Math.ceil(bucket.length / maxPerPill);
  const out: TurnMinimapItem[][] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * bucket.length) / count);
    const end = Math.floor(((i + 1) * bucket.length) / count);
    const slice = bucket.slice(start, end);
    if (slice.length > 0) out.push(slice);
  }
  return out;
}

function capCapsuleBuckets(buckets: TurnMinimapItem[][], maxPills: number): TurnMinimapItem[][] {
  if (buckets.length <= maxPills) return buckets;
  const merged = buckets.map((b) => [...b]);
  while (merged.length > maxPills) {
    // Merge the two smallest adjacent older buckets to preserve recent session granularity
    let bestIdx = 0;
    let bestCombined = Infinity;
    for (let i = 0; i < merged.length - 1; i++) {
      const combined = merged[i].length + merged[i + 1].length;
      if (combined < bestCombined) {
        bestCombined = combined;
        bestIdx = i;
      }
    }
    merged[bestIdx] = [...merged[bestIdx], ...merged[bestIdx + 1]];
    merged.splice(bestIdx + 1, 1);
  }
  return merged;
}

/**
 * Builds minimap slots with time-aware folding:
 * - Older session segments (separated by >= 45 min gap, calendar day change, or > 2h older
 *   than the latest turn) automatically fold into vertical capsule pills (`kind: "pill"`).
 * - Recent turns in the active window remain individual crisp dots (`kind: "dot"`, capped at 16).
 */
export function buildMinimapSlots(
  turns: TurnMinimapItem[],
  activeTurnKey: string | null
): MinimapSlot[] {
  if (turns.length === 0) return [];

  const parsedTimes = turns.map((t) => parseTurnDate(t.createdAt));
  const latestValidTime = [...parsedTimes].reverse().find(Boolean) || null;

  // Fallback when turns have no timestamps: fold excess older turns above the recent window
  if (!latestValidTime) {
    if (turns.length <= MAX_RECENT_DOTS) {
      return turns.map((t) => ({
        id: t.key,
        kind: "dot",
        turn: t,
        turns: [t],
        rangeStart: t.index,
        rangeEnd: t.index,
        isActive: t.key === activeTurnKey,
      }));
    }
    const splitIdx = turns.length - MAX_RECENT_DOTS;
    const olderBuckets = capCapsuleBuckets(
      splitLargeBucket(turns.slice(0, splitIdx), BURST_BUCKET_SIZE),
      MAX_CAPSULE_PILLS
    );
    const pillSlots: MinimapSlot[] = olderBuckets.map((bucket, idx) => ({
      id: `grp-${idx}-${bucket[0].index}-${bucket[bucket.length - 1].index}`,
      kind: "pill",
      turn: bucket[0],
      turns: bucket,
      rangeStart: bucket[0].index,
      rangeEnd: bucket[bucket.length - 1].index,
      isActive: bucket.some((t) => t.key === activeTurnKey),
    }));
    const dotSlots: MinimapSlot[] = turns.slice(splitIdx).map((t) => ({
      id: t.key,
      kind: "dot",
      turn: t,
      turns: [t],
      rangeStart: t.index,
      rangeEnd: t.index,
      isActive: t.key === activeTurnKey,
    }));
    return [...pillSlots, ...dotSlots];
  }

  // 1. Partition chronologically into contiguous session segments (break on >= 45m gap or calendar day change)
  interface RawSegment {
    turns: TurnMinimapItem[];
    lastMs: number;
    dayKey: string;
  }
  const latestMs = latestValidTime.getTime();
  const latestDay = localDayKey(latestValidTime);
  const segments: RawSegment[] = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const dt = parsedTimes[i];
    const ms = dt ? dt.getTime() : segments.length > 0 ? segments[segments.length - 1].lastMs : latestMs;
    const day = dt ? localDayKey(dt) : segments.length > 0 ? segments[segments.length - 1].dayKey : latestDay;

    if (segments.length === 0) {
      segments.push({ turns: [turn], lastMs: ms, dayKey: day });
      continue;
    }
    const prev = segments[segments.length - 1];
    const gap = Math.abs(ms - prev.lastMs);
    if (gap >= SESSION_GAP_MS || day !== prev.dayKey) {
      segments.push({ turns: [turn], lastMs: ms, dayKey: day });
    } else {
      prev.turns.push(turn);
      prev.lastMs = ms;
    }
  }

  // 2. Fold all prior session segments (before the latest active session) AND any turns in the
  //    latest segment that exceed FOLD_AGE_MS or MAX_RECENT_DOTS into vertical capsule pills.
  const foldedBuckets: TurnMinimapItem[][] = [];
  for (let sIdx = 0; sIdx < segments.length - 1; sIdx++) {
    const seg = segments[sIdx];
    const isOlderSegment =
      latestMs - seg.lastMs >= SESSION_GAP_MS || seg.dayKey !== latestDay;
    if (isOlderSegment) {
      foldedBuckets.push(...splitLargeBucket(seg.turns, 18));
    } else {
      // Unlikely fallback if timestamps were out-of-order: keep in next step
      segments[segments.length - 1].turns = [...seg.turns, ...segments[segments.length - 1].turns];
    }
  }

  // Latest active segment: split out turns older than FOLD_AGE_MS or exceeding MAX_RECENT_DOTS
  const latestSeg = segments[segments.length - 1];
  const latestTurns = latestSeg.turns;
  let recentStart = 0;
  for (let i = 0; i < latestTurns.length; i++) {
    const dt = parseTurnDate(latestTurns[i].createdAt);
    if (dt && latestMs - dt.getTime() > FOLD_AGE_MS && i < latestTurns.length - 1) {
      recentStart = i + 1;
    }
  }
  if (latestTurns.length - recentStart > MAX_RECENT_DOTS) {
    recentStart = latestTurns.length - MAX_RECENT_DOTS;
  }

  if (recentStart > 0) {
    foldedBuckets.push(...splitLargeBucket(latestTurns.slice(0, recentStart), BURST_BUCKET_SIZE));
  }
  const recentTurns = latestTurns.slice(recentStart);

  const cappedBuckets = capCapsuleBuckets(foldedBuckets, MAX_CAPSULE_PILLS);

  const pillSlots: MinimapSlot[] = cappedBuckets.map((bucket, idx) => {
    const activeInside = bucket.find((t) => t.key === activeTurnKey);
    return {
      id: `grp-${idx}-${bucket[0].index}-${bucket[bucket.length - 1].index}`,
      kind: "pill",
      turn: activeInside || bucket[0],
      turns: bucket,
      rangeStart: bucket[0].index,
      rangeEnd: bucket[bucket.length - 1].index,
      isActive: Boolean(activeInside),
    };
  });

  const dotSlots: MinimapSlot[] = recentTurns.map((t) => ({
    id: t.key,
    kind: "dot",
    turn: t,
    turns: [t],
    rangeStart: t.index,
    rangeEnd: t.index,
    isActive: t.key === activeTurnKey,
  }));

  return [...pillSlots, ...dotSlots];
}

interface TurnMinimapProps {
  turns: TurnMinimapItem[];
  activeTurnKey: string | null;
  threadTitle?: string;
  onJumpToTurn: (key: string) => void;
}

export const TurnMinimap: React.FC<TurnMinimapProps> = React.memo(({
  turns,
  activeTurnKey,
  threadTitle,
  onJumpToTurn,
}) => {
  const { isEn, pick } = useI18n();
  const [hoveredSlotId, setHoveredSlotId] = useState<string | null>(null);
  const [cardTop, setCardTop] = useState<number>(0);

  const navRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const tickRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const scrubbingRef = useRef(false);
  const hoveredIdRef = useRef<string | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const slots = useMemo(
    () => buildMinimapSlots(turns, activeTurnKey),
    [turns, activeTurnKey]
  );

  const hoveredSlot = useMemo(
    () => (hoveredSlotId ? slots.find((s) => s.id === hoveredSlotId) || null : null),
    [slots, hoveredSlotId]
  );

  const cancelScheduledClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const setHoveredImmediate = useCallback(
    (id: string | null) => {
      cancelScheduledClose();
      hoveredIdRef.current = id;
      setHoveredSlotId(id);
    },
    [cancelScheduledClose]
  );

  const scheduleClose = useCallback(() => {
    cancelScheduledClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (!scrubbingRef.current) {
        hoveredIdRef.current = null;
        setHoveredSlotId(null);
      }
    }, 150);
  }, [cancelScheduledClose]);

  useEffect(() => {
    return () => {
      cancelScheduledClose();
    };
  }, [cancelScheduledClose]);

  const findNearestSlotId = useCallback(
    (clientY: number): string | null => {
      let bestId: string | null = null;
      let bestDist = Infinity;
      for (const s of slots) {
        const el = tickRefs.current[s.id];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const centerY = rect.top + rect.height / 2;
        const d = Math.abs(clientY - centerY);
        if (d < bestDist) {
          bestDist = d;
          bestId = s.id;
        }
      }
      return bestId;
    },
    [slots]
  );

  useLayoutEffect(() => {
    if (!hoveredSlotId) return;
    const nav = navRef.current;
    const btn = tickRefs.current[hoveredSlotId];
    if (!nav || !btn) return;
    const navRect = nav.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const stage = nav.offsetParent as HTMLElement | null;
    const stageRect = stage
      ? stage.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight };
    const cardH = cardRef.current?.offsetHeight || (hoveredSlot?.kind === "pill" ? 260 : 132);
    const btnCenterY = btnRect.top + btnRect.height / 2;
    const minTop = stageRect.top + 12;
    const maxTop = Math.max(minTop, stageRect.bottom - cardH - 12);
    const desiredTop = hoveredSlot?.kind === "pill" ? btnRect.top - 16 : btnCenterY - cardH / 2;
    const viewportTop = Math.min(maxTop, Math.max(minTop, desiredTop));
    setCardTop(Math.round(viewportTop - navRect.top));
  }, [hoveredSlotId, hoveredSlot?.kind, hoveredSlot?.turns.length, slots.length, hoveredSlot?.turn.replyPreview, hoveredSlot?.turn.title]);

  if (turns.length < 2) return null;

  const formattedTime = hoveredSlot ? formatTurnTimestamp(hoveredSlot.turn.createdAt, isEn) : "";
  const lastPillIdx = slots.reduce((acc, s, idx) => (s.kind === "pill" ? idx : acc), -1);

  return (
    <nav
      ref={navRef}
      className="ade-turn-minimap"
      aria-label={pick("对话轮次快速导航", "Conversation turn navigation")}
      onMouseEnter={cancelScheduledClose}
      onMouseLeave={() => {
        if (!scrubbingRef.current) scheduleClose();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        if ((e.target as HTMLElement | null)?.closest(".ade-turn-card")) return;
        scrubbingRef.current = true;
        cancelScheduledClose();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore capture error
        }
        const hitId = findNearestSlotId(e.clientY);
        if (hitId) setHoveredImmediate(hitId);
      }}
      onPointerMove={(e) => {
        if (!scrubbingRef.current) return;
        const hitId = findNearestSlotId(e.clientY);
        if (hitId && hitId !== hoveredIdRef.current) {
          setHoveredImmediate(hitId);
        }
      }}
      onPointerUp={(e) => {
        if (!scrubbingRef.current) return;
        scrubbingRef.current = false;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // ignore capture error
        }
        const targetId = findNearestSlotId(e.clientY) || hoveredIdRef.current;
        const targetSlot = targetId ? slots.find((s) => s.id === targetId) : null;
        if (targetSlot) {
          onJumpToTurn(targetSlot.turn.key);
        }
        if (!navRef.current?.matches(":hover")) {
          setHoveredImmediate(null);
        }
      }}
      onPointerCancel={() => {
        scrubbingRef.current = false;
        setHoveredImmediate(null);
      }}
    >
      {slots.map((s, idx) => {
        const isHovered = hoveredSlotId === s.id;
        const isLastPill = s.kind === "pill" && idx === lastPillIdx && idx < slots.length - 1;
        const rangeLabel =
          s.rangeStart === s.rangeEnd
            ? pick(`第 ${s.turn.index} 轮`, `Turn ${s.turn.index}`)
            : pick(
                `第 ${s.rangeStart}–${s.rangeEnd} 轮（共 ${s.turns.length} 轮）`,
                `Turns ${s.rangeStart}–${s.rangeEnd} (${s.turns.length} turns)`
              );
        return (
          <button
            key={s.id}
            ref={(el) => {
              tickRefs.current[s.id] = el;
            }}
            type="button"
            className={`ade-turn-tick ${s.kind === "pill" ? "is-pill" : "is-dot"} ${isLastPill ? "is-group-end" : ""} ${s.isActive ? "is-active" : ""} ${isHovered ? "is-hovered" : ""}`}
            aria-label={pick(`跳转到${rangeLabel}：${s.turn.title}`, `Jump to ${rangeLabel}: ${s.turn.title}`)}
            aria-current={s.isActive ? "true" : undefined}
            data-slot-kind={s.kind}
            onMouseEnter={() => {
              if (!scrubbingRef.current) setHoveredImmediate(s.id);
            }}
            onFocus={() => setHoveredImmediate(s.id)}
            onBlur={(e) => {
              const nextFocus = e.relatedTarget as HTMLElement | null;
              if (nextFocus && navRef.current?.contains(nextFocus)) return;
              if (!scrubbingRef.current) scheduleClose();
            }}
            onClick={(e) => {
              // Pointer clicks are handled in onPointerUp; handle keyboard activation here
              if (e.detail === 0) {
                onJumpToTurn(s.turn.key);
              }
            }}
          >
            <span className={s.kind === "pill" ? "ade-turn-pill" : "ade-turn-dot"} />
          </button>
        );
      })}

      {hoveredSlot && hoveredSlot.kind === "pill" && (
        <div
          ref={cardRef}
          className="ade-turn-card is-group"
          role="dialog"
          aria-label={pick("历史折叠对话轮次", "Collapsed earlier turns")}
          style={{ top: cardTop }}
          onMouseEnter={cancelScheduledClose}
          onMouseLeave={() => {
            if (!scrubbingRef.current) scheduleClose();
          }}
        >
          <div className="ade-turn-group-head">
            <div
              className="ade-turn-card-title"
              title={pickGroupHeadline(hoveredSlot.turns, threadTitle, isEn)}
            >
              {pickGroupHeadline(hoveredSlot.turns, threadTitle, isEn)}
            </div>
            <div className="ade-turn-group-meta">{formatGroupMeta(hoveredSlot.turns, isEn)}</div>
          </div>

          <div className="ade-turn-group-list">
            {hoveredSlot.turns.map((t) => {
              const rowActive = t.key === activeTurnKey;
              return (
                <button
                  key={t.key}
                  type="button"
                  className={`ade-turn-group-row ${rowActive ? "is-active" : ""}`}
                  title={t.title}
                  onClick={() => {
                    onJumpToTurn(t.key);
                    setHoveredImmediate(null);
                  }}
                >
                  <span className="ade-turn-group-time">
                    {formatTurnShortTime(t.createdAt, t.index)}
                  </span>
                  <span className="ade-turn-group-text">{t.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {hoveredSlot && hoveredSlot.kind === "dot" && (
        <div
          ref={cardRef}
          className="ade-turn-card"
          role="tooltip"
          style={{ top: cardTop }}
        >
          <div className="ade-turn-card-title">{hoveredSlot.turn.title}</div>
          <div className="ade-turn-card-body">
            {hoveredSlot.turn.replyPreview ||
              (hoveredSlot.turn.isPending
                ? pick("正在生成回复…", "Generating reply…")
                : pick("暂无回复摘要", "No reply summary"))}
          </div>
          <div className="ade-turn-card-foot">
            <span className="ade-turn-card-counter">
              {pick(`第 ${hoveredSlot.turn.index} / ${turns.length} 轮`, `${hoveredSlot.turn.index} of ${turns.length}`)}
            </span>
            {formattedTime && (
              <span className="ade-turn-card-time">{formattedTime}</span>
            )}
          </div>
        </div>
      )}
    </nav>
  );
});
