import React from "react";
import type { CacheHitTone } from "../utils/usageBarLayout";

export interface CacheIndicatorProps {
  tone: CacheHitTone;
  /** Prompt cache hit percentage (0..100) driving illuminated lattice cells. */
  percent?: number | null;
  /** "lattice" (default; "layers" kept as alias) = 3x3 diagonal-shimmer memory lattice; "dot" = 5px precision dot. */
  variant?: "lattice" | "layers" | "dot";
  size?: number;
}

const LATTICE_COORDS = [2.2, 7.8, 13.4] as const;

/**
 * High-craft, restrained Prompt Cache signifier:
 * - `lattice`: 3x3 precision KV-cache matrix with subtle GPU diagonal shimmer wave
 *   (square geometry balancing the circular liquid pool & context ring on the right).
 * - `dot`: 5px semantic status dot paired with explicit `缓存 XX%` tabular text in dense lists.
 */
export const CacheIndicator: React.FC<CacheIndicatorProps> = ({
  tone,
  percent,
  variant = "lattice",
  size = 15,
}) => {
  if (variant === "dot") {
    return <span className={`ade-cache-dot tone-${tone}`} aria-hidden="true" />;
  }

  const resolvedPct =
    tone === "warmup"
      ? 24
      : typeof percent === "number" && Number.isFinite(percent)
        ? Math.min(100, Math.max(0, percent))
        : tone === "good"
          ? 88
          : tone === "mid"
            ? 58
            : 24;

  const exactLit = (resolvedPct / 100) * 9;
  const fullLit = Math.floor(exactLit);
  const fracLit = exactLit - fullLit;

  return (
    <svg
      className={`ade-cache-lattice tone-${tone}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      {LATTICE_COORDS.map((y, r) =>
        LATTICE_COORDS.map((x, c) => {
          const idx = r * 3 + c;
          const isFull = idx < fullLit;
          const isFrontier = idx === fullLit && fracLit > 0.08;
          const isLit = isFull || isFrontier;
          const baseOpacity = isFull ? 0.78 : isFrontier ? Number((0.28 + fracLit * 0.44).toFixed(2)) : 0;
          const diagIndex = r + c;

          return (
            <g key={idx}>
              <rect
                className="ade-cache-lattice-track"
                x={x}
                y={y}
                width="4.4"
                height="4.4"
                rx="1.2"
              />
              {isLit && (
                <g
                  className={`ade-cache-lattice-cell${isFrontier ? " is-frontier" : ""}`}
                  style={
                    {
                      "--diag-delay": `${diagIndex * 140}ms`,
                      "--cell-base-opacity": String(baseOpacity),
                      transformOrigin: `${x + 2.2}px ${y + 2.2}px`,
                    } as React.CSSProperties
                  }
                >
                  <rect
                    className="ade-cache-lattice-fg"
                    x={x}
                    y={y}
                    width="4.4"
                    height="4.4"
                    rx="1.2"
                  />
                  <rect
                    className="ade-cache-lattice-gleam"
                    x={Number((x + 1.1).toFixed(2))}
                    y={Number((y + 1.1).toFixed(2))}
                    width="2.2"
                    height="2.2"
                    rx="0.6"
                  />
                </g>
              )}
            </g>
          );
        })
      )}
    </svg>
  );
};
