import React, { useEffect, useState } from "react";

export interface SmoothCollapseProps {
  open: boolean;
  className?: string;
  durationMs?: number;
  /** Keep grid wrapper mounted in DOM (ideal for compact sidebar folders to avoid mount/unmount gap snaps). */
  keepMounted?: boolean;
  children: React.ReactNode;
}

/**
 * Silky CSS-grid height accordion (0fr <-> 1fr) with optional lazy-mount on first open
 * and deferred unmount after collapse finishes, preventing both abrupt snaps
 * and idle DOM bloat across long conversation traces.
 */
export const SmoothCollapse: React.FC<SmoothCollapseProps> = ({
  open,
  className = "",
  durationMs,
  keepMounted = false,
  children,
}) => {
  const [rendered, setRendered] = useState(open || keepMounted);
  const [expanded, setExpanded] = useState(open);

  useEffect(() => {
    if (keepMounted) {
      setRendered(true);
      setExpanded(open);
      return;
    }
    if (open) {
      setRendered(true);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }
    setExpanded(false);
    const delay = typeof durationMs === "number" ? Math.max(0, durationMs) + 30 : 260;
    const timer = window.setTimeout(() => setRendered(false), delay);
    return () => window.clearTimeout(timer);
  }, [open, durationMs, keepMounted]);

  if (!keepMounted && !rendered) return null;

  const isOpen = keepMounted ? open : expanded;
  const customStyle =
    typeof durationMs === "number"
      ? ({ "--collapse-dur": `${durationMs}ms` } as React.CSSProperties)
      : undefined;

  return (
    <div
      className={`ade-collapse ${isOpen ? "is-open" : ""} ${className}`.trim()}
      style={customStyle}
      aria-hidden={!isOpen}
      inert={!isOpen ? true : undefined}
    >
      <div className="ade-collapse-inner">{children}</div>
    </div>
  );
};
