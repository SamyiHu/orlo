import assert from "node:assert/strict";
import {
  ActiveStreamSpeedMeter,
  classifyBalanceTone,
  classifyCacheHitTone,
  classifyQuotaTone,
  computeQuotaPaceInfo,
  computeSubagentUsageRollup,
  estimateStreamTokens,
  extractCacheBreakdown,
  formatBookEquivalent,
  formatCompactQuotaLabel,
  formatTokPerSec,
  isColdStartWarmup,
  makeQuotaBucketKey,
  pickUsageBarTier,
  prettifyModelDisplayName,
  resolveCacheHitPct,
  resolveCacheWarmupKind,
  resolveDisplayedQuotaBucket,
} from "../src/utils/usageBarLayout.ts";

// 1. Cache hit tone classification (healthy calm vs amber caution vs red low alert)
assert.equal(classifyCacheHitTone(83), "good");
assert.equal(classifyCacheHitTone(70), "good");
assert.equal(classifyCacheHitTone(69.9), "mid");
assert.equal(classifyCacheHitTone(40), "mid");
assert.equal(classifyCacheHitTone(39.9), "low");
assert.equal(classifyCacheHitTone(12), "low");
assert.equal(classifyCacheHitTone(0), "low");

// 2. Output speed formatting
assert.equal(formatTokPerSec(null), "-- t/s");
assert.equal(formatTokPerSec(0), "-- t/s");
assert.equal(formatTokPerSec(58.24), "58.2 t/s");
assert.equal(formatTokPerSec(124.7), "125 t/s");

// 3. Stream token estimator sanity (calibrated ~0.78 tok/CJK char, ~0.25 tok/ASCII char)
const cjkEst = estimateStreamTokens("你好世界");
assert.ok(cjkEst >= 2.8 && cjkEst <= 3.6, `expected calibrated CJK estimate ~3.12, got ${cjkEst}`);
assert.ok(estimateStreamTokens("hello world!") >= 3);
assert.equal(estimateStreamTokens(""), 0);

// 4. Progressive single-row layout tiers & hysteresis
const metrics = { fullWidth: 410, compactWidth: 330, tightWidth: 255 };
assert.equal(pickUsageBarTier(520, metrics, "full"), "full");
assert.equal(pickUsageBarTier(410, metrics, "full"), "full");
assert.equal(pickUsageBarTier(405, metrics, "full"), "compact");
assert.equal(pickUsageBarTier(335, metrics, "compact"), "compact");
assert.equal(pickUsageBarTier(325, metrics, "compact"), "tight");
assert.equal(pickUsageBarTier(260, metrics, "tight"), "tight");
assert.equal(pickUsageBarTier(250, metrics, "tight"), "wrap");

// Hysteresis prevents bouncing on expansion right around boundaries
assert.equal(pickUsageBarTier(413, metrics, "compact", 6), "compact");
assert.equal(pickUsageBarTier(416, metrics, "compact", 6), "full");
assert.equal(pickUsageBarTier(333, metrics, "tight", 6), "tight");
assert.equal(pickUsageBarTier(336, metrics, "tight", 6), "compact");
assert.equal(pickUsageBarTier(258, metrics, "wrap", 6), "wrap");
assert.equal(pickUsageBarTier(261, metrics, "wrap", 6), "tight");

// 5. ActiveStreamSpeedMeter: fencepost-safe interval math (Chunk 1 never inflates numerator)
const meter = new ActiveStreamSpeedMeter();
const chunk40 = "a".repeat(160); // 40 tokens (Chunk 1 MUST anchor only, not count)
const chunk10 = "a".repeat(40); // 10 tokens each
meter.onChunk(chunk40, 1000);
assert.equal(meter.getTps(), null);
for (let i = 1; i <= 6; i++) {
  meter.onChunk(chunk10, 1000 + i * 100); // +100ms, +10 tok each
}
// 60 interval tokens over 600ms = 100 t/s (NOT 166.7 t/s)
assert.equal(meter.getTps(), 100);
// >2500ms network stall resets anchor cleanly without adding stall time or burst tokens
meter.onChunk(chunk40, 9000);
assert.equal(meter.getTps(), 100);
// Explicit tool pause excludes wait cleanly
meter.pauseBurst();
meter.onChunk(chunk40, 9500);
assert.equal(meter.getTps(), 100);
meter.reset();
assert.equal(meter.getTps(), null);

