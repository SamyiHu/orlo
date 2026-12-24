import assert from "node:assert/strict";
import {
  FOOTER_PILL_FLOORS,
  computePillMinWidth,
  pickComposerFooterTier,
} from "../src/utils/composerFooterLayout.ts";

// 1. New chat (few controls: +, provider, shield policy, send -> fullWidth ~280px):
//    At 430px there is plenty of space, so it MUST stay in "full" mode without collapsing icons.
assert.equal(
  pickComposerFooterTier(430, { fullWidth: 280, minRowWidth: 162 }, "full"),
  "full",
  "New chat at 430px should stay full when space is sufficient"
);

// 2. Active chat with model + effort + mode (fullWidth ~536px, minRowWidth ~326px):
//    - Wide (600px) -> full
//    - Narrow (430px, space insufficient for full) -> compact (icon-only + >=1.5-char floor)
//    - Tight (340px, still >= minRowWidth) -> compact (stays 1 row above floor)
//    - Ultra-narrow (300px < minRowWidth) -> wrap (2 rows, never crushes below floor)
const activeMetrics = { fullWidth: 536, minRowWidth: 326 };
assert.equal(pickComposerFooterTier(600, activeMetrics, "full"), "full");
assert.equal(pickComposerFooterTier(536, activeMetrics, "full"), "full");
assert.equal(pickComposerFooterTier(535, activeMetrics, "full"), "compact");
assert.equal(pickComposerFooterTier(430, activeMetrics, "full"), "compact");
assert.equal(pickComposerFooterTier(340, activeMetrics, "compact"), "compact");
assert.equal(pickComposerFooterTier(326, activeMetrics, "compact"), "compact");
assert.equal(pickComposerFooterTier(325, activeMetrics, "compact"), "wrap");
assert.equal(pickComposerFooterTier(290, activeMetrics, "compact"), "wrap");

// 3. Hysteresis avoids flicker when hovering right around a threshold:
assert.equal(
  pickComposerFooterTier(538, activeMetrics, "compact", 6),
  "compact",
  "Expanding by 2px past fullWidth stays compact until fullWidth + hysteresis"
);
assert.equal(
  pickComposerFooterTier(542, activeMetrics, "compact", 6),
  "full",
  "Expanding past fullWidth + hysteresis restores full display"
);
assert.equal(
  pickComposerFooterTier(329, activeMetrics, "wrap", 6),
  "wrap",
  "Expanding by 3px past minRowWidth stays wrapped until minRowWidth + hysteresis"
);
assert.equal(
  pickComposerFooterTier(332, activeMetrics, "wrap", 6),
  "compact",
  "Expanding past minRowWidth + hysteresis returns to compact single row"
);

// 4. Short labels never expand past their compact natural width; long labels clamp to floor:
assert.equal(
  computePillMinWidth(52, FOOTER_PILL_FLOORS.effort, 8),
  44,
  'Short label like "High" keeps compact natural width 44px'
);
assert.equal(
  computePillMinWidth(46, FOOTER_PILL_FLOORS.effort, 8),
  38,
  'Short label like "Low" keeps compact natural width 38px'
);
assert.equal(
  computePillMinWidth(74, FOOTER_PILL_FLOORS.effort, 8),
  FOOTER_PILL_FLOORS.effort,
  'Longer label like "默认深度" clamps to effort readability floor'
);
assert.equal(
  computePillMinWidth(114, FOOTER_PILL_FLOORS.model, 8),
  FOOTER_PILL_FLOORS.model,
  'Model name like "Gemini Neon" clamps to model readability floor'
);

console.log("PASS composerFooterLayout.test.ts (all assertions ok)");
