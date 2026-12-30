import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Check, Info, X } from "lucide-react";
import { useRunStore, type ToastItem } from "../stores/runStore";
import { useI18n } from "../i18n";

interface ToastMetrics {
  width: number;
  height: number;
}

interface ToastCardProps {
  item: ToastItem;
  depth: number;
  expanded: boolean;
  stackHasFocus: boolean;
  offsetY: number;
  onMeasure: (id: number, metrics: ToastMetrics) => void;
  onDismiss: (id: number, returnFocus: boolean) => void;
}

const ToastCard: React.FC<ToastCardProps> = ({
  item,
  depth,
  expanded,
  stackHasFocus,
  offsetY,
  onMeasure,
  onDismiss,
}) => {
  const { pick } = useI18n();
  const [exiting, setExiting] = useState(false);
  const [selfHover, setSelfHover] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef(Date.now());
  const timerRef = useRef<number | null>(null);

  const paused = expanded || selfHover || hasFocus || stackHasFocus;

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const report = () => {
      onMeasure(item.id, {
        width: Math.ceil(el.offsetWidth),
        height: Math.ceil(el.offsetHeight),
      });
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [item.id, item.text, item.actionLabel, onMeasure]);

  const triggerClose = useCallback(
    (returnFocus = false) => {
      if (exiting) return;
      setExiting(true);
      window.setTimeout(() => onDismiss(item.id, returnFocus), 170);
    },
    [exiting, item.id, onDismiss]
  );

  useEffect(() => {
    if (paused || exiting) return;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => triggerClose(false), Math.max(200, remainingRef.current));
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, exiting, triggerClose]);

  const collapsedY = Math.min(depth, 2) * 9;
  const y = expanded ? offsetY : collapsedY;
  const scale = expanded ? 1 : Math.max(0.9, 1 - depth * 0.04);
  const opacity = exiting
    ? 0
    : expanded
      ? 1
      : depth > 2
        ? 0
        : Math.max(0.5, 1 - depth * 0.24);

  return (
    <div
      ref={cardRef}
      data-toast-id={item.id}
      className={`wf-toast tone-${item.tone} ${exiting ? "is-exiting" : ""} ${depth > 0 && !expanded ? "is-stacked" : ""}`}
      style={{
        zIndex: 40 - depth,
        opacity,
        transform: `translate3d(-50%, ${exiting ? y - 6 : y}px, 0) scale(${exiting ? scale * 0.96 : scale})`,
        pointerEvents: depth > 2 && !expanded ? "none" : "auto",
      }}
      onMouseEnter={() => setSelfHover(true)}
      onMouseLeave={() => setSelfHover(false)}
      onFocus={() => setHasFocus(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setHasFocus(false);
        }
      }}
    >
      <span className="wf-toast-icon" aria-hidden="true">
        {item.tone === "error" ? (
          <AlertCircle size={14} strokeWidth={2.2} />
        ) : item.tone === "ok" ? (
          <Check size={14} strokeWidth={2.5} />
        ) : (
          <Info size={14} strokeWidth={2.2} />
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
            triggerClose(true);
            fn?.();
          }}
        >
          {item.actionLabel}
        </button>
      )}
      <button
        type="button"
        className="wf-toast-close"
        aria-label={pick("关闭通知", "Dismiss notification")}
        onClick={() => {
          const hadFocus = Boolean(cardRef.current?.contains(document.activeElement));
          triggerClose(hadFocus);
        }}
      >
        <X size={12.5} strokeWidth={2.2} />
      </button>
    </div>
  );
};

/**
 * M5: Compact Inverted Frosted HUD Toast Stack (Figma / Arc inspired).
 * - Always-mounted `popover="manual"` Top-Layer region with `role="region"`.
 * - Announces text cleanly via progressive `document.ariaNotify()` or persistent live region fallback.
 * - Hovering or focusing inside the stack expands multi-toasts and pauses auto-dismiss timers.
 */
