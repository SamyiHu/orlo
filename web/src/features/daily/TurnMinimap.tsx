import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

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
  rangeStart: number;
  rangeEnd: number;
  isActive: boolean;
}

const MAX_UNCOMPRESSED = 25;
const WINDOW_SIZE = 21;
const MAX_CLUSTER_PILLS = 4;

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

export function formatTurnTimestamp(iso?: string): string {
  const raw = String(iso || "").trim();
  if (!raw) return "";
  let normalized = raw;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(normalized)) {
    normalized = normalized.replace(" ", "T");
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)) {
      normalized += "Z";
    }
  }
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) return "";
  const y = dt.getFullYear();
  const m = dt.getMonth() + 1;
  const d = dt.getDate();
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${y}年${m}月${d}日 ${hh}:${mm}`;
}

function buildClusterPills(
  items: TurnMinimapItem[],
  prefix: "pre" | "post",
  activeTurnKey: string | null
): MinimapSlot[] {
  if (items.length === 0) return [];
  const k = Math.min(MAX_CLUSTER_PILLS, items.length);
  const slots: MinimapSlot[] = [];
  for (let i = 0; i < k; i++) {
    const start = Math.floor((i * items.length) / k);
    const end = Math.floor(((i + 1) * items.length) / k);
    const bucket = items.slice(start, end);
    if (bucket.length === 0) continue;
    const rep = prefix === "pre" ? bucket[0] : bucket[bucket.length - 1];
    slots.push({
      id: `${prefix}-${i}-${bucket[0].index}-${bucket[bucket.length - 1].index}`,
      kind: "pill",
      turn: rep,
      rangeStart: bucket[0].index,
      rangeEnd: bucket[bucket.length - 1].index,
      isActive: bucket.some((t) => t.key === activeTurnKey),
    });
  }
  return slots;
}

export function buildMinimapSlots(
  turns: TurnMinimapItem[],
  activeTurnKey: string | null
): MinimapSlot[] {
  if (turns.length <= MAX_UNCOMPRESSED) {
    return turns.map((t) => ({
      id: t.key,
      kind: "dot",
      turn: t,
      rangeStart: t.index,
      rangeEnd: t.index,
      isActive: t.key === activeTurnKey,
    }));
  }

  let activeIdx = turns.findIndex((t) => t.key === activeTurnKey);
  if (activeIdx < 0) activeIdx = turns.length - 1;

  const half = Math.floor(WINDOW_SIZE / 2);
  let winStart = activeIdx - half;
  let winEnd = winStart + WINDOW_SIZE - 1;
  if (winStart < 0) {
    winStart = 0;
    winEnd = WINDOW_SIZE - 1;
  }
  if (winEnd >= turns.length) {
    winEnd = turns.length - 1;
    winStart = Math.max(0, winEnd - WINDOW_SIZE + 1);
  }

  const prefixPills = buildClusterPills(turns.slice(0, winStart), "pre", activeTurnKey);
  const windowDots: MinimapSlot[] = turns.slice(winStart, winEnd + 1).map((t) => ({
    id: t.key,
    kind: "dot",
    turn: t,
    rangeStart: t.index,
    rangeEnd: t.index,
    isActive: t.key === activeTurnKey,
  }));
  const suffixPills = buildClusterPills(turns.slice(winEnd + 1), "post", activeTurnKey);

  return [...prefixPills, ...windowDots, ...suffixPills];
}

interface TurnMinimapProps {
  turns: TurnMinimapItem[];
  activeTurnKey: string | null;
  onJumpToTurn: (key: string) => void;
}

export const TurnMinimap: React.FC<TurnMinimapProps> = ({
  turns,
  activeTurnKey,
  onJumpToTurn,
}) => {
  const [hoveredSlotId, setHoveredSlotId] = useState<string | null>(null);
  const [cardTop, setCardTop] = useState<number>(0);

  const navRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const tickRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const scrubbingRef = useRef(false);
  const hoveredIdRef = useRef<string | null>(null);

  const slots = useMemo(
    () => buildMinimapSlots(turns, activeTurnKey),
    [turns, activeTurnKey]
  );

  const hoveredSlot = useMemo(
    () => (hoveredSlotId ? slots.find((s) => s.id === hoveredSlotId) || null : null),
    [slots, hoveredSlotId]
  );

  const setHovered = useCallback((id: string | null) => {
    hoveredIdRef.current = id;
    setHoveredSlotId(id);
  }, []);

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
    const cardH = cardRef.current?.offsetHeight || 132;
    const btnCenterY = btnRect.top + btnRect.height / 2;
    const minTop = stageRect.top + 12;
    const maxTop = Math.max(minTop, stageRect.bottom - cardH - 12);
    const viewportTop = Math.min(maxTop, Math.max(minTop, btnCenterY - cardH / 2));
    setCardTop(Math.round(viewportTop - navRect.top));
  }, [hoveredSlotId, slots.length, hoveredSlot?.turn.replyPreview, hoveredSlot?.turn.title]);

  if (turns.length < 2) return null;

  const formattedTime = hoveredSlot ? formatTurnTimestamp(hoveredSlot.turn.createdAt) : "";

  return (
    <nav
      ref={navRef}
      className="ade-turn-minimap"
      aria-label="对话轮次快速导航"
      onMouseLeave={() => {
        if (!scrubbingRef.current) setHovered(null);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        scrubbingRef.current = true;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore capture error
        }
        const hitId = findNearestSlotId(e.clientY);
        if (hitId) setHovered(hitId);
      }}
      onPointerMove={(e) => {
        if (!scrubbingRef.current) return;
        const hitId = findNearestSlotId(e.clientY);
        if (hitId && hitId !== hoveredIdRef.current) {
          setHovered(hitId);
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
          setHovered(null);
        }
      }}
      onPointerCancel={() => {
        scrubbingRef.current = false;
        setHovered(null);
      }}
    >
      {slots.map((s) => {
        const isHovered = hoveredSlotId === s.id;
        const rangeLabel =
          s.rangeStart === s.rangeEnd
            ? `第 ${s.turn.index} 轮`
            : `第 ${s.rangeStart}–${s.rangeEnd} 轮`;
        return (
          <button
            key={s.id}
            ref={(el) => {
              tickRefs.current[s.id] = el;
            }}
            type="button"
            className={`ade-turn-tick ${s.kind === "pill" ? "is-pill" : "is-dot"} ${s.isActive ? "is-active" : ""} ${isHovered ? "is-hovered" : ""}`}
            aria-label={`跳转到${rangeLabel}：${s.turn.title}`}
            aria-current={s.isActive ? "true" : undefined}
            onMouseEnter={() => {
              if (!scrubbingRef.current) setHovered(s.id);
            }}
            onFocus={() => setHovered(s.id)}
            onBlur={() => {
              if (!scrubbingRef.current) setHovered(null);
            }}
            onClick={(e) => {
              // Pointer clicks are already handled onPointerUp; handle keyboard activation here
              if (e.detail === 0) {
                onJumpToTurn(s.turn.key);
              }
            }}
          >
            <span className={s.kind === "pill" ? "ade-turn-pill" : "ade-turn-dot"} />
          </button>
        );
      })}

      {hoveredSlot && (
        <div
          ref={cardRef}
          className="ade-turn-card"
          role="tooltip"
          style={{ top: cardTop }}
        >
          <div className="ade-turn-card-title">{hoveredSlot.turn.title}</div>
          <div className="ade-turn-card-body">
            {hoveredSlot.turn.replyPreview ||
              (hoveredSlot.turn.isPending ? "正在生成回复…" : "暂无回复摘要")}
          </div>
          <div className="ade-turn-card-foot">
            <span className="ade-turn-card-counter">
              {hoveredSlot.rangeStart === hoveredSlot.rangeEnd
                ? `${hoveredSlot.turn.index} of ${turns.length}`
                : `${hoveredSlot.rangeStart}–${hoveredSlot.rangeEnd} of ${turns.length}`}
            </span>
            {formattedTime && (
              <span className="ade-turn-card-time">{formattedTime}</span>
            )}
          </div>
        </div>
      )}
    </nav>
  );
};
