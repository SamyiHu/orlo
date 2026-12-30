import assert from "node:assert/strict";
import {
  deriveContextWindowMetrics,
  estimateFullLocalContextTokens,
  formatCompactTokens,
  inferModelContextWindow,
} from "../src/utils/contextWindow.ts";

// 1. Model context window lookup & null for unknown models (never fabricate 200K)
assert.deepEqual(inferModelContextWindow("gemini-4-neon", "agy-acp"), {
  size: 1_048_576,
  autoCompactThreshold: 500_000,
});
assert.deepEqual(inferModelContextWindow("claude-sonnet-4.5", "claude-acp"), {
  size: 200_000,
  autoCompactThreshold: 160_000,
});
assert.deepEqual(inferModelContextWindow("deepseek-chat", "dsh-acp"), {
  size: 128_000,
  autoCompactThreshold: null,
});
assert.deepEqual(inferModelContextWindow("mystery-local-llm-v9", "custom-acp"), {
  size: null,
  autoCompactThreshold: null,
});

// 2. Real engine usage_update NEVER invents fake 8% Instructions / 92% Conversation split
const realEngine = deriveContextWindowMetrics({
  usage: {
    used: 390_000,
    size: 1_048_576,
    auto_compact_threshold: 500_000,
    compacts_automatically: true,
  },
  messages: [],
  modelName: "gemini-4-neon",
  providerId: "agy-acp",
});
assert.equal(realEngine.usedSource, "engine");
assert.equal(realEngine.hasRealContext, true);
assert.equal(realEngine.provenanceLabel, "");
assert.equal(realEngine.usedPct, 37);
assert.equal(realEngine.freeTokens, 1_048_576 - 390_000);
assert.equal(realEngine.hasRealBreakdown, false);
assert.equal(realEngine.instrTokens, null);
assert.equal(realEngine.convTokens, null);
assert.equal(realEngine.autoCompactThreshold, 500_000);
assert.ok(realEngine.autoCompactPct !== null && realEngine.autoCompactPct > 47 && realEngine.autoCompactPct < 49);
// 390K is >= 78% of 500K autoCompactThreshold -> warn tone!
assert.equal(realEngine.tone, "warn");

// 3. Real engine breakdown is ONLY enabled when BOTH instructions_tokens & conversation_tokens exist
const withRealBreakdown = deriveContextWindowMetrics({
  usage: {
    used: 100_000,
    size: 200_000,
    instructions_tokens: 18_000,
    conversation_tokens: 82_000,
  },
  messages: [],
  modelName: "claude-sonnet-4.5",
  providerId: "claude-acp",
});
assert.equal(withRealBreakdown.hasRealBreakdown, true);
assert.equal(withRealBreakdown.instrTokens, 18_000);
assert.equal(withRealBreakdown.convTokens, 82_000);

// 4. API-step / API-turn fallback when engine omits usage.used (e.g. DSH / OpenCode)
const apiStep = deriveContextWindowMetrics({
  usage: {
    last_step_input_tokens: 96_000,
    last_turn_input_tokens: 48_000,
  },
  messages: [],
  modelName: "deepseek-chat",
  providerId: "dsh-acp",
});
assert.equal(apiStep.usedSource, "api_step");
assert.equal(apiStep.hasRealContext, true);
assert.equal(apiStep.provenanceLabel, "");
assert.equal(apiStep.totalUsed, 96_000);
assert.equal(apiStep.contextSize, 128_000);
assert.equal(apiStep.usedPct, 75);
assert.equal(apiStep.tone, "warn");

// 5. Unknown model window returns null usedPct instead of fabricating a fake percentage
const unknownWin = deriveContextWindowMetrics({
  usage: { last_turn_input_tokens: 42_000 },
  messages: [],
  modelName: "proprietary-v1",
  providerId: "custom-acp",
});
assert.equal(unknownWin.usedSource, "api_turn");
assert.equal(unknownWin.contextSize, null);
assert.equal(unknownWin.usedPct, null);
assert.equal(unknownWin.freeTokens, null);
assert.equal(unknownWin.totalUsed, 42_000);

// 6. Just-compacted session clears stale usage & surfaces compaction history
const compacted = deriveContextWindowMetrics({
  usage: {
    compacted: true,
    size: 1_048_576,
    compaction_count: 2,
    last_compacted_before_tokens: 485_000,
    last_compacted_source: "native_acp",
  },
  messages: [
    { role: "user", kind: "text", content: "A".repeat(40_000) },
    { role: "system", kind: "native_compacted", content: "压缩完成" },
  ],
  modelName: "gemini-4-neon",
  providerId: "agy-acp",
});
assert.equal(compacted.usedSource, "compacted");
assert.equal(compacted.justCompacted, true);
assert.equal(compacted.totalUsed, 0);
assert.equal(compacted.compactionCount, 2);
assert.equal(compacted.lastCompactedBefore, 485_000);
assert.equal(compacted.lastCompactedSource, "native_acp");

// 6b. High-fidelity handoff compaction source is surfaced cleanly
const handoffCompacted = deriveContextWindowMetrics({
  usage: {
    compacted: true,
    size: 1_048_576,
    compaction_count: 1,
    last_compacted_before_tokens: 452_000,
    last_compacted_source: "handoff",
  },
  messages: [
    { role: "system", kind: "session_compacted", content: "高保真交接压缩" },
  ],
  modelName: "gemini-4-neon",
  providerId: "agy-acp",
});
assert.equal(handoffCompacted.usedSource, "compacted");
assert.equal(handoffCompacted.justCompacted, true);
assert.equal(handoffCompacted.lastCompactedSource, "handoff");
assert.equal(handoffCompacted.lastCompactedBefore, 452_000);

// 7. Local fallback includes tool payloads + attachments AND respects compaction boundary
const estWithTools = estimateFullLocalContextTokens({
  messages: [
    { role: "user", kind: "text", content: "旧消息 ".repeat(2000) },
    { role: "system", kind: "session_compacted", content: "已压缩" },
    {
      role: "user",
      kind: "text",
      content: "请分析这张 PCB 截图",
      attachments: [
        {
          id: "att1",
          name: "pcb.png",
          mime_type: "image/png",
          path: "pcb.png",
          url: "/api/files/pcb.png",
          size_bytes: 120_000,
        },
      ],
    },
    {
      role: "tool",
      kind: "tool_call",
      content: "read_file (completed)",
      toolCall: {
        tool_call_id: "tc_1",
        title: "read_file",
        status: "completed",
        raw_input: { path: "src/main.rs" },
        result_text: "fn main() {}\n".repeat(300),
      },
    },
  ],
  toolCalls: [
    // Duplicate tc_1 should NOT be double-counted
    { tool_call_id: "tc_1", title: "read_file", result_text: "fn main() {}\n".repeat(300) },
  ],
});
assert.ok(estWithTools >= 5_000 && estWithTools < 12_000, `unexpected local estimate: ${estWithTools}`);

assert.equal(formatCompactTokens(1_048_576), "1.0M");
assert.equal(formatCompactTokens(390_000), "390K");
assert.equal(formatCompactTokens(31_200), "31.2K");

console.log("PASS contextWindow.test.ts (all assertions ok)");
