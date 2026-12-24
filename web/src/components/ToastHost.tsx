import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useRunStore, type ToastItem } from "../stores/runStore";

interface ToastCardProps {
  item: ToastItem;
  depth: number;
  expanded: boolean;
  offsetY: number;
  onMeasure: (id: number, h: number) => void;
  onDismiss: (id: number) => void;
}

const ToastCard: React.FC<ToastCardProps> = ({
  item,
  depth,
  expanded,
  offsetY,
  onMeasure,
  onDismiss,
}) => {
  const [exiting, setExiting] = useState(false);
  const [selfHover, setSelfHover] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef(Date.now());
  const timerRef = useRef<number | null>(null);

  const paused = expanded || selfHover;

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    onMeasure(item.id, el.offsetHeight);
  }, [item.id, item.text, onMeasure]);

  const triggerClose = () => {
    if (exiting) return;
    setExiting(true);
    window.setTimeout(() => onDismiss(item.id), 180);
  };

  useEffect(() => {
    if (paused || exiting) return;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(triggerClose, Math.max(200, remainingRef.current));
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, exiting]);

  const collapsedY = Math.min(depth, 2) * 10;
  const y = expanded ? offsetY : collapsedY;
  const scale = expanded ? 1 : Math.max(0.88, 1 - depth * 0.045);
  const opacity = exiting
    ? 0
    : expanded
      ? 1
      : depth > 2
        ? 0
        : Math.max(0.55, 1 - depth * 0.22);

  return (
    <div
      ref={cardRef}
      role={item.tone === "error" ? "alert" : "status"}
      aria-live={item.tone === "error" ? "assertive" : "polite"}
      className={`wf-toast tone-${item.tone} ${exiting ? "is-exiting" : ""} ${depth > 0 && !expanded ? "is-stacked" : ""}`}
      style={
        {
          "--toast-dur": `${item.duration}ms`,
          zIndex: 40 - depth,
          opacity,
          transform: `translate3d(0, ${exiting ? y - 8 : y}px, 0) scale(${exiting ? scale * 0.96 : scale})`,
          pointerEvents: depth > 2 && !expanded ? "none" : "auto",
        } as React.CSSProperties
      }
      onMouseEnter={() => setSelfHover(true)}
      onMouseLeave={() => setSelfHover(false)}
    >
      <span className="wf-toast-badge" aria-hidden="true">
        {item.tone === "error" ? (
          <AlertCircle size={14} />
        ) : item.tone === "ok" ? (
          <CheckCircle2 size={14} />
        ) : (
          <Info size={14} />
        )}
      </span>
      <span className="wf-toast-text">{item.text}</span>
      {item.actionLabel && item.onAction && (
        <button
          type="button"
          className="wf-toast-action"
          data-testid="toast-undo-action-btn"
          onClick={() => {
            if (exiting) return;
            const fn = item.onAction;
            triggerClose();
            fn?.();
          }}
        >
          {item.actionLabel}
        </button>
      )}
      <button
        type="button"
        className="wf-toast-close"
        aria-label="关闭通知"
        onClick={triggerClose}
      >
        <X size={13} />
      </button>
      <span
        className={`wf-toast-progress ${paused ? "is-paused" : ""}`}
        aria-hidden="true"
      />
    </div>
  );
};

/**
 * M5: Hover-expandable stacked Toast Deck adapted from uilibrary.dev Toast Stack.
 * Stacks multiple concurrent notifications compactly at top-center; hovering expands
 * the full stack smoothly and pauses auto-dismiss timers.
 */
export const ToastHost: React.FC = () => {
  const toasts = useRunStore((s) => s.toasts);
  const dismissToast = useRunStore((s) => s.dismissToast);
  const [expanded, setExpanded] = useState(false);
  const [heights, setHeights] = useState<Record<number, number>>({});
  const stackRef = useRef<(HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null>(null);
  const latestToastId = toasts.length > 0 ? toasts[toasts.length - 1].id : 0;

  useLayoutEffect(() => {
    const el = stackRef.current;
    if (!el || toasts.length === 0 || typeof el.showPopover !== "function") return;
    try {
      // Re-promote to top of Top Layer whenever a new toast arrives (stays above open <dialog>)
      if (el.matches(":popover-open")) el.hidePopover();
      el.showPopover();
    } catch {
      // fallback to fixed z-index
    }
    return () => {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
      } catch {
        // ignore
      }
    };
  }, [toasts.length > 0, latestToastId]);

  useEffect(() => {
    if (toasts.length <= 1 && expanded) {
      setExpanded(false);
    }
  }, [toasts.length, expanded]);

  const handleMeasure = React.useCallback((id: number, h: number) => {
    setHeights((prev) => (prev[id] === h ? prev : { ...prev, [id]: h }));
  }, []);

  if (toasts.length === 0) return null;

  // Render newest first (depth 0 = frontmost)
  const ordered = [...toasts].reverse();
  const gap = 8;
  const offsets: number[] = [];
  let accY = 0;
  for (let i = 0; i < ordered.length; i++) {
    offsets.push(accY);
    accY += (heights[ordered[i].id] || 46) + gap;
  }
  const frontHeight = heights[ordered[0].id] || 46;
  const collapsedHeight = frontHeight + Math.min(ordered.length - 1, 2) * 10;
  const expandedHeight = Math.max(frontHeight, accY - gap);

  return (
    <div
      ref={stackRef}
      {...({ popover: "manual" } as Record<string, string>)}
      className={`wf-toast-stack ${expanded ? "is-expanded" : ""} ${ordered.length > 1 ? "has-multiple" : ""}`}
      aria-label="系统通知"
      data-toast-count={ordered.length}
      style={{
        height: expanded ? expandedHeight : collapsedHeight,
      }}
      onMouseEnter={() => {
        if (ordered.length > 1) setExpanded(true);
      }}
      onMouseLeave={() => setExpanded(false)}
    >
      {ordered.map((item, depth) => (
        <ToastCard
          key={item.id}
          item={item}
          depth={depth}
          expanded={expanded}
          offsetY={offsets[depth]}
          onMeasure={handleMeasure}
          onDismiss={dismissToast}
        />
      ))}
    </div>
  );
};