// Burst-flushed chunks (<15ms apart) add no fake throughput
const burstMeter = new ActiveStreamSpeedMeter();
burstMeter.onChunk(chunk10, 1000);
for (let i = 1; i <= 6; i++) burstMeter.onChunk(chunk10, 1000 + i * 100);
const steadyTps = burstMeter.getTps();
for (let i = 0; i < 8; i++) burstMeter.onChunk(chunk40, 1601 + i * 0.01);
assert.equal(burstMeter.getTps(), steadyTps);

// 6. Shared cache hit resolution (step -> turn -> session -> raw token ratio)
assert.equal(resolveCacheHitPct(null), null);
assert.equal(resolveCacheHitPct({}), null);
assert.deepEqual(
  resolveCacheHitPct({
    last_step_cache_hit_pct: 84.36,
    last_turn_cache_hit_pct: 61.2,
    cache_hit_pct: 50,
  }),
  { pct: 84.4, scope: "step" }
);
assert.deepEqual(
  resolveCacheHitPct({
    last_turn_cache_hit_pct: 55.5,
    cache_hit_pct: 40,
  }),
  { pct: 55.5, scope: "turn" }
);
assert.deepEqual(resolveCacheHitPct({ cache_hit_pct: 120 }), { pct: 100, scope: "session" });
assert.deepEqual(
  resolveCacheHitPct({ cum_input_tokens: 10000, cum_cache_read_tokens: 7500 }),
  { pct: 75, scope: "session" }
);
assert.deepEqual(
  resolveCacheHitPct({ input_tokens: 2000, cache_read_tokens: 8000, cache_write_tokens: 0 }),
  { pct: 80, scope: "session" }
);

// 7. 4-bucket cache breakdown & cold-start warmup vs real invalidation classification
const bdColdAnthropic = extractCacheBreakdown({
  last_step_cache_hit_pct: 0,
  last_step_cache_read_tokens: 0,
  last_step_cache_write_tokens: 12000,
  last_step_uncached_input_tokens: 500,
  cum_output_tokens: 800,
});
assert.ok(bdColdAnthropic);
assert.equal(bdColdAnthropic.tone, "warmup");
assert.equal(bdColdAnthropic.isWarmup, true);
assert.equal(bdColdAnthropic.cacheWrite, 12000);
assert.equal(bdColdAnthropic.output, 800);
assert.ok(bdColdAnthropic.diagnostic.includes("首轮冷启动"));

// Implicit-cache provider (Gemini / agy-acp) Turn 1 Step 1 (cache_write=0, cache_read=0) -> warmup (not red alarm)
const bdColdAgy = extractCacheBreakdown({
  cum_input_tokens: 23339,
  last_turn_input_tokens: 23339,
  last_step_input_tokens: 23339,
  cum_cache_read_tokens: 0,
  last_step_cache_read_tokens: 0,
  cache_write_tokens: 0,
  last_step_cache_hit_pct: 0,
  usage_step_count: 1,
});
assert.ok(bdColdAgy);
assert.equal(bdColdAgy.tone, "warmup");
assert.equal(bdColdAgy.isWarmup, true);
assert.equal(isColdStartWarmup({ cum_input_tokens: 23339, last_step_input_tokens: 23339, cum_cache_read_tokens: 0 }), true);

