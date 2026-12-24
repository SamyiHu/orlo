export type ComposerFooterTier = "full" | "compact" | "wrap";

export interface FooterFitMetrics {
  /** Exact width required to display every footer control with its full label on 1 row. */
  fullWidth: number;
  /** Minimum 1-row width after collapsing icon-bearing controls to icon-only and enforcing text readability floors. */
  minRowWidth: number;
}

/**
 * Minimum pixel widths guaranteeing >= ~1.5-2 readable characters + ellipsis (including chevron & compact padding)
 * for text-only controls, and crisp square touch targets for icon-only collapsed controls.
 */
export const FOOTER_PILL_FLOORS = {
  provider: 54,
  model: 62,
  effort: 54,
  generic: 52,
  iconOnly: 26,
  dockProvider: 48,
  dockModel: 54,
  dockEffort: 48,
  dockGeneric: 46,
  dockIconOnly: 24,
} as const;

/**
 * Computes an exact per-pill minimum width floor:
 * - Short labels (e.g. "High", "Low") keep their compact natural width without wasting extra space.
 * - Longer labels (e.g. "Default", "默认深度", "Gemini Neon") clamp to `floorWidth` so they always retain >= 1.5 readable chars + ellipsis.
 */
export function computePillMinWidth(
  fullItemWidth: number,
  floorWidth: number,
  chromeDelta = 8
): number {
  if (!Number.isFinite(fullItemWidth) || fullItemWidth <= 0) {
    return floorWidth;
  }
  const compactNatural = Math.max(28, fullItemWidth - chromeDelta);
  return Math.ceil(Math.min(compactNatural, floorWidth));
}

/**
 * Picks the progressive compression tier for `.composer-footer` based on actual available width:
 * - "full": Enough space to display all controls completely without hiding labels or truncating.
 * - "compact": Insufficient space for full display -> icon-bearing controls collapse to icon-only,
 *   and text-only controls shrink gracefully down to their >= 1.5-char readability floor on 1 row.
 * - "wrap": Even icon-only + readability floors cannot fit on 1 row -> wrap cleanly into 2 rows
 *   without crushing any control below its readability floor.
 */
export function pickComposerFooterTier(
  availableWidth: number,
  metrics: FooterFitMetrics,
  currentTier: ComposerFooterTier = "full",
  hysteresisPx = 6
): ComposerFooterTier {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0 || metrics.fullWidth <= 0) {
    return "full";
  }

  const fullThreshold = currentTier === "full" ? metrics.fullWidth : metrics.fullWidth + hysteresisPx;
  if (availableWidth >= fullThreshold) {
    return "full";
  }

  const compactThreshold = currentTier === "wrap" ? metrics.minRowWidth + hysteresisPx : metrics.minRowWidth;
  if (availableWidth >= compactThreshold) {
    return "compact";
  }

  return "wrap";
}
