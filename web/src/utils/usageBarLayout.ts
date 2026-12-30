export type UsageBarTier = "full" | "compact" | "tight" | "wrap";
export type CacheHitTone = "good" | "mid" | "low" | "warmup";
export type CacheWarmupKind = "first_step" | "early_miss" | null;

/** Number of early steps during which a never-hit implicit cache is treated as warming up. */
export const CACHE_EARLY_WARMUP_STEPS = 3;

export interface CacheHitResolution {
  pct: number;
  scope: "step" | "turn" | "session";
}

export interface CacheHitUsageLike {
  used?: number | null;
  size?: number | null;
  input_tokens?: number | null;
  uncached_input_tokens?: number | null;
  output_tokens?: number | null;
  cum_input_tokens?: number | null;
  cum_uncached_input_tokens?: number | null;
  cum_output_tokens?: number | null;
  cum_total_tokens?: number | null;
  total_tokens?: number | null;
  cache_read_tokens?: number | null;
  cum_cache_read_tokens?: number | null;
  cached_tokens?: number | null;
  cache_write_tokens?: number | null;
  cum_cache_write_tokens?: number | null;
  cache_hit_pct?: number | null;
  last_turn_input_tokens?: number | null;
  last_turn_uncached_input_tokens?: number | null;
  last_turn_cache_read_tokens?: number | null;
  last_turn_cache_write_tokens?: number | null;
  last_turn_cache_hit_pct?: number | null;
  last_step_input_tokens?: number | null;
  last_step_uncached_input_tokens?: number | null;
  last_step_cache_read_tokens?: number | null;
  last_step_cache_write_tokens?: number | null;
  last_step_cache_hit_pct?: number | null;
  usage_step_count?: number | null;
  cache_low_streak?: number | null;
  thought_included_in_output?: boolean | null;
  last_turn_thought_included_in_output?: boolean | null;
}

export interface CacheBreakdown {
  pct: number;
  scope: CacheHitResolution["scope"];
  tone: CacheHitTone;
  isWarmup: boolean;
  warmupKind: CacheWarmupKind;
  /** Single best-effort step miss after prior hits (shown as amber, not a red alarm). */
  singleStepMiss: boolean;
  cacheRead: number | null;
  cacheWrite: number | null;
  freshInput: number | null;
  output: number | null;
  used: number | null;
  size: number | null;
  totalTokens: number | null;
  sessionPct: number | null;
  diagnostic: string;
}

export interface SubagentUsageRollup {
  subagentCount: number;
  runningCount: number;
  subWithCacheCount: number;
  subTotalTokens: number;
  subCacheRead: number;
  subCacheWrite: number;
  subFreshInput: number;
  subAvgCacheHitPct: number | null;
  combinedTotalTokens: number;
  combinedCacheHitPct: number | null;
}

/**
 * Resolves Prompt Cache hit percentage with the same 3-tier priority as the main bottom bar:
 * `last_step_cache_hit_pct` -> `last_turn_cache_hit_pct` -> `cache_hit_pct` -> raw token ratio fallback.
 */
export function resolveCacheHitPct(
  usage?: CacheHitUsageLike | null
): CacheHitResolution | null {
  if (!usage || typeof usage !== "object") return null;
  const clampPct = (v: number) => Math.min(100, Math.max(0, Math.round(v * 10) / 10));
  if (
    typeof usage.last_step_cache_hit_pct === "number" &&
    Number.isFinite(usage.last_step_cache_hit_pct)
  ) {
    return { pct: clampPct(usage.last_step_cache_hit_pct), scope: "step" };
  }
  if (
    typeof usage.last_turn_cache_hit_pct === "number" &&
    Number.isFinite(usage.last_turn_cache_hit_pct)
  ) {
    return { pct: clampPct(usage.last_turn_cache_hit_pct), scope: "turn" };
  }
  if (typeof usage.cache_hit_pct === "number" && Number.isFinite(usage.cache_hit_pct)) {
    return { pct: clampPct(usage.cache_hit_pct), scope: "session" };
  }
  const cacheRead =
    usage.cum_cache_read_tokens ?? usage.cache_read_tokens ?? usage.cached_tokens ?? null;
  const inputBase = usage.cum_input_tokens ?? usage.input_tokens ?? usage.used ?? null;
  if (
    typeof cacheRead === "number" &&
    typeof inputBase === "number" &&
    Number.isFinite(cacheRead) &&
    Number.isFinite(inputBase) &&
    inputBase > 0 &&
    cacheRead >= 0
  ) {
    const cacheWrite = usage.cum_cache_write_tokens ?? usage.cache_write_tokens ?? 0;
    const cw = typeof cacheWrite === "number" && cacheWrite > 0 ? cacheWrite : 0;
    const denom = cacheRead > inputBase ? inputBase + cacheRead + cw : inputBase;
    if (denom > 0) {
      return { pct: clampPct((cacheRead / denom) * 100), scope: "session" };
    }
  }
  return null;
}

