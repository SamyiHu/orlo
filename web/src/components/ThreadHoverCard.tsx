import React, { useLayoutEffect, useRef } from "react";
import { Clock, Folder, LayoutGrid, Monitor } from "lucide-react";

export type ThreadHoverStatusKey = "running" | "warn" | "error" | "idle" | "archived";

export interface ThreadHoverPreviewData {
  title: string;
  projectName?: string | null;
  worktreeLabel?: string | null;
  providerLabel: string;
  updatedAt?: string | null;
  statusKey: ThreadHoverStatusKey;
  statusText: string;
  subagentSummary?: string | null;
  hintText?: string | null;
}

export interface ThreadHoverCardProps {
  open: boolean;
  placement: "right" | "bottom";
  anchorRect: DOMRect | null;
  data: ThreadHoverPreviewData | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatHoverTimestamp(iso?: string | null, isEn = false): string {
  if (!iso) return isEn ? "Unknown" : "未知";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const now = new Date();
  const hm = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) return hm;
  const md = `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  if (dt.getFullYear() === now.getFullYear()) return `${md} ${hm}`;
  return `${dt.getFullYear()}-${md} ${hm}`;
}

export const ThreadHoverCard: React.FC<ThreadHoverCardProps> = ({
  open,
  placement,
  anchorRect,
  data,
}) => {
  const popRef = useRef<HTMLDivElement | null>(null);
  const lastDataRef = useRef<ThreadHoverPreviewData | null>(null);
  if (data) lastDataRef.current = data;
  const displayData = data ?? lastDataRef.current;
  const shouldShow = Boolean(open && anchorRect && data);

  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;

    const show = () => {
      try {
        if (!el.matches(":popover-open") && typeof el.showPopover === "function") {
          el.showPopover();
        }
      } catch {
        el.setAttribute("data-open-fallback", "1");
      }
    };
    const hide = () => {
      try {
        if (el.matches(":popover-open") && typeof el.hidePopover === "function") {
          el.hidePopover();
        }
      } catch {
        // ignore popover state mismatch
      }
      el.removeAttribute("data-open-fallback");
    };

    if (!shouldShow || !anchorRect) {
      hide();
      return;
    }

    show();
    // Position accurately after entering the Top Layer
    const margin = 12;
    const gap = placement === "right" ? 10 : 8;
    const rect = el.getBoundingClientRect();
    const cardW = Math.max(220, rect.width || 280);
    const cardH = Math.max(88, rect.height || 136);
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left: number;
    let top: number;

    if (placement === "right") {
      left = anchorRect.right + gap;
      if (left + cardW > vw - margin) {
        left = Math.max(margin, anchorRect.left - cardW - gap);
      }
      top = anchorRect.top - 8;
      if (top + cardH > vh - margin) {
        top = Math.max(margin, vh - cardH - margin);
      }
      top = Math.max(margin, top);
    } else {
      left = anchorRect.left;
      if (left + cardW > vw - margin) {
        left = Math.max(margin, vw - cardW - margin);
      }
      top = anchorRect.bottom + gap;
      if (top + cardH > vh - margin && anchorRect.top - cardH - gap >= margin) {
        top = anchorRect.top - cardH - gap;
      }
      top = Math.max(margin, Math.min(top, vh - cardH - margin));
      left = Math.max(margin, left);
    }

    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }, [shouldShow, anchorRect, placement, data]);

  useLayoutEffect(() => {
    const el = popRef.current;
    return () => {
      if (!el) return;
      try {
        if (el.matches(":popover-open") && typeof el.hidePopover === "function") {
          el.hidePopover();
        }
      } catch {
        // ignore unmount cleanup error
      }
    };
  }, []);

  return (
    <div
      ref={popRef}
      popover="manual"
      role="tooltip"
      data-testid="thread-hover-card"
      className={`ade-thread-hover-card is-${placement}`}
    >
      {displayData && (
        <>
          <div className="ade-thc-title">{displayData.title}</div>
          <div className="ade-thc-rows">
            <div className="ade-thc-row">
              <Folder size={13.5} strokeWidth={1.8} aria-hidden="true" />
              <span className="ade-thc-row-text">
                {displayData.projectName || "未绑定目录"}
                {displayData.worktreeLabel ? (
                  <span className="ade-thc-sub mono"> · {displayData.worktreeLabel}</span>
                ) : null}
              </span>
            </div>
            <div className="ade-thc-row">
              <Monitor size={13.5} strokeWidth={1.8} aria-hidden="true" />
              <span className="ade-thc-row-text">
                {displayData.providerLabel}
                {displayData.subagentSummary ? (
                  <span className="ade-thc-sub"> · {displayData.subagentSummary}</span>
                ) : null}
              </span>
            </div>
            {displayData.updatedAt && (
              <div className="ade-thc-row">
                <Clock size={13.5} strokeWidth={1.8} aria-hidden="true" />
                <span className="ade-thc-row-text tabular-nums">{displayData.updatedAt}</span>
              </div>
            )}
            <div className={`ade-thc-row is-status-${displayData.statusKey}`}>
              <LayoutGrid
                size={13.5}
                strokeWidth={1.8}
                className="ade-thc-status-ico"
                aria-hidden="true"
              />
              <span className="ade-thc-row-text">{displayData.statusText}</span>
            </div>
          </div>
          {displayData.hintText && <div className="ade-thc-hint">{displayData.hintText}</div>}
        </>
      )}
    </div>
  );
};