export const ToastHost: React.FC = () => {
  const { pick } = useI18n();
  const toasts = useRunStore((s) => s.toasts);
  const dismissToast = useRunStore((s) => s.dismissToast);
  const [expanded, setExpanded] = useState(false);
  const [stackHasFocus, setStackHasFocus] = useState(false);
  const [metrics, setMetrics] = useState<Record<number, ToastMetrics>>({});
  const [politeMsg, setPoliteMsg] = useState("");
  const [assertiveMsg, setAssertiveMsg] = useState("");
  const stackRef = useRef<
    (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null
  >(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const lastAnnouncedIdRef = useRef<number>(0);

  const latestToast = toasts.length > 0 ? toasts[toasts.length - 1] : null;
  const latestToastId = latestToast ? latestToast.id : 0;

  const syncAnchor = useCallback(() => {
    const el = stackRef.current;
    if (!el || typeof document === "undefined") return;

    // When a full-viewport native <dialog open> modal is active, center on the viewport.
    if (document.querySelector("dialog[open]")) {
      el.style.setProperty("--wf-toast-center-x", "50%");
      el.style.removeProperty("--wf-toast-max-w");
      return;
    }

    // Otherwise align horizontally with the main workspace card (.ade-content-host), not 100vw.
    // While a right split pane is open (which may host a native WebView2 / ego window that is
    // always composited ABOVE DOM), center on the chat column so toasts are never hidden.
    const openSplit = document.querySelector(".ade-split-host.split:not(.is-closing)");
    const mainColumn = openSplit
      ? document.querySelector<HTMLElement>(".ade-main-column")
      : null;
    const host = mainColumn || document.querySelector<HTMLElement>(".ade-content-host");
    if (host) {
      const rect = host.getBoundingClientRect();
      if (rect.width > 0) {
        const centerX = Math.round(rect.left + rect.width / 2);
        const maxW = Math.max(220, Math.round(rect.width - 32));
        el.style.setProperty("--wf-toast-center-x", `${centerX}px`);
        el.style.setProperty("--wf-toast-max-w", `${maxW}px`);
        return;
      }
    }

    el.style.setProperty("--wf-toast-center-x", "50%");
    el.style.removeProperty("--wf-toast-max-w");
  }, []);

  // Synchronously position before paint & showPopover() so the first frame never jumps from 50%.
  useLayoutEffect(() => {
    syncAnchor();
    if (toasts.length === 0) return;

    const handleResize = () => syncAnchor();
    window.addEventListener("resize", handleResize);

    const host = document.querySelector<HTMLElement>(".ade-content-host");
    let ro: ResizeObserver | null = null;
    if (host && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => syncAnchor());
      ro.observe(host);
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && document.body) {
      const nodeContainsDialog = (node: Node): boolean =>
        node instanceof HTMLDialogElement ||
        (node instanceof Element && Boolean(node.querySelector("dialog")));

      mo = new MutationObserver((mutations) => {
        let touchedDialog = false;
        let openedDialog = false;
        for (const m of mutations) {
          if (m.type === "attributes" && m.target instanceof HTMLDialogElement) {
            touchedDialog = true;
            if (m.target.open) openedDialog = true;
          } else if (m.type === "childList") {
            const addedDialog = [...m.addedNodes].some(nodeContainsDialog);
            const removedDialog = [...m.removedNodes].some(nodeContainsDialog);
            if (addedDialog || removedDialog) {
              touchedDialog = true;
              if (addedDialog && document.querySelector("dialog[open]")) {
                openedDialog = true;
              }
            }
          }
        }
        if (!touchedDialog) return;
        syncAnchor();
        // If a native <dialog> opened while a toast is already visible, re-promote the
        // toast popover above the newly opened <dialog> in Chromium's Top-Layer stack.
        if (openedDialog) {
          const el = stackRef.current;
          if (el && typeof el.showPopover === "function" && typeof el.hidePopover === "function") {
            try {
              if (el.matches(":popover-open")) {
                el.hidePopover();
                el.showPopover();
              }
            } catch {
              // ignore
            }
          }
        }
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["open"],
      });
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [toasts.length, latestToastId, syncAnchor]);

  // Promote or hide native Top-Layer manual popover cleanly
  useLayoutEffect(() => {
    const el = stackRef.current;
    if (!el || typeof el.showPopover !== "function") return;
    if (toasts.length === 0) {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
      } catch {
        // ignore
      }
      return;
    }
    try {
      // Re-promote to top of Top Layer whenever a new toast arrives (stays above open <dialog>)
      if (el.matches(":popover-open")) el.hidePopover();
      el.showPopover();
    } catch {
      // fallback to fixed z-index
    }
  }, [toasts.length, latestToastId]);

  // Announce newly arrived toast text only (never button chrome), using ariaNotify() with live-region fallback
  useEffect(() => {
    if (!latestToast || latestToast.id === lastAnnouncedIdRef.current) return;
    lastAnnouncedIdRef.current = latestToast.id;
    const announcement = latestToast.actionLabel
      ? `${latestToast.text}，含可用操作`
      : latestToast.text;

    const docWithNotify = document as Document & {
      ariaNotify?: (text: string, options?: { priority?: "normal" | "high" }) => void;
    };
    if (typeof docWithNotify.ariaNotify === "function") {
      try {
        docWithNotify.ariaNotify(announcement, {
          priority: latestToast.tone === "error" ? "high" : "normal",
        });
        return;
      } catch {
        // fallback to live region below
      }
    }

    if (latestToast.tone === "error") {
      setAssertiveMsg("");
      const raf = window.requestAnimationFrame(() => setAssertiveMsg(announcement));
      return () => window.cancelAnimationFrame(raf);
    }
    setPoliteMsg("");
    const raf = window.requestAnimationFrame(() => setPoliteMsg(announcement));
    return () => window.cancelAnimationFrame(raf);
  }, [latestToast]);

  useEffect(() => {
    if (toasts.length <= 1 && expanded) {
      setExpanded(false);
    }
    if (toasts.length === 0 && stackHasFocus) {
      setStackHasFocus(false);
    }
  }, [toasts.length, expanded, stackHasFocus]);

  const handleMeasure = useCallback((id: number, m: ToastMetrics) => {
    setMetrics((prev) => {
      const cur = prev[id];
      if (cur && cur.width === m.width && cur.height === m.height) return prev;
      return { ...prev, [id]: m };
    });
  }, []);

  const handleDismiss = useCallback(
    (id: number, returnFocus: boolean) => {
      const remaining = useRunStore.getState().toasts.filter((t) => t.id !== id);
      dismissToast(id);
      if (!returnFocus) return;
      window.requestAnimationFrame(() => {
        if (remaining.length > 0) {
          const nextEl = stackRef.current?.querySelector<HTMLButtonElement>(
            `.wf-toast[data-toast-id="${remaining[remaining.length - 1].id}"] .wf-toast-close`
          );
          if (nextEl) {
            nextEl.focus();
            return;
          }
        }
        const prev = prevFocusRef.current;
        prevFocusRef.current = null;
        if (prev && prev.isConnected && typeof prev.focus === "function") {
          prev.focus();
        }
      });
    },
    [dismissToast]
  );

  // Render newest first (depth 0 = frontmost)
  const ordered = [...toasts].reverse();
  const gap = 8;
  const offsets: number[] = [];
  let accY = 0;
  let maxWidth = 220;
  for (let i = 0; i < ordered.length; i++) {
    offsets.push(accY);
    const m = metrics[ordered[i].id];
    accY += (m?.height || 38) + gap;
    if (m?.width && m.width > maxWidth) maxWidth = m.width;
  }
  const frontHeight = ordered.length > 0 ? metrics[ordered[0].id]?.height || 38 : 0;
  const collapsedHeight =
    ordered.length > 0 ? frontHeight + Math.min(ordered.length - 1, 2) * 9 : 0;
  const expandedHeight = ordered.length > 0 ? Math.max(frontHeight, accY - gap) : 0;

  return (
    <>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {politeMsg}
      </div>
      <div className="sr-only" aria-live="assertive" aria-atomic="true">
        {assertiveMsg}
      </div>
      <div
        ref={stackRef}
        {...({ popover: "manual" } as Record<string, string>)}
        role="region"
        aria-label={pick("系统通知", "Notifications")}
        className={`wf-toast-stack ${ordered.length === 0 ? "is-empty" : ""} ${expanded ? "is-expanded" : ""} ${ordered.length > 1 ? "has-multiple" : ""}`}
        data-toast-count={ordered.length}
        style={
          ordered.length > 0
            ? {
                width: maxWidth,
                height: expanded ? expandedHeight : collapsedHeight,
              }
            : undefined
        }
        onMouseEnter={() => {
          if (ordered.length > 1) setExpanded(true);
        }}
        onMouseLeave={() => {
          if (!stackHasFocus) setExpanded(false);
        }}
        onFocusCapture={(e) => {
          const from = e.relatedTarget;
          if (from instanceof HTMLElement && !stackRef.current?.contains(from)) {
            prevFocusRef.current = from;
          }
          setStackHasFocus(true);
          if (ordered.length > 1) setExpanded(true);
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setStackHasFocus(false);
            setExpanded(false);
          }
        }}
      >
        {ordered.map((item, depth) => (
          <ToastCard
            key={item.id}
            item={item}
            depth={depth}
            expanded={expanded}
            stackHasFocus={stackHasFocus}
            offsetY={offsets[depth]}
            onMeasure={handleMeasure}
            onDismiss={handleDismiss}
          />
        ))}
      </div>
    </>
  );
};