// Live agy-acp: Turn 2 at 22.6K missed (best-effort cache not yet readable) -> early warmup, NOT red
const bdAgyTurn2EarlyMiss = extractCacheBreakdown({
  used: 26073,
  cum_input_tokens: 44059,
  last_turn_input_tokens: 22619,
  last_step_input_tokens: 22619,
  cum_cache_read_tokens: 0,
  last_step_cache_read_tokens: 0,
  cache_write_tokens: 0,
  last_step_cache_hit_pct: 0,
  usage_step_count: 2,
  cache_low_streak: 2,
});
assert.ok(bdAgyTurn2EarlyMiss);
assert.equal(bdAgyTurn2EarlyMiss.tone, "warmup");
assert.equal(bdAgyTurn2EarlyMiss.warmupKind, "early_miss");
assert.ok(!bdAgyTurn2EarlyMiss.diagnostic.includes("32.8K"));

// Same early miss at 35.5K (above the disproven 32K "threshold") is still just warmup
assert.equal(
  resolveCacheWarmupKind({
    cum_input_tokens: 70000,
    last_step_input_tokens: 35473,
    cum_cache_read_tokens: 0,
    last_step_cache_hit_pct: 0,
    usage_step_count: 3,
  }),
  "early_miss"
);

// Never-hit session past the early warmup window -> real "low" red alert
const bdNeverHitLate = extractCacheBreakdown({
  cum_input_tokens: 120000,
  last_step_input_tokens: 39178,
  cum_cache_read_tokens: 0,
  last_step_cache_read_tokens: 0,
  cache_write_tokens: 0,
  last_step_cache_hit_pct: 0,
  usage_step_count: 4,
  cache_low_streak: 4,
});
assert.ok(bdNeverHitLate);
assert.equal(bdNeverHitLate.tone, "low");
assert.equal(bdNeverHitLate.warmupKind, null);

// Prior hits then a single best-effort 0% step (live thr590 T2) -> amber "mid", not red
const bdSingleMiss = extractCacheBreakdown({
  cum_input_tokens: 70000,
  last_step_input_tokens: 35473,
  cum_cache_read_tokens: 19255,
  last_step_cache_read_tokens: 0,
  last_step_cache_hit_pct: 0,
  usage_step_count: 2,
  cache_low_streak: 1,
});
assert.ok(bdSingleMiss);
assert.equal(bdSingleMiss.warmupKind, null);
assert.equal(bdSingleMiss.tone, "mid");
assert.equal(bdSingleMiss.singleStepMiss, true);

// Prior hits then sustained low streak (>= 2 steps) -> real red invalidation
const bdSustainedMiss = extractCacheBreakdown({
  cum_input_tokens: 140000,
  last_step_input_tokens: 36000,
  cum_cache_read_tokens: 19255,
  last_step_cache_read_tokens: 0,
  last_step_cache_hit_pct: 0,
  usage_step_count: 4,
  cache_low_streak: 2,
});
assert.ok(bdSustainedMiss);
assert.equal(bdSustainedMiss.tone, "low");
assert.equal(bdSustainedMiss.singleStepMiss, false);

// Legacy rows without cache_low_streak keep plain percentage classification
const bdRealMiss = extractCacheBreakdown({
  cum_input_tokens: 68000,
  last_step_input_tokens: 24000,
  cum_cache_read_tokens: 0,
  last_step_cache_read_tokens: 0,
  cache_write_tokens: 0,
  last_step_cache_hit_pct: 0,
  usage_step_count: 5,
});
assert.ok(bdRealMiss);
assert.equal(bdRealMiss.tone, "low");
assert.equal(bdRealMiss.isWarmup, false);

