import test from "node:test";
import assert from "node:assert/strict";
import type { SupervisorMessage } from "../src/types";
import {
  buildActionSummary,
  describeToolCall,
  formatPermissionNotificationLabel,
  formatSubagentTargetPreview,
  resolveLiveTurnStatus,
} from "../src/utils/toolCallDescribe";

function makeToolMsg(title: string, rawInput?: unknown, kind = "other"): SupervisorMessage {
  return {
    id: `tc_${Math.random().toString(36).slice(2, 8)}`,
    role: "tool",
    kind: "tool_call",
    content: title,
    toolCall: {
      tool_call_id: "tc_1",
      title,
      kind,
      status: "completed",
      raw_input: rawInput,
    },
  };
}

test("describeToolCall humanizes invoke_subagent with role, type, model and prompt", () => {
  const msg = makeToolMsg("invoke_subagent", {
    TypeName: "browser",
    Role: "Visual QA Tester",
    Model: "flash",
    Prompt: "Verify dark and light mode screenshots across all pages",
  });
  const desc = describeToolCall(msg);
  assert.equal(desc.category, "delegate");
  assert.equal(desc.verb, "派发子智能体");
  assert.match(desc.detail, /^Visual QA Tester \(browser\) · flash — Verify dark and light mode screenshots/);
});

test("describeToolCall omits inherit model on invoke_subagent", () => {
  const msg = makeToolMsg("invoke_subagent", {
    TypeName: "research",
    Role: "Codebase Researcher",
    Model: "inherit",
    Prompt: "Inspect supervisor permissions",
  });
  const desc = describeToolCall(msg);
  assert.equal(desc.category, "delegate");
  assert.equal(desc.verb, "派发子智能体");
  assert.equal(desc.detail, "Codebase Researcher (research) — Inspect supervisor permissions");
  assert.doesNotMatch(desc.detail, /inherit/i);
});

test("describeToolCall handles prefixed, space-separated, and Claude Task subagent calls", () => {
  const prefixed = describeToolCall(
    makeToolMsg("Invoke invoke_subagent", { TypeName: "self", Role: "Backend Fixer" })
  );
  assert.equal(prefixed.category, "delegate");
  assert.equal(prefixed.verb, "派发子智能体");
  assert.equal(prefixed.detail, "Backend Fixer (self)");

  const spaced = describeToolCall(
    makeToolMsg("invoke subagent", { TypeName: "browser", Role: "UI/UX Tester" })
  );
  assert.equal(spaced.category, "delegate");
  assert.equal(spaced.verb, "派发子智能体");
  assert.equal(spaced.detail, "UI/UX Tester (browser)");

  const claudeTask = describeToolCall(
    makeToolMsg("Task", {
      subagent_type: "Explore",
      description: "Search auth flow",
      prompt: "Find token refresh logic in web/src",
    })
  );
  assert.equal(claudeTask.category, "delegate");
  assert.equal(claudeTask.verb, "派发子智能体");
  assert.equal(claudeTask.detail, "Search auth flow (Explore) — Find token refresh logic in web/src");
});

test("describeToolCall humanizes define_subagent, manage_subagents, send_message and swarm", () => {
  const def = describeToolCall(
    makeToolMsg("define_subagent", {
      Name: "qa-auditor",
      Description: "Audit layout contrast and responsive breakpoints",
    })
  );
  assert.equal(def.category, "delegate");
  assert.equal(def.verb, "定义子智能体");
  assert.equal(def.detail, "qa-auditor — Audit layout contrast and responsive breakpoints");

  const list = describeToolCall(makeToolMsg("manage_subagents", { Action: "list" }));
  assert.equal(list.category, "delegate");
  assert.equal(list.verb, "管理子智能体");
  assert.equal(list.detail, "查看运行中子智能体");

  const kill = describeToolCall(
    makeToolMsg("manage_subagents", { Action: "kill", ConversationIds: ["c1", "c2"] })
  );
  assert.equal(kill.verb, "管理子智能体");
  assert.equal(kill.detail, "终止 2 个子智能体");

  const killAll = describeToolCall(makeToolMsg("manage_subagents", { Action: "kill_all" }));
  assert.equal(killAll.verb, "管理子智能体");
  assert.equal(killAll.detail, "终止全部子智能体");

  const msgSub = describeToolCall(
    makeToolMsg("send_message", {
      Recipient: "3a253f13-db02-4a2f-8997-240c43895776",
      Message: "Please also capture light mode header",
    })
  );
  assert.equal(msgSub.category, "delegate");
  assert.equal(msgSub.verb, "子智能体通信");
  assert.equal(msgSub.detail, "→ 3a253f13 · Please also capture light mode header");

  const swarmAdd = describeToolCall(
    makeToolMsg("swarm", { action: "add", name: "worker-css", brief: "Split daily.css modules" })
  );
  assert.equal(swarmAdd.category, "delegate");
  assert.equal(swarmAdd.verb, "派发蜂群成员");
  assert.equal(swarmAdd.detail, "worker-css — Split daily.css modules");
});

