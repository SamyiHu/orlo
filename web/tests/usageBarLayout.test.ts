import assert from "node:assert/strict";
import {
  classifyCacheHitTone,
  estimateStreamTokens,
  formatTokPerSec,
  pickUsageBarTier,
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

// 3. Stream token estimator sanity
assert.ok(estimateStreamTokens("你好世界") > 5.5);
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

console.log("PASS usageBarLayout.test.ts (all assertions ok)");