// 8. Parent + sub-agent usage rollup (token-weighted & pct-only fallback)
assert.equal(computeSubagentUsageRollup(null, []), null);
const rollupWeighted = computeSubagentUsageRollup(
  { cum_total_tokens: 50000, cum_cache_read_tokens: 32000, cum_uncached_input_tokens: 8000, cache_hit_pct: 80 },
  [
    { status: "completed", usage: { cum_total_tokens: 20000, cum_cache_read_tokens: 16000, cum_uncached_input_tokens: 4000, cache_hit_pct: 80 } },
    { status: "running", usage: { cum_total_tokens: 10000, cum_cache_read_tokens: 2000, cum_uncached_input_tokens: 8000, cache_hit_pct: 20 } },
  ]
);
assert.ok(rollupWeighted);
assert.equal(rollupWeighted.subagentCount, 2);
assert.equal(rollupWeighted.runningCount, 1);
assert.equal(rollupWeighted.subTotalTokens, 30000);
assert.equal(rollupWeighted.combinedTotalTokens, 80000);
// Sub-agents weighted: (16000 + 2000) / (20000 + 10000) = 60%
assert.equal(rollupWeighted.subAvgCacheHitPct, 60);
// Combined weighted: (32000 + 18000) / (40000 + 30000) = 71.4%
assert.equal(rollupWeighted.combinedCacheHitPct, 71.4);

const rollupPctOnly = computeSubagentUsageRollup(null, [
  { status: "completed", usage: { used: 42000, last_step_cache_hit_pct: 86 } },
  { status: "completed", usage: { used: 18000, cache_hit_pct: 22 } },
]);
assert.ok(rollupPctOnly);
assert.equal(rollupPctOnly.subAvgCacheHitPct, 54);
assert.equal(rollupPctOnly.subTotalTokens, 60000);

// 9. Unified quota orb tone & user-pinned bucket selection
assert.equal(classifyQuotaTone(91), "good");
assert.equal(classifyQuotaTone(60), "good");
assert.equal(classifyQuotaTone(31), "default");
assert.equal(classifyQuotaTone(15), "warn");
assert.equal(classifyQuotaTone(5), "danger");
assert.equal(classifyBalanceTone(-1.13), "danger");
assert.equal(classifyBalanceTone(0.5), "warn");
assert.equal(classifyBalanceTone(12.5), "good");

const sampleGroups = [
  {
    provider_id: "agy",
    group_id: "gemini",
    label: "Antigravity · Gemini 模型",
    buckets: [
      { id: "weekly", label: "周额度", left_percent: 91 },
      { id: "5h", label: "5 小时额度", left_percent: 95 },
    ],
  },
  {
    provider_id: "agy",
    group_id: "claude",
    label: "Antigravity · Claude / GPT",
    buckets: [
      { id: "weekly", label: "周额度", left_percent: 31 },
      { id: "5h", label: "5 小时额度", left_percent: 100 },
    ],
  },
  {
    provider_id: "deepseek",
    group_id: "api",
    label: "DeepSeek API 余额",
    buckets: [{ id: "cny", label: "API 余额 (CNY)", value_text: "¥-1.13", used: -1.13 }],
  },
];

// Auto on mock-acp picks lowest pct (31%) with unified tone "default" (same blue as popover!)
const autoMock = resolveDisplayedQuotaBucket(sampleGroups, "mock-acp", "Mock Fast", "");
assert.ok(autoMock);
assert.equal(autoMock.percent, 31);
assert.equal(autoMock.tone, "default");
assert.equal(autoMock.isPinned, false);
assert.equal(autoMock.key, "agy::claude::weekly");

// Explicit user pin overrides auto-match regardless of active provider
const geminiWeeklyKey = makeQuotaBucketKey(sampleGroups[0], sampleGroups[0].buckets[0]);
const pinnedGemini = resolveDisplayedQuotaBucket(sampleGroups, "mock-acp", "Mock Fast", geminiWeeklyKey);
assert.ok(pinnedGemini);
assert.equal(pinnedGemini.percent, 91);
assert.equal(pinnedGemini.tone, "good");
assert.equal(pinnedGemini.isPinned, true);

// Pinning a balance bucket works too
const pinnedDs = resolveDisplayedQuotaBucket(sampleGroups, "agy-acp", "Gemini Neon", "deepseek::api::cny");
assert.ok(pinnedDs);
assert.equal(pinnedDs.kind, "balance");
assert.equal(pinnedDs.valueText, "¥-1.13");
assert.equal(pinnedDs.tone, "danger");
assert.equal(pinnedDs.isPinned, true);