test("buildActionSummary summarizes invoke_subagent as 委派了子智能体", () => {
  const items = [
    makeToolMsg("invoke_subagent", {
      TypeName: "browser",
      Role: "Visual QA Tester",
      Prompt: "Check screenshots",
    }),
  ];
  assert.equal(buildActionSummary(items), "委派了子智能体");
});

test("formatPermissionNotificationLabel and target preview humanize subagent permission payloads", () => {
  const label = formatPermissionNotificationLabel({
    tool_title: "invoke_subagent",
    target_preview: "Visual QA Tester (browser)",
    raw_input: {
      TypeName: "browser",
      Role: "Visual QA Tester",
      Prompt: "Check home page",
    },
  });
  assert.equal(label, "派发子智能体 · Visual QA Tester (browser)");

  const fallbackLabel = formatPermissionNotificationLabel({
    tool_title: "invoke_subagent",
    raw_input: { TypeName: "research", Role: "Repo Scanner" },
  });
  assert.equal(fallbackLabel, "派发子智能体 · Repo Scanner (research)");

  assert.equal(
    formatSubagentTargetPreview("manage_subagents", { Action: "list" }, false),
    "查看运行中子智能体"
  );
  assert.equal(
    formatSubagentTargetPreview("manage_subagents", { Action: "list" }, true),
    "List active subagents"
  );
});

test("describeToolCall prefers toolSummary for execute commands while preserving fullCommand", () => {
  const msg = makeToolMsg(
    "python scripts/route.py",
    {
      CommandLine: "python scripts/route.py",
      toolSummary: "执行四层自动布线与铺铜",
    },
    "execute"
  );
  const desc = describeToolCall(msg);
  assert.equal(desc.category, "cmd");
  assert.equal(desc.verb, "运行命令");
  assert.equal(desc.detail, "执行四层自动布线与铺铜");
  assert.equal(desc.fullCommand, "python scripts/route.py");
});

test("resolveLiveTurnStatus prioritizes stopping, permissions, bg tasks, inflight tools, thought, and idle", () => {
  assert.deepEqual(
    resolveLiveTurnStatus({
      stopping: true,
      permissions: [{ tool_title: "run_command" }],
      runningBgTasks: [{ task_id: "bg_1", title: "Build", status: "running" }],
    }),
    { label: "正在停止…", tone: "warn" }
  );

  assert.equal(
    resolveLiveTurnStatus({
      permissions: [{ tool_title: "run_command" }],
      runningBgTasks: [{ task_id: "bg_1", title: "Build", status: "running" }],
    }).label,
    "等待授权审批 · run_command"
  );

  const bgActive = resolveLiveTurnStatus({
    runningBgTasks: [{ task_id: "acp_1", title: "四层自动布线", status: "running" }],
    isStreamIdle: false,
  });
  assert.equal(bgActive.label, "正在生成 · 后台运行：四层自动布线");
  assert.equal(bgActive.bgTaskId, "acp_1");

  const bgIdle = resolveLiveTurnStatus({
    runningBgTasks: [{ task_id: "acp_1", title: "四层自动布线", status: "running" }],
    isStreamIdle: true,
  });
  assert.equal(bgIdle.label, "等待后台任务 · 四层自动布线");
  assert.equal(bgIdle.tone, "waiting");
  assert.equal(bgIdle.bgTaskId, "acp_1");

  const multiBgIdle = resolveLiveTurnStatus({
    runningBgTasks: [
      { task_id: "acp_1", title: "四层自动布线", status: "running" },
      { task_id: "acp_2", title: "定时等待 (60s)", status: "running" },
    ],
    isStreamIdle: true,
  });
  assert.equal(multiBgIdle.label, "等待 2 个后台任务 · 四层自动布线");

  const inflight = resolveLiveTurnStatus({
    inflightTools: [
      makeToolMsg(
        "python scripts/route.py",
        { CommandLine: "python scripts/route.py", toolSummary: "执行自动布线" },
        "execute"
      ),
    ],
    isStreamIdle: true,
  });
  assert.equal(inflight.label, "等待工具完成 · 运行命令 · 执行自动布线");
  assert.equal(inflight.tone, "waiting");

  assert.deepEqual(resolveLiveTurnStatus({ thoughtBuf: "Thinking..." }), {
    label: "正在思考…",
    tone: "active",
  });

  assert.deepEqual(resolveLiveTurnStatus({ isStreamIdle: false }), {
    label: "正在生成…",
    tone: "active",
  });

  assert.deepEqual(resolveLiveTurnStatus({ isStreamIdle: true }), {
    label: "等待模型响应…",
    tone: "waiting",
  });
});
