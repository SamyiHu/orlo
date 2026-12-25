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

export const MAX_ACTIVE_GAP_MS = 2500;

/**
 * Tracks fencepost-safe live streaming throughput (`t/s`) across thought and message chunks:
 * - Chunk 1 of any burst only anchors the start timestamp (never inflates the numerator)
 * - Excludes TTFT, network stalls (`> 2500ms`), tool-call/permission waits, and finish delays
 * - Smooths live updates with a gentle EMA so bursty chunks never spike to 700+ t/s
 */
export class ActiveStreamSpeedMeter {
  private lastChunkAtMs = 0;
  private activeMs = 0;
  private tokens = 0;
  private smoothedTps: number | null = null;

  onChunk(text: string, nowMs: number): void {
    if (!text) return;
    if (this.lastChunkAtMs <= 0) {
      this.lastChunkAtMs = nowMs;
      return;
    }
    const dt = nowMs - this.lastChunkAtMs;
    if (dt < 0 || dt > MAX_ACTIVE_GAP_MS) {
      this.lastChunkAtMs = nowMs;
      return;
    }
    if (dt > 0) {
      this.activeMs += dt;
      this.tokens += estimateStreamTokens(text);
    }
    this.lastChunkAtMs = nowMs;
  }

  pauseBurst(): void {
    this.lastChunkAtMs = 0;
  }

  getTps(): number | null {
    if (this.activeMs < 500 || this.tokens < 10) return null;
    const raw = this.tokens / (this.activeMs / 1000);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const clamped = Math.min(2000, Math.max(0.1, raw));
    this.smoothedTps =
      this.smoothedTps === null ? clamped : this.smoothedTps * 0.35 + clamped * 0.65;
    return Math.round(this.smoothedTps * 10) / 10;
  }

  reset(): void {
    this.lastChunkAtMs = 0;
    this.activeMs = 0;
    this.tokens = 0;
    this.smoothedTps = null;
  }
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