// 10. Compact quota label formatting for streamlined Home strip
assert.equal(
  formatCompactQuotaLabel("Antigravity · Gemini 模型", "周额度"),
  "Gemini · 周额度"
);
assert.equal(
  formatCompactQuotaLabel("Antigravity · Claude / GPT", "5 小时额度"),
  "Claude / GPT · 5h 额度"
);
assert.equal(
  formatCompactQuotaLabel("Antigravity · Gemini Models", "5-hour Quota"),
  "Gemini · 5h Quota"
);
assert.equal(
  formatCompactQuotaLabel("DeepSeek API 余额", "API 余额 (CNY)"),
  "DeepSeek · API 余额"
);
assert.equal(formatCompactQuotaLabel("OpenAI", "OpenAI"), "OpenAI");
assert.equal(formatCompactQuotaLabel("", "周额度"), "周额度");

// 11. Linear time-based quota pace tick calculation (ISO reset_at & localized reset_in)
const nowBase = Date.parse("2026-12-30T12:00:00Z");
const paceFast = computeQuotaPaceInfo(
  {
    id: "weekly",
    label: "周额度",
    left_percent: 31,
    reset_in: "3天 23小时",
  },
  nowBase
);
assert.ok(paceFast);
assert.equal(paceFast.actualPct, 31);
assert.equal(paceFast.expectedPct, 57); // (3*24 + 23) / 168 = 95/168 = 56.5% -> 57%
assert.equal(paceFast.trend, "fast");
assert.equal(paceFast.deltaPct, -26);

const paceOnTrack = computeQuotaPaceInfo(
  {
    id: "weekly",
    label: "周额度",
    left_percent: 79,
    reset_at: "2027-01-05T09:00:00Z", // 5d 21h = 141h / 168h = 84%
  },
  nowBase
);
assert.ok(paceOnTrack);
assert.equal(paceOnTrack.expectedPct, 84);
assert.equal(paceOnTrack.trend, "on_track");

const paceSlow5h = computeQuotaPaceInfo(
  {
    id: "5h",
    label: "5 小时额度",
    left_percent: 98,
    reset_in: "3小时 59分", // ~80%
  },
  nowBase
);
assert.ok(paceSlow5h);
assert.equal(paceSlow5h.expectedPct, 80);
assert.equal(paceSlow5h.trend, "slow");

// Non-window API balance bucket returns null
assert.equal(
  computeQuotaPaceInfo({ id: "cny", label: "API 余额 (CNY)", value_text: "¥12.50" }, nowBase),
  null
);

// 12. Book-equivalent formatting
assert.equal(formatBookEquivalent(0), "");
assert.equal(formatBookEquivalent(1_420_000, false), "≈ 7 本《三体》");
assert.equal(formatBookEquivalent(102_840_000, false), "≈ 62 本《追忆似水年华》");
assert.equal(formatBookEquivalent(102_840_000, true, true), "≈ 62× In Search of Lost Time (billable)");

// 13. Pretty model display names for UI cards
assert.equal(prettifyModelDisplayName("gemini-4-neon"), "Gemini Neon");
assert.equal(prettifyModelDisplayName("gemini-pro-orchestrator"), "Orchestrator");
assert.equal(prettifyModelDisplayName("claude-sonnet-5-5"), "Claude Sonnet 5.5");
assert.equal(prettifyModelDisplayName("claude-opus-4-6"), "Claude Opus 4.6");
assert.equal(prettifyModelDisplayName("deepseek-chat"), "DeepSeek Chat");
assert.equal(prettifyModelDisplayName("deepseek-reasoner"), "DeepSeek R1");
assert.equal(prettifyModelDisplayName("Gemini Neon"), "Gemini Neon");

console.log("PASS usageBarLayout.test.ts (all assertions ok)");
