import React, { useEffect, useState } from "react";

export interface SmoothCollapseProps {
  open: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Silky CSS-grid height accordion (0fr <-> 1fr) with lazy-mount on first open
 * and deferred unmount after collapse finishes, preventing both abrupt snaps
 * and idle DOM bloat across long conversation traces.
 */
export const SmoothCollapse: React.FC<SmoothCollapseProps> = ({
  open,
  className = "",
  children,
}) => {
  const [rendered, setRendered] = useState(open);
  const [expanded, setExpanded] = useState(open);

  useEffect(() => {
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
    const timer = window.setTimeout(() => setRendered(false), 260);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!rendered) return null;

  return (
    <div
      className={`ade-collapse ${expanded ? "is-open" : ""} ${className}`.trim()}
      aria-hidden={!expanded}
    >
      <div className="ade-collapse-inner">{children}</div>
    </div>
  );
};
