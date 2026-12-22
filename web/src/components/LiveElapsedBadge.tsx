import React, { useEffect, useState } from "react";

interface LiveElapsedBadgeProps {
  active: boolean;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Self-contained elapsed timer badge (200ms tick) isolated from heavy parent
 * components (DailyWorkbench / RunTrackerPanel / TurnTraceGroup) so active
 * turns never trigger 10Hz full-tree re-renders.
 */
export const LiveElapsedBadge: React.FC<LiveElapsedBadgeProps> = React.memo(
  ({ active, className = "mono", style }) => {
    const [elapsedSec, setElapsedSec] = useState(0);

    useEffect(() => {
      if (!active) {
        setElapsedSec(0);
        return;
      }
      const t0 = Date.now();
      setElapsedSec(0);
      const timer = window.setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - t0) / 100) / 10);
      }, 200);
      return () => window.clearInterval(timer);
    }, [active]);

    if (!active) return null;

    return (
      <span className={className} style={style}>
        {elapsedSec.toFixed(1)}s
      </span>
    );
  }
);
LiveElapsedBadge.displayName = "LiveElapsedBadge";
