import type { SupervisorMessage } from "../types";

export function shortPath(p: string): string {
  const clean = p.replace(/\\/g, "/").trim();
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return parts.slice(-2).join("/");
}

export function extractRawInputObj(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

export interface DescribedTool {
  category: "cmd" | "read" | "edit" | "search" | "mcp" | "delegate" | "other";
  verb: string;
  detail: string;
  fullCommand?: string;
}

export type SubagentToolKind = "invoke" | "define" | "manage" | "send_message";

function firstLine(v: unknown, maxLen = 78): string {
  if (typeof v !== "string") return "";
  const line = v.replace(/\s+/g, " ").trim();
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function pickStr(obj: Record<string, any> | null, keys: string[]): string {
  if (!obj) return "";
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/**
 * Strips common ACP/MCP verb prefixes such as "MCP Tool ", "Run ", "Call ", "Invoke ", "Use ".
 * Preserves space-separated "invoke subagent" so it is not truncated to bare "subagent".
 */
export function stripToolVerbPrefix(rawTitle: string): string {
  let cur = rawTitle.trim();
  while (cur) {
    const low = cur.toLowerCase();
    if (low === "invoke subagent") break;
    let next: string | null = null;
    if (low.startsWith("mcp tool ")) {
      next = cur.slice("mcp tool ".length).trim();
    } else if (low.startsWith("mcp tool:")) {
      next = cur.slice("mcp tool:".length).trim();
    } else {
      const m = cur.match(/^(run|call|invoke|use)\s+(.+)$/i);
      if (m) next = m[2].trim();
    }
    if (next && next.length < cur.length) {
      cur = next;
    } else {
      break;
    }
  }
  return cur;
}

export function classifySubagentTool(
  rawTitle: string,
  obj: Record<string, any> | null
): SubagentToolKind | null {
  const rawLower = rawTitle.trim().toLowerCase();
  const bareLower = stripToolVerbPrefix(rawTitle).toLowerCase();

  if (
    bareLower === "invoke_subagent" ||
    rawLower === "invoke subagent" ||
    rawLower.endsWith(" invoke subagent") ||
    bareLower === "dispatch_agent" ||
    bareLower === "spawn_agent" ||
    ((bareLower === "task" || bareLower === "agent") &&
      Boolean(obj && (obj.subagent_type || obj.TypeName || obj.type_name)))
  ) {
    return "invoke";
  }

  if (bareLower === "define_subagent" || rawLower === "define subagent") {
    return "define";
  }

  if (bareLower === "manage_subagents" || rawLower === "manage subagents") {
    return "manage";
  }

  if (
    bareLower === "send_message" &&
    !rawLower.startsWith("mcp__") &&
    Boolean(obj && (obj.Recipient || obj.recipient || obj.Message || obj.message))
  ) {
    return "send_message";
  }

  return null;
}

export function formatSubagentWho(obj: Record<string, any> | null): string {
  const role = pickStr(obj, ["Role", "role", "description"]);
  const typeName = pickStr(obj, ["TypeName", "type_name", "typeName", "subagent_type"]);
  const modelRaw = pickStr(obj, ["Model", "model"]);
  const model = modelRaw && modelRaw.toLowerCase() !== "inherit" ? modelRaw : "";

  let who = "";
  if (role && typeName && role.toLowerCase() !== typeName.toLowerCase()) {
    who = `${role} (${typeName})`;
  } else {
    who = role || typeName;
  }

  if (model) {
    who = who ? `${who} · ${model}` : model;
  }
  return who;
}

export function formatManageSubagentsAction(
  obj: Record<string, any> | null,
  isEn = false
): string {
  const act = pickStr(obj, ["Action", "action"]).toLowerCase();
  const ids = Array.isArray(obj?.ConversationIds)
    ? obj.ConversationIds
    : Array.isArray(obj?.conversation_ids)
      ? obj.conversation_ids
      : [];
  if (act === "list") return isEn ? "List active subagents" : "查看运行中子智能体";
  if (act === "kill_all") return isEn ? "Terminate all subagents" : "终止全部子智能体";
  if (act === "kill") {
    if (ids.length > 0) {
      return isEn ? `Terminate ${ids.length} subagent(s)` : `终止 ${ids.length} 个子智能体`;
    }
    return isEn ? "Terminate subagent" : "终止指定子智能体";
  }
  return act;
}

export function formatSubagentTargetPreview(
  rawTitle: string,
  rawInput: unknown,
  isEn = false
): string {
  const obj = extractRawInputObj(rawInput);
  const kind = classifySubagentTool(rawTitle, obj);
  if (!kind) return "";

  if (kind === "invoke") {
    return formatSubagentWho(obj) || (isEn ? "Launch Subagent" : "派发子智能体");
  }
  if (kind === "define") {
    return pickStr(obj, ["Name", "name"]) || (isEn ? "Define Subagent" : "定义子智能体");
  }
  if (kind === "manage") {
    return formatManageSubagentsAction(obj, isEn) || (isEn ? "Manage Subagents" : "管理子智能体");
  }
  if (kind === "send_message") {
    const recip = pickStr(obj, ["Recipient", "recipient"]);
    if (recip) {
      const shortRecip = recip.length > 12 ? recip.slice(0, 8) : recip;
      return isEn ? `Subagent ${shortRecip}` : `子智能体 ${shortRecip}`;
    }
    return isEn ? "Subagent Message" : "子智能体通信";
  }
  return "";
}

export function describeToolCall(msg: SupervisorMessage, isEn = false): DescribedTool {
  const tc = msg.toolCall;
  const rawTitle = String(tc?.title || msg.content || "tool").trim();
  const lower = rawTitle.toLowerCase();
  const bare = stripToolVerbPrefix(rawTitle);
  const bareLower = bare.toLowerCase();
  const obj = extractRawInputObj(tc?.raw_input);

  if (lower.includes("orlo_batch_search")) {
    const queries = Array.isArray(obj?.queries) ? obj.queries : [];
    const cnt = queries.length;
    const firstPat = cnt > 0 ? firstLine(queries[0]?.pattern, 44) : "";
    const detail =
      cnt > 1
        ? isEn
          ? `${cnt} queries${firstPat ? ` (${firstPat}, ...)` : ""}`
          : `${cnt} 项查询${firstPat ? `（${firstPat} 等）` : ""}`
        : firstPat;
    return { category: "search", verb: isEn ? "Batch Search" : "批量检索", detail };
  }

  if (lower.includes("orlo_batch_read")) {
    const list = Array.isArray(obj?.files)
      ? obj.files
      : Array.isArray(obj?.paths)
        ? obj.paths
        : [];
    const cnt = list.length;
    const firstItem = list[0];
    const firstPath =
      typeof firstItem === "string"
        ? shortPath(firstItem)
        : typeof firstItem?.path === "string"
          ? shortPath(firstItem.path)
          : "";
    const detail =
      cnt > 1
        ? isEn
          ? `${cnt} files${firstPath ? ` (${firstPath}, ...)` : ""}`
          : `${cnt} 个文件${firstPath ? `（${firstPath} 等）` : ""}`
        : firstPath;
    return {
      category: "read",
      verb: obj?.outline ? (isEn ? "Batch Outline" : "批量大纲") : isEn ? "Batch Read" : "批量读取",
      detail,
    };
  }

  if (lower.includes("orlo_batch_edit")) {
    const edits = Array.isArray(obj?.edits) ? obj.edits : [];
    const cnt = edits.length;
    const firstPath =
      cnt > 0 && typeof edits[0]?.path === "string" ? shortPath(edits[0].path) : "";
    const detail =
      cnt > 1
        ? isEn
          ? `${cnt} files${firstPath ? ` (${firstPath}, ...)` : ""}`
          : `${cnt} 个文件${firstPath ? `（${firstPath} 等）` : ""}`
        : firstPath;
    return { category: "edit", verb: isEn ? "Batch Edit" : "批量编辑", detail };
  }

  if (lower.includes("orlo_run_checks")) {
    const commands = Array.isArray(obj?.commands) ? obj.commands : [];
    const cnt = commands.length;
    const firstName =
      cnt > 0 ? firstLine(commands[0]?.name || commands[0]?.command, 44) : "";
    const detail =
      cnt > 1
        ? isEn
          ? `${cnt} checks${firstName ? ` (${firstName}, ...)` : ""}`
          : `${cnt} 条检查${firstName ? `（${firstName} 等）` : ""}`
        : firstName;
    return { category: "cmd", verb: isEn ? "Run Checks" : "并发检查", detail };
  }

  if (
    tc?.kind === "delegation" ||
    lower.includes("orlo_acp_delegate") ||
    lower.includes("orlo_acp_fanout")
  ) {
    const role = typeof obj?.role === "string" && obj.role.trim() ? obj.role.trim() : "";
    const pid =
      typeof obj?.provider_id === "string" && obj.provider_id.trim()
        ? obj.provider_id.trim().replace(/-acp$/i, "")
        : "";
    const model = typeof obj?.model === "string" && obj.model.trim() ? obj.model.trim() : "";
    const who = [role, model || pid].filter(Boolean).join(" · ");
    const promptPreview = firstLine(obj?.prompt_preview || obj?.prompt, 64);
    const detail = who ? `${who}${promptPreview ? ` — ${promptPreview}` : ""}` : promptPreview || rawTitle;
    return {
      category: "delegate",
      verb: isEn ? "Delegate Sub-ACP" : "委派子 ACP",
      detail,
    };
  }

  const subagentKind = classifySubagentTool(rawTitle, obj);
  if (subagentKind === "invoke") {
    const who = formatSubagentWho(obj);
    const promptPreview = firstLine(obj?.Prompt || obj?.prompt || obj?.prompt_preview, 60);
    const detail = who ? (promptPreview ? `${who} — ${promptPreview}` : who) : promptPreview;
    return {
      category: "delegate",
      verb: isEn ? "Launch Subagent" : "派发子智能体",
      detail,
    };
  }

  if (subagentKind === "define") {
    const name = firstLine(obj?.Name || obj?.name, 36);
    const desc = firstLine(obj?.Description || obj?.description, 56);
    const detail = [name, desc].filter(Boolean).join(" — ");
    return {
      category: "delegate",
      verb: isEn ? "Define Subagent" : "定义子智能体",
      detail,
    };
  }

  if (subagentKind === "manage") {
    return {
      category: "delegate",
      verb: isEn ? "Manage Subagents" : "管理子智能体",
      detail: formatManageSubagentsAction(obj, isEn),
    };
  }

  if (subagentKind === "send_message") {
    const recipient = pickStr(obj, ["Recipient", "recipient"]);
    const shortRecip = recipient.length > 12 ? recipient.slice(0, 8) : recipient;
    const msgPreview = firstLine(obj?.Message || obj?.message, 56);
    const detail = [shortRecip ? `→ ${shortRecip}` : "", msgPreview].filter(Boolean).join(" · ");
    return {
      category: "delegate",
      verb: isEn ? "Message Subagent" : "子智能体通信",
      detail,
    };
  }

  if (bareLower === "swarm" && Boolean(obj && (obj.action || obj.Action))) {
    const act = pickStr(obj, ["action", "Action"]).toLowerCase();
    const verb =
      act === "add"
        ? isEn
          ? "Spawn Swarm Worker"
          : "派发蜂群成员"
        : act === "status"
          ? isEn
            ? "Check Swarm Status"
            : "查看蜂群状态"
          : act === "kill"
            ? isEn
              ? "Terminate Swarm Worker"
              : "结束蜂群成员"
            : act === "title"
              ? isEn
                ? "Title Swarm"
                : "命名蜂群"
              : isEn
                ? "Swarm Action"
                : "协同蜂群";
    const name = firstLine(obj?.name, 28);
    const brief = firstLine(obj?.brief || obj?.title, 54);
    const detail = [name, brief].filter(Boolean).join(" — ");
    return {
      category: "delegate",
      verb,
      detail,
    };
  }

  if (bareLower === "update_focus") {
    return {
      category: "other",
      verb: isEn ? "Update Focus" : "更新进度焦点",
      detail: firstLine(obj?.focus, 64),
    };
  }

  if (bareLower === "update_steps") {
    const stepsCount = Array.isArray(obj?.steps) ? obj.steps.length : 0;
    return {
      category: "other",
      verb: isEn ? "Update Steps" : "更新任务步骤",
      detail: stepsCount > 0 ? (isEn ? `${stepsCount} steps` : `${stepsCount} 项步骤`) : "",
    };
  }

  if (bareLower === "manage_task") {
    return {
      category: "cmd",
      verb: isEn ? "Manage Background Task" : "管理后台任务",
      detail: firstLine(obj?.Action || obj?.action, 32),
    };
  }

  const tcKind = String(tc?.kind || "").trim().toLowerCase();
  const looksLikeShellCmd =
    tcKind === "execute" ||
    lower === "pwsh" ||
    lower === "powershell" ||
    lower === "bash" ||
    lower === "sh" ||
    lower === "cmd" ||
    lower === "shell" ||
    lower.includes("run_command") ||
    lower.includes("execute_bash") ||
    lower.includes("terminal") ||
    /^(python3?|py|node|npm|npx|pnpm|yarn|cargo|rustc|git|pwsh|powershell|bash|sh|cmd|rg|curl|uv|pip|pytest|make|cmake)(\.exe)?\s+/i.test(
      rawTitle
    );

  if (looksLikeShellCmd) {
    const rawCmd =
      (typeof obj?.command === "string" && obj.command) ||
      (typeof obj?.CommandLine === "string" && obj.CommandLine) ||
      (typeof obj?.cmd === "string" && obj.cmd) ||
      (typeof tc?.raw_input === "string" && tc.raw_input.trim() ? tc.raw_input : "") ||
      rawTitle;
    const rawCmdFirst = firstLine(rawCmd, 92);
    const summary =
      firstLine(obj?.toolSummary, 92) ||
      firstLine(obj?.description, 92) ||
      firstLine(obj?.explanation, 92) ||
      rawCmdFirst;
    const needsExpand =
      Boolean(rawCmd) &&
      (rawCmd.length > 76 || rawCmd.includes("\n") || summary !== rawCmdFirst);
    return {
      category: "cmd",
      verb: isEn ? "Run Command" : "运行命令",
      detail: summary,
      fullCommand: needsExpand ? rawCmd : undefined,
    };
  }

  const filePrefixMatch = rawTitle.match(/^file\s+(.+)$/i);
  if (
    filePrefixMatch ||
    tcKind === "read" ||
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower.includes("read_file") ||
    lower.includes("view_file")
  ) {
    const rawP =
      obj?.path ||
      obj?.file_path ||
      obj?.filePath ||
      obj?.AbsolutePath ||
      obj?.target ||
      (filePrefixMatch ? filePrefixMatch[1].replace(/^\/([A-Za-z]:\/)/, "$1") : "");
    const pStr = typeof rawP === "string" ? rawP.trim() : "";
    const detail = pStr ? shortPath(pStr) : "";
    return {
      category: "read",
      verb: isEn ? "Read File" : "读取文件",
      detail,
      fullCommand: pStr && pStr !== detail ? pStr : undefined,
    };
  }

  if (
    tcKind === "edit" ||
    tcKind === "write" ||
    lower === "edit" ||
    lower === "write" ||
    lower.includes("write_to_file") ||
    lower.includes("replace_file") ||
    lower.includes("edit_file")
  ) {
    const p = obj?.path || obj?.file_path || obj?.TargetFile || obj?.filePath;
    const pStr = typeof p === "string" ? p.trim() : "";
    const detail = pStr ? shortPath(pStr) : "";
    return {
      category: "edit",
      verb: isEn ? "Edit File" : "编辑文件",
      detail,
      fullCommand: pStr && pStr !== detail ? pStr : undefined,
    };
  }

  if (
    tcKind === "search" ||
    lower === "glob" ||
    lower === "grep" ||
    lower === "find" ||
    lower.includes("search") ||
    lower.includes("list_dir") ||
    lower.includes("find_by_name")
  ) {
    const q = obj?.pattern || obj?.query || obj?.Query || obj?.Pattern || obj?.path || obj?.DirectoryPath;
    const detail = typeof q === "string" ? firstLine(q, 64) : "";
    return { category: "search", verb: isEn ? "Search Files" : "检索文件", detail };
  }

  if (lower.startsWith("mcp__")) {
    const parts = rawTitle.split("__").filter(Boolean);
    const toolName = parts.length >= 3 ? parts.slice(2).join("_") : rawTitle;
    const detail =
      firstLine(obj?.query) ||
      firstLine(obj?.workflow_id) ||
      firstLine(obj?.path) ||
      firstLine(obj?.name) ||
      "";
    return { category: "mcp", verb: toolName, detail };
  }

  const fallbackDetail = obj
    ? firstLine(Object.values(obj).find((v) => typeof v === "string" && v.trim().length > 0))
    : typeof tc?.raw_input === "string"
      ? firstLine(tc.raw_input)
      : "";
  const clippedVerb = firstLine(rawTitle, 44);
  const fullFromTitle = rawTitle.length > 44 || rawTitle.includes("\n") ? rawTitle : undefined;
  return {
    category: "other",
    verb: clippedVerb,
    detail: fallbackDetail && fallbackDetail !== clippedVerb ? fallbackDetail : "",
    fullCommand: fullFromTitle,
  };
}

export function buildActionSummary(items: SupervisorMessage[], isEn = false): string {
  const cats = new Set<DescribedTool["category"]>();
  for (const m of items) {
    if (m.role === "tool" || m.kind === "tool_call") {
      cats.add(describeToolCall(m, isEn).category);
    }
  }
  if (cats.size === 0) return isEn ? "Analysis complete" : "已完成分析";
  const phrases: string[] = [];
  if (cats.has("search")) phrases.push(isEn ? "searched files" : "检索了文件");
  if (cats.has("read")) phrases.push(isEn ? "read files" : "读取了文件");
  if (cats.has("cmd")) phrases.push(isEn ? "ran commands" : "执行了命令");
  if (cats.has("edit")) phrases.push(isEn ? "edited files" : "修改了文件");
  if (cats.has("delegate")) phrases.push(isEn ? "delegated subagents" : "委派了子智能体");
  if (cats.has("mcp") || cats.has("other")) phrases.push(isEn ? "called tools" : "调用了工具");
  if (isEn) {
    const joined =
      phrases.length === 1
        ? phrases[0]
        : phrases.length === 2
          ? `${phrases[0]} and ${phrases[1]}`
          : `${phrases.slice(0, -1).join(", ")}, and ${phrases[phrases.length - 1]}`;
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  }
  if (phrases.length === 1) return phrases[0];
  if (phrases.length === 2) return `${phrases[0]}并${phrases[1]}`;
  return `${phrases.slice(0, -1).join("、")}并${phrases[phrases.length - 1]}`;
}

export interface PermissionNotificationLike {
  tool_title?: string | null;
  title?: string | null;
  tool_kind?: string | null;
  kind?: string | null;
  target_preview?: string | null;
  raw_input?: unknown;
}

export function formatPermissionNotificationLabel(
  permLike: PermissionNotificationLike,
  isEn = false
): string {
  const rawTitle = String(permLike.tool_title || permLike.title || "").trim();
  const lower = rawTitle.toLowerCase();
  const bareLower = stripToolVerbPrefix(rawTitle).toLowerCase();
  const obj = extractRawInputObj(permLike.raw_input);
  const targetPreview = typeof permLike.target_preview === "string" ? permLike.target_preview.trim() : "";

  const subKind = classifySubagentTool(rawTitle, obj);
  if (subKind === "invoke") {
    const target = targetPreview || formatSubagentWho(obj);
    const label = isEn ? "Launch Subagent" : "派发子智能体";
    return target && target !== "派发子智能体" && target !== "Launch Subagent" ? `${label} · ${target}` : label;
  }
  if (subKind === "define") {
    const target = targetPreview || pickStr(obj, ["Name", "name"]);
    const label = isEn ? "Define Subagent" : "定义子智能体";
    return target && target !== "定义子智能体" && target !== "Define Subagent" ? `${label} · ${target}` : label;
  }
  if (subKind === "manage") {
    const target = targetPreview || formatManageSubagentsAction(obj, isEn);
    const label = isEn ? "Manage Subagents" : "管理子智能体";
    return target && target !== "管理子智能体" && target !== "Manage Subagents" ? `${label} · ${target}` : label;
  }
  if (
    subKind === "send_message" ||
    (bareLower === "send_message" && !lower.startsWith("mcp__") && (targetPreview.startsWith("子智能体") || targetPreview.startsWith("Subagent")))
  ) {
    const recip = pickStr(obj, ["Recipient", "recipient"]);
    const fallbackTarget = recip
      ? `${isEn ? "Subagent" : "子智能体"} ${recip.length > 12 ? recip.slice(0, 8) : recip}`
      : "";
    const target = targetPreview || fallbackTarget;
    const label = isEn ? "Message Subagent" : "子智能体通信";
    return target && target !== "子智能体通信" && target !== "Message Subagent" ? `${label} · ${target}` : label;
  }
  if (lower.includes("orlo_acp_delegate") || lower.includes("orlo_acp_fanout")) {
    const role = pickStr(obj, ["role", "Role"]);
    const target = targetPreview || role;
    const label = isEn ? "Delegate Subagent" : "委派子智能体";
    return target ? `${label} · ${target}` : label;
  }

  return rawTitle || String(permLike.tool_kind || permLike.kind || (isEn ? "Sensitive Operation" : "敏感操作"));
}

export interface LiveTurnStatusInput {
  stopping?: boolean;
  permissions?: PermissionNotificationLike[];
  runningBgTasks?: Array<{ task_id: string; title: string; status: string }>;
  inflightTools?: SupervisorMessage[];
  thoughtBuf?: string;
  isStreamIdle?: boolean;
}

export interface LiveTurnStatusResolved {
  label: string;
  tone: "active" | "waiting" | "warn";
  bgTaskId?: string;
}

/**
 * Resolves a concise, single-line live status label to display beside the streaming
 * elapsed timer in AssistantMessageItem so long waits (background commands, timers,
 * tools, permissions, or model wakeups) are always transparent.
 */
export function resolveLiveTurnStatus(
  input: LiveTurnStatusInput,
  isEn = false
): LiveTurnStatusResolved {
  const {
    stopping = false,
    permissions = [],
    runningBgTasks = [],
    inflightTools = [],
    thoughtBuf = "",
    isStreamIdle = false,
  } = input;

  if (stopping) {
    return { label: isEn ? "Stopping…" : "正在停止…", tone: "warn" };
  }

  if (permissions.length > 0) {
    const permLabel = firstLine(formatPermissionNotificationLabel(permissions[0], isEn), 64);
    return {
      label: permLabel
        ? isEn
          ? `Awaiting approval · ${permLabel}`
          : `等待授权审批 · ${permLabel}`
        : isEn
          ? "Awaiting approval…"
          : "等待授权审批…",
      tone: "warn",
    };
  }

  if (runningBgTasks.length > 0) {
    const primary = runningBgTasks[0];
    const taskTitle = firstLine(primary.title, 64) || (isEn ? "Background Task" : "后台任务");
    if (!isStreamIdle) {
      return {
        label: isEn ? `Generating · Running: ${taskTitle}` : `正在生成 · 后台运行：${taskTitle}`,
        tone: "active",
        bgTaskId: primary.task_id,
      };
    }
    return {
      label:
        runningBgTasks.length > 1
          ? isEn
            ? `Waiting for ${runningBgTasks.length} background tasks · ${taskTitle}`
            : `等待 ${runningBgTasks.length} 个后台任务 · ${taskTitle}`
          : isEn
            ? `Waiting for background task · ${taskTitle}`
            : `等待后台任务 · ${taskTitle}`,
      tone: "waiting",
      bgTaskId: primary.task_id,
    };
  }

  if (inflightTools.length > 0) {
    const latestTool = inflightTools[inflightTools.length - 1];
    const desc = describeToolCall(latestTool, isEn);
    const toolLabel = firstLine(
      desc.detail ? `${desc.verb} · ${desc.detail}` : desc.verb,
      68
    );
    return isStreamIdle
      ? { label: isEn ? `Waiting for tool · ${toolLabel}` : `等待工具完成 · ${toolLabel}`, tone: "waiting" }
      : { label: isEn ? `Running · ${toolLabel}` : `正在执行 · ${toolLabel}`, tone: "active" };
  }

  if (thoughtBuf.trim().length > 0) {
    return { label: isEn ? "Thinking…" : "正在思考…", tone: "active" };
  }

  return isStreamIdle
    ? { label: isEn ? "Waiting for model…" : "等待模型响应…", tone: "waiting" }
    : { label: isEn ? "Generating…" : "正在生成…", tone: "active" };
}