export function cacheHitScopeLabel(scope: CacheHitResolution["scope"], isEn = false): string {
  if (scope === "step") return isEn ? "Last Step" : "最近一步";
  if (scope === "turn") return isEn ? "Last Turn" : "本轮";
  return isEn ? "Session" : "会话累计";
}

export function cacheHitToneHint(tone: CacheHitTone, isEn = false): string {
  if (tone === "warmup") {
    return isEn
      ? "First request seeded prefix cache — subsequent turns reuse it"
      : "首轮冷启动已建立前缀缓存基线，下轮起自动复用";
  }
  if (tone === "low") {
    return isEn
      ? "Low hit rate — watch for context drift or cache invalidation"
      : "命中率偏低，建议留意上下文变动或缓存失效";
  }
  if (tone === "mid") return isEn ? "Moderate hit rate" : "命中率一般";
  return isEn ? "Healthy cache hit rate" : "缓存命中良好";
}

/**
 * Classifies whether a 0% cache readout is a normal warmup state rather than an invalidation:
 * - `"first_step"`: first request seeding the prefix cache (or explicit cache write in progress)
 * - `"early_miss"`: session has never hit cache yet and is still within the first
 *   `CACHE_EARLY_WARMUP_STEPS` steps. Implicit prefix caches (Gemini / OpenAI / DeepSeek) are
 *   best-effort: a freshly written prefix often only becomes readable 1-2 requests later,
 *   independent of prompt size (verified live on agy-acp: hits at 21.8K, misses at 35.5K).
 * - `null`: real miss (prior hits existed, or a never-hit session past the warmup window).
 */
export function resolveCacheWarmupKind(usage?: CacheHitUsageLike | null): CacheWarmupKind {
  if (!usage || typeof usage !== "object") return null;
  const cumRead =
    finiteNonNeg(usage.cum_cache_read_tokens) ??
    finiteNonNeg(usage.cache_read_tokens) ??
    finiteNonNeg(usage.cached_tokens) ??
    finiteNonNeg(usage.last_step_cache_read_tokens);
  if (cumRead !== null && cumRead > 0) return null;

  const cacheWrite =
    finiteNonNeg(usage.last_step_cache_write_tokens) ??
    finiteNonNeg(usage.cum_cache_write_tokens) ??
    finiteNonNeg(usage.cache_write_tokens) ??
    0;
  if (cacheWrite > 0) return "first_step";

  const stepCount = finiteNonNeg(usage.usage_step_count);
  if (stepCount !== null) {
    if (stepCount <= 1) return "first_step";
    if (stepCount <= CACHE_EARLY_WARMUP_STEPS) return "early_miss";
    return null;
  }

  // Legacy fallback for rows recorded before `usage_step_count` existed:
  // a single-request session has cumulative input == last-step input (and == last-turn input).
  const sessionIn =
    finiteNonNeg(usage.cum_input_tokens) ?? finiteNonNeg(usage.input_tokens);
  const stepIn =
    finiteNonNeg(usage.last_step_input_tokens) ?? finiteNonNeg(usage.last_turn_input_tokens);
  if (sessionIn !== null && sessionIn > 0 && stepIn !== null && stepIn > 0) {
    return sessionIn === stepIn ? "first_step" : null;
  }
  return null;
}

/**
 * Returns true when a 0% cache readout reflects cold-start / early best-effort warmup
 * rather than a mid-session invalidation.
 */
export function isColdStartWarmup(usage?: CacheHitUsageLike | null): boolean {
  return resolveCacheWarmupKind(usage) !== null;
}

/**
 * Usage-aware tone: a low hit rate only escalates to red `"low"` after >= 2 consecutive
 * low-hit steps (`cache_low_streak`). A single best-effort miss is shown as amber `"mid"`.
 * Legacy rows without `cache_low_streak` keep the plain percentage classification.
 */
