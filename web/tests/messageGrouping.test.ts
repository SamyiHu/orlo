import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeTraceGroupBodyState, groupMessagesForRender } from "../src/utils/messageGrouping.ts";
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

  it("marks intermediate assistant prose between traces continuously without breaking the turn", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "查下型号" },
      { id: 2, role: "thought", kind: "thought", content: "thinking 1", created_at: "2026-12-25T10:00:00Z" },
      { id: 3, role: "assistant", kind: "text", content: "先检索工程配置。", created_at: "2026-12-25T10:00:03Z" },
      { id: 4, role: "tool", kind: "tool_call", content: "read Config.h", created_at: "2026-12-25T10:00:04Z" },
      { id: 5, role: "assistant", kind: "text", content: "已找到 Config.h，继续核对。", created_at: "2026-12-25T10:00:14Z" },
      { id: 6, role: "tool", kind: "tool_call", content: "read release/Config.h", created_at: "2026-12-25T10:00:15Z" },
      { id: 7, role: "assistant", kind: "text", content: "最终结论：默认启用 SC92F8593。", created_at: "2026-12-25T10:00:24Z" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp");
    assert.equal(blocks.length, 7);
    assert.equal(blocks[1].type, "trace");
    if (blocks[1].type === "trace") {
      assert.equal(blocks[1].isTurnStart, true);
      assert.equal(blocks[1].isTurnContinuation, undefined);
    }
    assert.equal(blocks[2].type, "assistant");
    if (blocks[2].type === "assistant") {
      assert.equal(blocks[2].isIntermediate, true);
      assert.equal(blocks[2].isTurnContinuation, true);
    }
    assert.equal(blocks[3].type, "trace");
    if (blocks[3].type === "trace") {
      assert.equal(blocks[3].isTurnStart, undefined);
      assert.equal(blocks[3].isTurnContinuation, true);
    }
    assert.equal(blocks[4].type, "assistant");
    if (blocks[4].type === "assistant") {
      assert.equal(blocks[4].isIntermediate, true);
      assert.equal(blocks[4].isTurnContinuation, true);
    }
    assert.equal(blocks[6].type, "assistant");
    if (blocks[6].type === "assistant") {
      assert.equal(blocks[6].isIntermediate, false);
      assert.equal(blocks[6].isTurnContinuation, true);
    }
  });

  it("folds all intermediate traces and prose into one unified trace block above the final reply", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "提交并推送" },
      { id: 2, role: "tool", kind: "tool_call", content: "git status", created_at: "2026-12-25T10:00:00Z" },
      { id: 3, role: "assistant", kind: "text", content: "开始提交。", created_at: "2026-12-25T10:00:05Z" },
      { id: 4, role: "tool", kind: "tool_call", content: "git commit", created_at: "2026-12-25T10:00:10Z" },
      { id: 5, role: "assistant", kind: "text", content: "提交成功，准备推送。", created_at: "2026-12-25T10:00:20Z" },
      { id: 6, role: "tool", kind: "tool_call", content: "git push", created_at: "2026-12-25T10:00:25Z" },
      { id: 7, role: "assistant", kind: "text", content: "完成：已上传 GitHub。", created_at: "2026-12-25T10:00:41Z" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "unified");
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].type, "user");
    assert.equal(blocks[1].type, "trace");
    if (blocks[1].type === "trace") {
      assert.equal(blocks[1].unified, true);
      assert.equal(blocks[1].hasFinalReply, true);
      assert.equal(blocks[1].items.length, 3);
      assert.equal(blocks[1].startTs, "2026-12-25T10:00:00Z");
      assert.equal(blocks[1].endTs, "2026-12-25T10:00:41Z");
      assert.deepEqual(
        blocks[1].segments?.map((s) => s.kind),
        ["step", "prose", "step", "prose", "step"]
      );
    }
    assert.equal(blocks[2].type, "assistant");
    if (blocks[2].type === "assistant") {
      assert.equal(blocks[2].isTurnContinuation, true);
      assert.equal(blocks[2].isIntermediate, false);
      assert.equal(blocks[2].msg.content, "完成：已上传 GitHub。");
    }
  });

  it("keeps stopped mid-turn unified traces expanded-eligible with hasFinalReply=false", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "查问题" },
      { id: 2, role: "tool", kind: "tool_call", content: "run check", created_at: "2026-12-25T10:00:00Z" },
      { id: 3, role: "assistant", kind: "text", content: "已定位到退出逻辑。", created_at: "2026-12-25T10:00:04Z" },
      { id: 4, role: "tool", kind: "tool_call", content: "read file", created_at: "2026-12-25T10:00:08Z" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "unified");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].type, "trace");
    if (blocks[1].type === "trace") {
      assert.equal(blocks[1].unified, true);
      assert.equal(blocks[1].hasFinalReply, false);
      assert.deepEqual(
        blocks[1].segments?.map((s) => s.kind),
        ["step", "prose", "step"]
      );
    }
  });

  it("folds leading prose before a trace into the unified block above the final reply", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "分析" },
      { id: 2, role: "assistant", kind: "text", content: "先看下目录。", created_at: "2026-12-25T10:00:00Z" },
      { id: 3, role: "tool", kind: "tool_call", content: "ls", created_at: "2026-12-25T10:00:02Z" },
      { id: 4, role: "assistant", kind: "text", content: "结论如下。", created_at: "2026-12-25T10:00:06Z" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "unified");
    assert.equal(blocks.length, 3);
    assert.equal(blocks[1].type, "trace");
    if (blocks[1].type === "trace") {
      assert.equal(blocks[1].unified, true);
      assert.equal(blocks[1].hasFinalReply, true);
      assert.deepEqual(
        blocks[1].segments?.map((s) => s.kind),
        ["prose", "step"]
      );
    }
    assert.equal(blocks[2].type, "assistant");
    if (blocks[2].type === "assistant") {
      assert.equal(blocks[2].msg.content, "结论如下。");
    }
  });

  it("leaves pure text turns without traces unchanged in unified mode", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "你好" },
      { id: 2, role: "assistant", kind: "text", content: "你好！" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "unified");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, "user");
    assert.equal(blocks[1].type, "assistant");
    if (blocks[1].type === "assistant") {
      assert.equal(blocks[1].isIntermediate, false);
      assert.equal(blocks[1].msg.content, "你好！");
    }
  });

  it("consumes turn_cancelled markers and marks the unified trace block wasCancelled=true", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "修复打包" },
      { id: 2, role: "tool", kind: "tool_call", content: "run build", created_at: "2026-12-25T10:00:00Z" },
      { id: 3, role: "assistant", kind: "text", content: "已定位到退出异常。", created_at: "2026-12-25T10:00:04Z" },
      { id: 4, role: "tool", kind: "tool_call", content: "read main.rs", created_at: "2026-12-25T10:00:08Z" },
      { id: 5, role: "system", kind: "turn_cancelled", content: "", created_at: "2026-12-25T10:00:09Z" },
      { id: 6, role: "user", kind: "text", content: "我修好了" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "unified");
    assert.equal(blocks.length, 3);
    assert.equal(blocks[1].type, "trace");
    if (blocks[1].type === "trace") {
      assert.equal(blocks[1].unified, true);
      assert.equal(blocks[1].wasCancelled, true);
      assert.equal(blocks[1].hasFinalReply, false);
    }
    assert.equal(blocks[2].type, "user");
  });

  it("drops whitespace-only assistant messages and preserves full thinking duration via started_at or user timestamp fallback (orlo#12)", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "分析这个问题", created_at: "2026-12-28T14:36:37.000Z" },
      {
        id: 2,
        role: "thought",
        kind: "thought",
        content: "deep reasoning...",
        started_at: "2026-12-28T14:36:38.000Z",
        created_at: "2026-12-28T14:37:13.000Z",
      },
      { id: 3, role: "assistant", kind: "text", content: "\n", created_at: "2026-12-28T14:37:14.000Z" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "unified");
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].type, "trace");
    if (blocks[1].type === "trace") {
      assert.equal(blocks[1].hasFinalReply, false);
      assert.equal(blocks[1].startTs, "2026-12-28T14:36:38.000Z");
      assert.equal(blocks[1].endTs, "2026-12-28T14:37:13.000Z");
    }

    // Historical row without started_at falls back to preceding user_message.created_at
    const histMsgs: SupervisorMessage[] = [
      { id: 10, role: "user", kind: "text", content: "历史问题", created_at: "2026-12-28T14:36:37.000Z" },
      { id: 11, role: "thought", kind: "thought", content: "historical thought", created_at: "2026-12-28T14:37:13.000Z" },
      { id: 12, role: "assistant", kind: "text", content: "  \n ", created_at: "2026-12-28T14:37:14.000Z" },
    ];
    const histBlocks = groupMessagesForRender(histMsgs, "agy-acp", "unified");
    assert.equal(histBlocks.length, 2);
    assert.equal(histBlocks[1].type, "trace");
    if (histBlocks[1].type === "trace") {
      assert.equal(histBlocks[1].hasFinalReply, false);
      assert.equal(histBlocks[1].startTs, "2026-12-28T14:36:37.000Z");
      assert.equal(histBlocks[1].endTs, "2026-12-28T14:37:13.000Z");
    }
  });
});

