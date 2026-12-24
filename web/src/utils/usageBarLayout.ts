export type UsageBarTier = "full" | "compact" | "tight" | "wrap";
export type CacheHitTone = "good" | "mid" | "low";

export interface UsageBarMetrics {
  /** Total width required for full labels across left + center + right on 1 row. */
  fullWidth: number;
  /** Width after collapsing secondary center label ("插件小窗" -> icon-only) & tightening gaps. */
  compactWidth: number;
  /** Width after additionally omitting redundant noun prefixes ("总消耗 ", "缓存 ", "额度 ") beside icons. */
  tightWidth: number;
}

/**
 * Classifies Prompt Cache hit rate into semantic warning tiers:
 * - >= 70%: healthy ("good", calm restrained styling)
 * - 40%..69.9%: suboptimal ("mid", amber caution color shift)
 * - < 40%: poor ("low", red/danger alert color shift)
 */
export function classifyCacheHitTone(pct: number): CacheHitTone {
  if (!Number.isFinite(pct) || pct < 40) return "low";
  if (pct < 70) return "mid";
  return "good";
}

/**
 * Formats output generation speed in tokens/sec cleanly with tabular stability.
 */
export function formatTokPerSec(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || tps <= 0) {
    return "-- t/s";
  }
  if (tps >= 100) return `${Math.round(tps)} t/s`;
  return `${tps.toFixed(1)} t/s`;
}

/**
 * Fast CJK-weighted token estimator for live streaming speed readout before turn usage arrives.
 */
export function estimateStreamTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return cjk * 1.45 + other / 4;
}

/**
 * Hysteresis-safe progressive compression selector for the bottom `.ade-usage-bar`.
 * Keeps telemetry on a single clean row across wide, medium, and narrow split panes,
 * only wrapping to 2 rows once width falls below icon+value minimum (`tightWidth`).
 */
export function pickUsageBarTier(
  availableWidth: number,
  metrics: UsageBarMetrics,
  currentTier: UsageBarTier = "full",
  hysteresisPx = 6
): UsageBarTier {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0 || metrics.fullWidth <= 0) {
    return "full";
  }

  const fullThreshold =
    currentTier === "full" ? metrics.fullWidth : metrics.fullWidth + hysteresisPx;
  if (availableWidth >= fullThreshold) {
    return "full";
  }

  const compactThreshold =
    currentTier === "tight" || currentTier === "wrap"
      ? metrics.compactWidth + hysteresisPx
      : metrics.compactWidth;
  if (availableWidth >= compactThreshold) {
    return "compact";
  }

  const tightThreshold =
    currentTier === "wrap" ? metrics.tightWidth + hysteresisPx : metrics.tightWidth;
  if (availableWidth >= tightThreshold) {
    return "tight";
  }

  return "wrap";
}
