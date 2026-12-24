import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { groupMessagesForRender } from "../src/utils/messageGrouping.ts";
import type { SupervisorMessage } from "../src/types.ts";

function mkSwitch(
  id: number,
  from: string,
  to: string,
  turns = 1,
  chars = 300
): SupervisorMessage {
  return {
    id,
    role: "system",
    kind: "provider_switched",
    content: `引擎切换：${from} → ${to}`,
    created_at: `2026-12-24T12:00:0${id % 10}.000Z`,
    meta: {
      from_provider: from,
      to_provider: to,
      handoff_turns: turns,
      handoff_chars: chars,
    },
  };
}

function mkWtSwitch(
  id: number,
  fromWt: string | null,
  toWt: string | null,
  branch?: string
): SupervisorMessage {
  return {
    id,
    role: "system",
    kind: "worktree_switched",
    content: `工作区切换 → ${toWt || "主目录"}`,
    created_at: `2026-12-24T12:01:0${id % 10}.000Z`,
    meta: {
      from_worktree: fromWt,
      to_worktree: toWt,
      created_branch: branch,
      handoff_turns: 1,
    },
  };
}

describe("groupMessagesForRender (switch coalescing & historical provider attribution)", () => {
  it("coalesces 5 consecutive ping-pong provider switches into 1 switch_group and preserves historical providerId", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "你好" },
      { id: 2, role: "assistant", kind: "text", content: "你好，有什么可以帮你的？" },
      mkSwitch(3, "agy-acp", "dsh-acp"),
      mkSwitch(4, "dsh-acp", "agy-acp"),
      mkSwitch(5, "agy-acp", "dsh-acp"),
      mkSwitch(6, "dsh-acp", "agy-acp"),
      mkSwitch(7, "agy-acp", "dsh-acp"),
      { id: 8, role: "user", kind: "text", content: "继续" },
      { id: 9, role: "assistant", kind: "text", content: "好的，由 dsh-acp 接力" },
    ];

    const blocks = groupMessagesForRender(msgs, "dsh-acp");
    assert.equal(blocks.length, 5);
    assert.equal(blocks[0].type, "user");
    assert.equal(blocks[1].type, "assistant");
    if (blocks[1].type === "assistant") {
      assert.equal(blocks[1].providerId, "agy-acp");
    }
    assert.equal(blocks[2].type, "switch_group");
    if (blocks[2].type === "switch_group") {
      assert.equal(blocks[2].kind, "provider_switched");
      assert.equal(blocks[2].events.length, 5);
      assert.equal(blocks[2].events[0].meta?.from_provider, "agy-acp");
      assert.equal(blocks[2].events[4].meta?.to_provider, "dsh-acp");
    }
    assert.equal(blocks[3].type, "user");
    assert.equal(blocks[4].type, "assistant");
    if (blocks[4].type === "assistant") {
      assert.equal(blocks[4].providerId, "dsh-acp");
    }
  });

  it("suppresses consecutive provider switches that return to the original engine (net no-op)", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "你好" },
      { id: 2, role: "assistant", kind: "text", content: "回复" },
      mkSwitch(3, "agy-acp", "dsh-acp"),
      mkSwitch(4, "dsh-acp", "agy-acp"),
    ];

    const blocks = groupMessagesForRender(msgs, "agy-acp");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, "user");
    assert.equal(blocks[1].type, "assistant");
    if (blocks[1].type === "assistant") {
      assert.equal(blocks[1].providerId, "agy-acp");
    }
  });

  it("coalesces interleaved provider and worktree switches per kind and suppresses net no-op worktree switches", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "hi" },
      mkSwitch(2, "agy-acp", "dsh-acp"),
      mkWtSwitch(3, null, "C:\\repo\\.wt\\feat-a", "feat-a"),
      mkSwitch(4, "dsh-acp", "claude-acp"),
      mkWtSwitch(5, "C:\\repo\\.wt\\feat-a", null),
    ];

    const blocks = groupMessagesForRender(msgs, "claude-acp");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, "user");
    assert.equal(blocks[1].type, "switch_group");
    if (blocks[1].type === "switch_group") {
      assert.equal(blocks[1].kind, "provider_switched");
      assert.equal(blocks[1].events.length, 2);
      assert.equal(blocks[1].events[1].meta?.to_provider, "claude-acp");
    }
  });

  it("never drops storm_breaker or workflow_milestone system messages", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "system", kind: "storm_breaker", content: "权限熔断" },
      { id: 2, role: "system", kind: "workflow_milestone", content: "工作流完成" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, "system");
    assert.equal(blocks[1].type, "system");
  });
});