export function classifyCacheHitToneForUsage(
  pct: number,
  usage?: CacheHitUsageLike | null
): CacheHitTone {
  const base = classifyCacheHitTone(pct);
  if (base !== "low") return base;
  const streak = finiteNonNeg(usage?.cache_low_streak);
  if (streak !== null && streak < 2) return "mid";
  return "low";
}

function finiteNonNeg(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function deriveFreshInput(
  explicitFresh: number | null,
  inputBase: number | null,
  cacheRead: number | null,
  cacheWrite: number | null
): number | null {
  if (explicitFresh !== null) return explicitFresh;
  if (inputBase === null || cacheRead === null) return null;
  const cw = cacheWrite !== null && cacheWrite > 0 ? cacheWrite : 0;
  return cacheRead > inputBase ? inputBase : Math.max(0, inputBase - cacheRead - cw);
}

function extractTotalTokens(usage?: CacheHitUsageLike | null): number {
  if (!usage || typeof usage !== "object") return 0;
  const direct =
    finiteNonNeg(usage.cum_total_tokens) ??
    finiteNonNeg(usage.total_tokens);
  if (direct !== null && direct > 0) return direct;
  const ci = finiteNonNeg(usage.cum_input_tokens);
  const co = finiteNonNeg(usage.cum_output_tokens);
  if (ci !== null || co !== null) return (ci ?? 0) + (co ?? 0);
  const i = finiteNonNeg(usage.input_tokens);
  const o = finiteNonNeg(usage.output_tokens);
  if (i !== null || o !== null) return (i ?? 0) + (o ?? 0);
  return finiteNonNeg(usage.used) ?? 0;
}

/**
 * Extracts full 4-bucket Prompt Cache telemetry (`cacheRead`, `cacheWrite`, `freshInput`, `output`)
 * aligned with the winning scope (`step` -> `turn` -> `session`), plus a concise diagnostic line.
 */
export function extractCacheBreakdown(
  usage?: CacheHitUsageLike | null
): CacheBreakdown | null {
  const res = resolveCacheHitPct(usage);
  if (!res || !usage) return null;
  const warmupKind = res.pct === 0 ? resolveCacheWarmupKind(usage) : null;
  const isWarmup = warmupKind !== null;
  const tone: CacheHitTone = isWarmup ? "warmup" : classifyCacheHitToneForUsage(res.pct, usage);
  const singleStepMiss = !isWarmup && tone === "mid" && res.pct < 40;

  const sessionRead =
    finiteNonNeg(usage.cum_cache_read_tokens) ??
    finiteNonNeg(usage.cache_read_tokens) ??
    finiteNonNeg(usage.cached_tokens);
  const sessionWrite =
    finiteNonNeg(usage.cum_cache_write_tokens) ??
    finiteNonNeg(usage.cache_write_tokens);
  const sessionInput =
    finiteNonNeg(usage.cum_input_tokens) ??
    finiteNonNeg(usage.input_tokens) ??
    finiteNonNeg(usage.used);
  const sessionFresh = deriveFreshInput(
    finiteNonNeg(usage.cum_uncached_input_tokens) ??
      finiteNonNeg(usage.uncached_input_tokens),
    sessionInput,
    sessionRead,
    sessionWrite
  );

  let cacheRead = sessionRead;
  let cacheWrite = sessionWrite;
  let freshInput = sessionFresh;

  if (res.scope === "step") {
    const sr = finiteNonNeg(usage.last_step_cache_read_tokens);
    const sw = finiteNonNeg(usage.last_step_cache_write_tokens);
    const sf = deriveFreshInput(
      finiteNonNeg(usage.last_step_uncached_input_tokens),
      finiteNonNeg(usage.last_step_input_tokens),
      sr,
      sw
    );
    cacheRead = sr ?? sessionRead;
    cacheWrite = sw ?? sessionWrite;
    freshInput = sf ?? sessionFresh;
  } else if (res.scope === "turn") {
    const tr = finiteNonNeg(usage.last_turn_cache_read_tokens);
    const tw = finiteNonNeg(usage.last_turn_cache_write_tokens);
    const tf = deriveFreshInput(
      finiteNonNeg(usage.last_turn_uncached_input_tokens),
      finiteNonNeg(usage.last_turn_input_tokens),
      tr,
      tw
    );
    cacheRead = tr ?? sessionRead;
    cacheWrite = tw ?? sessionWrite;
    freshInput = tf ?? sessionFresh;
  }

  const output =
    finiteNonNeg(usage.cum_output_tokens) ?? finiteNonNeg(usage.output_tokens);
  const used = finiteNonNeg(usage.used);
  const size = finiteNonNeg(usage.size);
  const totalTok = extractTotalTokens(usage);

  const sessionPct = (() => {
    const direct = finiteNonNeg(usage.cache_hit_pct);
    if (direct !== null) return Math.min(100, Math.round(direct * 10) / 10);
    if (sessionRead !== null && sessionInput !== null && sessionInput > 0) {
      const cw = sessionWrite ?? 0;
      const denom = sessionRead > sessionInput ? sessionInput + sessionRead + cw : sessionInput;
      if (denom > 0) return Math.min(100, Math.round((sessionRead / denom) * 1000) / 10);
    }
    return null;
  })();

  let diagnostic = "前缀缓存复用稳定，成本与首字延迟已处于健康区间。";
  if (warmupKind === "early_miss") {
    diagnostic =
      "隐式前缀缓存为尽力而为：新写入的前缀通常需 1–2 轮后才会被命中，会话前几步暂未命中属正常现象。";
  } else if (isWarmup) {
    diagnostic = "首轮冷启动已建立前缀缓存基线，后续轮次与工具调用将自动命中复用。";
  } else if (singleStepMiss) {
    diagnostic =
      "本步未命中：隐式缓存为尽力而为，偶发单步未命中属正常；连续多步偏低才需关注。";
  } else if (tone === "low") {
    if (cacheWrite !== null && cacheWrite > 0 && (cacheRead === null || cacheRead === 0)) {
      diagnostic = "首轮冷启动正在写入前缀缓存，后续多轮工具调用命中率将显著回升。";
    } else {
      diagnostic = "缓存命中偏低：可能发生了系统前缀变化、工具集变更或空闲超过缓存 TTL。";
    }
  } else if (tone === "mid") {
    diagnostic = "缓存命中率一般，建议减少中途切换模型/工具集以维持连续前缀复用。";
  }

  return {
    pct: res.pct,
    scope: res.scope,
    tone,
    isWarmup,
    warmupKind,
    singleStepMiss,
    cacheRead,
    cacheWrite,
    freshInput,
    output,
    used,
    size,
    totalTokens: totalTok > 0 ? totalTok : null,
    sessionPct,
    diagnostic,
  };
}

/**
 * Aggregates token & Prompt Cache telemetry across the parent session and its child delegations
 * (inspired by OpenCode / Cline sub-agent rollups).
 */
export function computeSubagentUsageRollup(
  parentUsage: CacheHitUsageLike | null | undefined,
  delegations: Array<{ usage?: CacheHitUsageLike | null; status?: string }>
): SubagentUsageRollup | null {
  if (!Array.isArray(delegations) || delegations.length === 0) return null;

  let runningCount = 0;
  let subWithCacheCount = 0;
  let subTotalTokens = 0;
  let subCacheRead = 0;
  let subCacheWrite = 0;
  let subFreshInput = 0;
  let subWeightedRead = 0;
  let subWeightedDenom = 0;
  const subFallbackPcts: number[] = [];

  for (const d of delegations) {
    if (d.status === "running") runningCount += 1;
    const u = d.usage;
    if (!u || typeof u !== "object") continue;
    subTotalTokens += extractTotalTokens(u);
    const bd = extractCacheBreakdown(u);
    if (!bd) continue;
    subWithCacheCount += 1;
    const cr = bd.cacheRead ?? 0;
    const cw = bd.cacheWrite ?? 0;
    const fr = bd.freshInput ?? 0;
    subCacheRead += cr;
    subCacheWrite += cw;
    subFreshInput += fr;
    const denom = cr + cw + fr;
    if (denom > 0) {
      subWeightedRead += cr;
      subWeightedDenom += denom;
    } else {
      subFallbackPcts.push(bd.pct);
    }
  }

  const subAvgCacheHitPct =
    subWeightedDenom > 0
      ? Math.min(100, Math.round((subWeightedRead / subWeightedDenom) * 1000) / 10)
      : subFallbackPcts.length > 0
        ? Math.round(
            (subFallbackPcts.reduce((a, b) => a + b, 0) / subFallbackPcts.length) * 10
          ) / 10
        : null;

  const parentTotal = extractTotalTokens(parentUsage);
  const parentBd = extractCacheBreakdown(parentUsage);
  let combRead = subWeightedRead;
  let combDenom = subWeightedDenom;
  const combPcts = [...subFallbackPcts];
  if (parentBd) {
    const pr = parentBd.cacheRead ?? 0;
    const pw = parentBd.cacheWrite ?? 0;
    const pf = parentBd.freshInput ?? 0;
    const pDenom = pr + pw + pf;
    if (pDenom > 0) {
      combRead += pr;
      combDenom += pDenom;
    } else {
      combPcts.push(parentBd.pct);
    }
  }

  const combinedCacheHitPct =
    combDenom > 0
      ? Math.min(100, Math.round((combRead / combDenom) * 1000) / 10)
      : combPcts.length > 0
        ? Math.round((combPcts.reduce((a, b) => a + b, 0) / combPcts.length) * 10) / 10
        : null;

  return {
    subagentCount: delegations.length,
    runningCount,
    subWithCacheCount,
    subTotalTokens,
    subCacheRead,
    subCacheWrite,
    subFreshInput,
    subAvgCacheHitPct,
    combinedTotalTokens: parentTotal + subTotalTokens,
    combinedCacheHitPct,
  };
}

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
    if (dt >= 0 && dt < 15) {
      // Same network packet / burst-flushed chunk: contributes no observable timing.
      return;
    }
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
  return cjk * 0.78 + other / 4;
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

export type QuotaOrbTone = "good" | "default" | "warn" | "danger" | "idle";

export interface QuotaBucketLike {
  id: string;
  label: string;
  left_percent?: number | null;
  used?: number | null;
  limit?: number | null;
  unit?: string;
  value_text?: string;
  sub_text?: string;
  reset_in?: string;
  reset_at?: string;
}

export interface QuotaGroupLike {
  provider_id: string;
  group_id: string;
  label: string;
  error?: string | null;
  buckets?: QuotaBucketLike[];
}

export interface ResolvedQuotaDisplay {
  group: QuotaGroupLike;
  bucket: QuotaBucketLike;
  key: string;
  isPinned: boolean;
  kind: "percent" | "balance";
  percent: number;
  tone: Exclude<QuotaOrbTone, "idle">;
  valueText: string;
}

/**
 * Single source of truth for quota liquid-orb & readout color across BOTH the bottom bar
 * and the expanded Usage Quotas popover (eliminates footer-vs-popover color drift).
 */
export function classifyQuotaTone(left?: number | null): Exclude<QuotaOrbTone, "idle"> {
  if (left === null || left === undefined || !Number.isFinite(left)) return "default";
  if (left <= 5) return "danger";
  if (left <= 15) return "warn";
  if (left >= 60) return "good";
  return "default";
}

/**
 * Single source of truth for monetary/balance quota buckets (e.g. DeepSeek API balance).
 */
export function classifyBalanceTone(used?: number | null): Exclude<QuotaOrbTone, "idle"> {
  if (typeof used !== "number" || !Number.isFinite(used)) return "default";
  if (used <= 0) return "danger";
  if (used <= 1.0) return "warn";
  return "good";
}

export function makeQuotaBucketKey(
  group: Pick<QuotaGroupLike, "provider_id" | "group_id">,
  bucket: Pick<QuotaBucketLike, "id">
): string {
  return `${group.provider_id}::${group.group_id}::${bucket.id}`;
}

function buildResolvedQuota(
  group: QuotaGroupLike,
  bucket: QuotaBucketLike,
  isPinned: boolean
): ResolvedQuotaDisplay | null {
  if (typeof bucket.left_percent === "number" && Number.isFinite(bucket.left_percent)) {
    const pct = Math.max(0, Math.min(100, Math.round(bucket.left_percent)));
    return {
      group,
      bucket,
      key: makeQuotaBucketKey(group, bucket),
      isPinned,
      kind: "percent",
      percent: pct,
      tone: classifyQuotaTone(pct),
      valueText: `${pct}%`,
    };
  }
  if (bucket.value_text) {
    const tone = classifyBalanceTone(bucket.used);
    return {
      group,
      bucket,
      key: makeQuotaBucketKey(group, bucket),
      isPinned,
      kind: "balance",
      percent: tone === "danger" ? 6 : tone === "warn" ? 18 : 76,
      tone,
      valueText: bucket.value_text,
    };
  }
  return null;
}

/**
 * Resolves which quota/balance bucket should be displayed in the compact bottom bar:
 * 1. If the user explicitly pinned a bucket (`pinnedQuotaKey`) and it exists, display it.
 * 2. Otherwise auto-match the active provider/model (DeepSeek -> balance, Claude/GPT -> lowest
 *    Claude/GPT pct, Gemini/AGY -> lowest Gemini pct), falling back to the lowest pct or first balance.
 */
export function resolveDisplayedQuotaBucket(
  groups: QuotaGroupLike[],
  providerId?: string | null,
  modelName?: string | null,
  pinnedQuotaKey?: string | null
): ResolvedQuotaDisplay | null {
  const validGroups = (groups || []).filter((g) => !g.error && (g.buckets || []).length > 0);
  if (validGroups.length === 0) return null;

  const entries: Array<{ group: QuotaGroupLike; bucket: QuotaBucketLike; key: string }> = [];
  for (const group of validGroups) {
    for (const bucket of group.buckets || []) {
      if (typeof bucket.left_percent === "number" || Boolean(bucket.value_text)) {
        entries.push({ group, bucket, key: makeQuotaBucketKey(group, bucket) });
      }
    }
  }
  if (entries.length === 0) return null;

  const cleanPin = (pinnedQuotaKey || "").trim();
  if (cleanPin) {
    const pinned = entries.find((e) => e.key === cleanPin);
    if (pinned) {
      return buildResolvedQuota(pinned.group, pinned.bucket, true);
    }
  }

  const pickLowestPct = (list: typeof entries) => {
    let best: (typeof entries)[number] | null = null;
    let bestPct = Infinity;
    for (const item of list) {
      if (typeof item.bucket.left_percent === "number" && Number.isFinite(item.bucket.left_percent)) {
        const pct = Math.round(item.bucket.left_percent);
        if (pct < bestPct) {
          bestPct = pct;
          best = item;
        }
      }
    }
    return best;
  };

  const activeKey = `${providerId || ""} ${modelName || ""}`.toLowerCase();
  const isDeepSeek = activeKey.includes("dsh") || activeKey.includes("deepseek");
  const isClaudeOrGpt =
    activeKey.includes("claude") ||
    activeKey.includes("opus") ||
    activeKey.includes("sonnet") ||
    activeKey.includes("gpt");
  const isGeminiOrAgy =
    activeKey.includes("agy") ||
    activeKey.includes("gemini") ||
    activeKey.includes("neon") ||
    activeKey.includes("carbon") ||
    activeKey.includes("hydrogen");

  if (isDeepSeek) {
    const ds = entries.find(
      (e) =>
        Boolean(e.bucket.value_text) &&
        (e.group.provider_id.toLowerCase().includes("deepseek") ||
          e.group.label.toLowerCase().includes("deepseek"))
    );
    if (ds) return buildResolvedQuota(ds.group, ds.bucket, false);
  }

  if (isClaudeOrGpt) {
    const cg = pickLowestPct(
      entries.filter(
        (e) =>
          e.group.label.toLowerCase().includes("claude") ||
          e.group.label.toLowerCase().includes("gpt")
      )
    );
    if (cg) return buildResolvedQuota(cg.group, cg.bucket, false);
  }

  if (isGeminiOrAgy) {
    const gm = pickLowestPct(
      entries.filter((e) => e.group.label.toLowerCase().includes("gemini"))
    );
    if (gm) return buildResolvedQuota(gm.group, gm.bucket, false);
  }

  const lowestAny = pickLowestPct(entries);
  if (lowestAny) return buildResolvedQuota(lowestAny.group, lowestAny.bucket, false);

  const firstBal = entries.find((e) => Boolean(e.bucket.value_text));
  if (firstBal) return buildResolvedQuota(firstBal.group, firstBal.bucket, false);

  return null;
}

/**
 * Formats a concise quota label for compact surfaces (such as the blank Home telemetry strip),
 * removing redundant provider prefixes and trailing generic "模型 / Model(s)" suffixes.
 */
export function formatCompactQuotaLabel(groupLabel: string, bucketLabel: string): string {
  const rawGroup = (groupLabel || "").trim();
  const rawBucket = (bucketLabel || "").trim();
  const parts = rawGroup
    .split(/\s*[·•]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tailGroup = (parts.length > 0 ? parts[parts.length - 1] : rawGroup)
    .replace(/\s*(?:模型|Models?)\s*$/i, "")
    .trim();
  const cleanBucket = rawBucket
    .replace(/^5\s*小时额度$/i, "5h 额度")
    .replace(/^5[- ]hour\s+quota$/i, "5h Quota")
    .trim();
  if (!tailGroup) return cleanBucket;
  if (!cleanBucket) return tailGroup;
  const gLow = tailGroup.toLowerCase();
  const bLow = cleanBucket.toLowerCase();
  if (gLow === bLow || gLow.includes(bLow)) return tailGroup;
  if (bLow.includes(gLow)) return cleanBucket;
  const strippedGroup = tailGroup.replace(/\s*API\s*余额\s*$/i, "").trim();
  if (strippedGroup && strippedGroup !== tailGroup && /API\s*余额/i.test(cleanBucket)) {
    return `${strippedGroup} · ${cleanBucket.replace(/\s*\([^)]*\)\s*$/, "").trim()}`;
  }
  return `${tailGroup} · ${cleanBucket}`;
}

export type QuotaPaceTrend = "fast" | "on_track" | "slow";

export interface QuotaPaceInfo {
  /** Expected remaining percent if quota were consumed linearly over the window (0..100). */
  expectedPct: number;
  /** Actual reported remaining percent (0..100). */
  actualPct: number;
  /** Signed difference `actualPct - expectedPct` (negative = faster than linear pace). */
  deltaPct: number;
  trend: QuotaPaceTrend;
  spanMs: number;
  remainingMs: number;
}

function inferQuotaWindowSpanMs(id: string, label: string): number | null {
  const hay = `${id || ""} ${label || ""}`.toLowerCase();
  if (/weekly|week|7d|周额度|周/.test(hay)) return 7 * 86_400_000;
  if (/5h|five|5\s*小时|5-hour|5\s*hour/.test(hay)) return 5 * 3_600_000;
  if (/daily|24h|日额度|每日/.test(hay)) return 86_400_000;
  return null;
}

function parseHumanResetDurationMs(text?: string | null): number | null {
  const raw = (text || "").trim();
  if (!raw) return null;
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(天|日|d\b|days?|小时|时|h\b|hrs?|hours?|分钟|分|m\b|mins?|minutes?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    const unit = m[2].toLowerCase();
    if (unit === "天" || unit === "日" || unit.startsWith("d")) {
      totalMs += val * 86_400_000;
    } else if (unit === "小时" || unit === "时" || unit.startsWith("h")) {
      totalMs += val * 3_600_000;
    } else {
      totalMs += val * 60_000;
    }
    matched = true;
  }
  return matched && totalMs > 0 ? Math.round(totalMs) : null;
}

/**
 * Computes linear time-based pace expectations for periodic subscription quota buckets
 * (5h, daily, weekly) so progress bars can render an expected-remaining marker tick.
 */
export function computeQuotaPaceInfo(
  bucket: QuotaBucketLike,
  nowMs: number = Date.now()
): QuotaPaceInfo | null {
  if (!bucket || typeof bucket.left_percent !== "number" || !Number.isFinite(bucket.left_percent)) {
    return null;
  }
  const spanMs = inferQuotaWindowSpanMs(bucket.id, bucket.label);
  if (!spanMs) return null;

  let remainingMs: number | null = null;
  if (bucket.reset_at) {
    const parsed = Date.parse(bucket.reset_at);
    if (Number.isFinite(parsed)) {
      remainingMs = parsed - nowMs;
    }
  }
  if (remainingMs === null || remainingMs <= 0) {
    remainingMs = parseHumanResetDurationMs(bucket.reset_in);
  }
  if (remainingMs === null || remainingMs <= 0 || remainingMs >= spanMs) {
    return null;
  }

  const actualPct = Math.max(0, Math.min(100, Math.round(bucket.left_percent)));
  const expectedPct = Math.max(0, Math.min(100, Math.round((remainingMs / spanMs) * 100)));
  if (actualPct >= 99 && expectedPct >= 97) {
    return null;
  }
  const deltaPct = actualPct - expectedPct;
  const tol = spanMs >= 3 * 86_400_000 ? 10 : 6;
  const trend: QuotaPaceTrend =
    (actualPct <= 1 && expectedPct >= 3) || deltaPct <= -tol || (actualPct <= 15 && deltaPct < -3)
      ? "fast"
      : deltaPct >= tol
        ? "slow"
        : "on_track";

  return { expectedPct, actualPct, deltaPct, trend, spanMs, remainingMs };
}

const BOOK_SCALE_REFS: ReadonlyArray<{ tokens: number; zh: string; en: string }> = [
  { tokens: 7_600, zh: "《道德经》", en: "Tao Te Ching" },
  { tokens: 24_000, zh: "《小王子》", en: "The Little Prince" },
  { tokens: 39_000, zh: "《动物农场》", en: "Animal Farm" },
  { tokens: 153_000, zh: "《瓦尔登湖》", en: "Walden" },
  { tokens: 202_000, zh: "《三体》", en: "The Three-Body Problem" },
  { tokens: 904_000, zh: "《红楼梦》", en: "Dream of the Red Chamber" },
  { tokens: 1_650_000, zh: "《追忆似水年华》", en: "In Search of Lost Time" },
];

/**
 * Formats a concise human-relatable book-length equivalent for cumulative token totals.
 */
export function formatBookEquivalent(
  tokens: number,
  isEn = false,
  isBillable = false
): string {
  const n = Number(tokens) || 0;
  if (n < 3_000) return "";
  let chosen = BOOK_SCALE_REFS[0];
  for (const ref of BOOK_SCALE_REFS) {
    if (n >= ref.tokens) chosen = ref;
  }
  // Keep readable multipliers for large totals (prefer Three-Body up to ~15M, then Dream / Lost Time)
  if (n >= 202_000 && n < 15_000_000) {
    chosen = BOOK_SCALE_REFS[4];
  } else if (n >= 15_000_000 && n < 60_000_000) {
    chosen = BOOK_SCALE_REFS[5];
  }
  const ratio = n / chosen.tokens;
  const mult = ratio >= 10 ? String(Math.round(ratio)) : ratio.toFixed(1).replace(/\.0$/, "");
  if (isEn) {
    return `≈ ${mult}× ${chosen.en}${isBillable ? " (billable)" : ""}`;
  }
  return `≈ ${mult} 本${chosen.zh}`;
}

/**
 * Formats raw machine model IDs (e.g. "gemini-4-neon", "claude-sonnet-5-5",
 * "gemini-pro-orchestrator") into crisp human-readable display names for UI cards.
 */
export function prettifyModelDisplayName(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "—";
  if (/[A-Z]/.test(s) && s.includes(" ")) return s;
  const low = s.toLowerCase();
  if (/^(?:gemini-pro-)?orchestrator(?:-([a-z0-9]+))?$/.test(low)) {
    const m = low.match(/orchestrator(?:-([a-z0-9]+))?$/);
    const sub = m?.[1] ? m[1][0].toUpperCase() + m[1].slice(1) : "";
    return sub ? `Orchestrator (${sub})` : "Orchestrator";
  }
  const gem4 = low.match(/^gemini-(?:4(?:\.\d+)?-)?(neon|carbon|helium|hydrogen|flash|pro)(?:-(.+))?$/);
  if (gem4) {
    const tier = gem4[1][0].toUpperCase() + gem4[1].slice(1);
    const extra = gem4[2]
      ? gem4[2]
          .split(/[-_]+/)
          .filter((p) => p && !/^\d{3,}$/.test(p))
          .map((p) => p[0].toUpperCase() + p.slice(1))
          .join(" ")
      : "";
    return extra ? `Gemini ${tier} ${extra}` : `Gemini ${tier}`;
  }
  const claude = low.match(/^claude-(sonnet|opus|haiku)-(\d+)[.-](\d+)(?:-(.+))?$/);
  if (claude) {
    const fam = claude[1][0].toUpperCase() + claude[1].slice(1);
    return `Claude ${fam} ${claude[2]}.${claude[3]}`;
  }
  if (low === "deepseek-chat") return "DeepSeek Chat";
  if (low === "deepseek-reasoner") return "DeepSeek R1";
  const ds = low.match(/^deepseek-([a-z0-9.]+)$/);
  if (ds) return `DeepSeek ${ds[1].toUpperCase()}`;
  return s;
}
