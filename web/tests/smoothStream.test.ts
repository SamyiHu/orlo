import test from "node:test";
import assert from "node:assert/strict";
import {
  clampToCodepointBoundary,
  computeRevealStep,
} from "../src/utils/useSmoothStreamText";
import {
  computeLiveHandoffSeed,
  splitMarkdownFences,
} from "../src/utils/markdownStream";

test("computeRevealStep scales smoothly with backlog and never exceeds backlog", () => {
  assert.equal(computeRevealStep(0, 16.67), 0);
  const small = computeRevealStep(12, 16.67);
  const medium = computeRevealStep(100, 16.67);
  const large = computeRevealStep(400, 16.67);

  assert.ok(small >= 1 && small <= 3, `expected gentle small step, got ${small}`);
  assert.ok(medium > small, `expected medium (${medium}) > small (${small})`);
  assert.ok(large > medium, `expected large (${large}) > medium (${medium})`);
  assert.ok(large <= 400);
});

test("clampToCodepointBoundary never splits surrogate pair emoji", () => {
  const sample = "思考🚀完成";
  // "思考" = indices 0..1, "🚀" = indices 2..3 (high surrogate at 2, low surrogate at 3)
  assert.equal(clampToCodepointBoundary(sample, 2), 2);
  assert.equal(clampToCodepointBoundary(sample, 3), 4);
  assert.equal(sample.slice(0, clampToCodepointBoundary(sample, 3)), "思考🚀");
});

test("splitMarkdownFences renders open trailing fenced code blocks smoothly during streaming", () => {
  const closed = splitMarkdownFences("说明：\n```ts\nconst a = 1;\n```\n结尾");
  assert.equal(closed.length, 3);
  assert.equal(closed[1].type, "code");
  if (closed[1].type === "code") {
    assert.equal(closed[1].lang, "ts");
    assert.equal(closed[1].code, "const a = 1;");
    assert.equal(closed[1].open, false);
  }

  const streamingOpen = splitMarkdownFences("说明：\n```rust\nfn main() {\n  println!(\"hi\");");
  assert.equal(streamingOpen.length, 2);
  assert.equal(streamingOpen[0].type, "text");
  assert.equal(streamingOpen[1].type, "code");
  if (streamingOpen[1].type === "code") {
    assert.equal(streamingOpen[1].lang, "rust");
    assert.equal(streamingOpen[1].open, true);
    assert.ok(streamingOpen[1].code.includes("fn main()"));
  }
});

test("computeLiveHandoffSeed seamlessly preserves revealed progress and rejects unrelated replies", () => {
  const matched = computeLiveHandoffSeed("你好，这是一段完整的流式回复内容。", {
    text: "你好，这是一段完整的流式回复",
    revealedLen: 10,
  });
  assert.deepEqual(matched, { seedLen: 10, fromLive: true });

  const exactTrailingNl = computeLiveHandoffSeed("回复正文\n", {
    text: "回复正文",
    revealedLen: 4,
  });
  assert.deepEqual(exactTrailingNl, { seedLen: 4, fromLive: true });

  const unrelated = computeLiveHandoffSeed("另一条完全不同的消息", {
    text: "前面那条消息的开头内容",
    revealedLen: 8,
  });
  assert.deepEqual(unrelated, { seedLen: 0, fromLive: false });
});