describe("computeTraceGroupBodyState (empty live trace suppression)", () => {
  it("suppresses trace body and expansion when live turn has no items and empty/whitespace thought", () => {
    const empty = computeTraceGroupBodyState({
      useTimelineLayout: false,
      segmentsCount: 0,
      collapsedEntriesCount: 0,
      isLive: true,
      liveThought: "",
      expanded: true,
    });
    assert.deepEqual(empty, {
      hasLiveThought: false,
      hasTraceBody: false,
      effectiveExpanded: false,
    });

    const whitespaceOnly = computeTraceGroupBodyState({
      useTimelineLayout: false,
      segmentsCount: 0,
      collapsedEntriesCount: 0,
      isLive: true,
      liveThought: "  \n\t ",
      expanded: true,
    });
    assert.deepEqual(whitespaceOnly, {
      hasLiveThought: false,
      hasTraceBody: false,
      effectiveExpanded: false,
    });
  });

  it("enables trace body as soon as live thought or first tool entry arrives while respecting expanded state", () => {
    const withLiveThought = computeTraceGroupBodyState({
      useTimelineLayout: false,
      segmentsCount: 0,
      collapsedEntriesCount: 0,
      isLive: true,
      liveThought: "正在检查代码差异",
      expanded: true,
    });
    assert.deepEqual(withLiveThought, {
      hasLiveThought: true,
      hasTraceBody: true,
      effectiveExpanded: true,
    });

    const withToolCollapsed = computeTraceGroupBodyState({
      useTimelineLayout: false,
      segmentsCount: 0,
      collapsedEntriesCount: 1,
      isLive: true,
      liveThought: "",
      expanded: false,
    });
    assert.deepEqual(withToolCollapsed, {
      hasLiveThought: false,
      hasTraceBody: true,
      effectiveExpanded: false,
    });

    const staleThoughtWhenNotLive = computeTraceGroupBodyState({
      useTimelineLayout: false,
      segmentsCount: 0,
      collapsedEntriesCount: 0,
      isLive: false,
      liveThought: "stale buffer",
      expanded: true,
    });
    assert.deepEqual(staleThoughtWhenNotLive, {
      hasLiveThought: false,
      hasTraceBody: false,
      effectiveExpanded: false,
    });

    const timelineSegments = computeTraceGroupBodyState({
      useTimelineLayout: true,
      segmentsCount: 2,
      collapsedEntriesCount: 0,
      isLive: false,
      liveThought: "",
      expanded: true,
    });
    assert.deepEqual(timelineSegments, {
      hasLiveThought: false,
      hasTraceBody: true,
      effectiveExpanded: true,
    });
  });

  it("marks ONLY the final interrupted trace segment as wasCancelled in segmented multi-step turns", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "修改并编译" },
      { id: 2, role: "tool", kind: "tool_call", content: "read_file", created_at: "2026-12-30T10:00:01Z" },
      { id: 3, role: "assistant", kind: "text", content: "已完成第 1 步勘察。", created_at: "2026-12-30T10:00:03Z" },
      { id: 4, role: "tool", kind: "tool_call", content: "edit_file", created_at: "2026-12-30T10:00:04Z" },
      { id: 5, role: "assistant", kind: "text", content: "已完成第 2 步修改，开始编译。", created_at: "2026-12-30T10:00:06Z" },
      { id: 6, role: "tool", kind: "tool_call", content: "cargo build", created_at: "2026-12-30T10:00:07Z" },
      { id: 7, role: "system", kind: "turn_cancelled", content: "", created_at: "2026-12-30T10:00:10Z" },
    ];
    const blocks = groupMessagesForRender(msgs, "agy-acp", "segmented");
    const traces = blocks.filter((b) => b.type === "trace");
    assert.equal(traces.length, 3);
    assert.equal(traces[0].type === "trace" && traces[0].wasCancelled, undefined);
    assert.equal(traces[1].type === "trace" && traces[1].wasCancelled, undefined);
    assert.equal(traces[2].type === "trace" && traces[2].wasCancelled, true);
  });

  it("extracts turnPlan from todo_write / plan_update tool messages onto the turn's final trace block", () => {
    const msgs: SupervisorMessage[] = [
      { id: 1, role: "user", kind: "text", content: "按步骤执行" },
      {
        id: 2,
        role: "tool",
        kind: "tool_call",
        content: "todo_write",
        toolCall: {
          tool_call_id: "tc_todo_1",
          title: "todo_write",
          kind: "other",
          status: "completed",
          raw_input: {
            todos: [
              { content: "步骤一", status: "completed" },
              { content: "步骤二", status: "in_progress" },
              { content: "步骤三", status: "pending" },
            ],
          },
        },
      },
      { id: 3, role: "assistant", kind: "text", content: "正在推进步骤二。" },
    ];
    const blocks = groupMessagesForRender(msgs, "dsh-acp", "segmented");
    const trace = blocks.find((b) => b.type === "trace");
    assert.ok(trace && trace.type === "trace" && trace.turnPlan);
    assert.equal(trace.turnPlan?.doneCount, 1);
    assert.equal(trace.turnPlan?.totalCount, 3);
    assert.equal(trace.turnPlan?.steps[1].status, "in_progress");
  });
});
