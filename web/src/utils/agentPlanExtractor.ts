import type { SupervisorMessage } from "../types";

export type AgentPlanStepStatus = "done" | "in_progress" | "pending" | "failed" | "skipped";

export interface AgentPlanStep {
  title: string;
  status: AgentPlanStepStatus;
}

export interface ExtractedAgentPlan {
  steps: AgentPlanStep[];
  doneCount: number;
  totalCount: number;
  activeStep: AgentPlanStep | null;
  focusText: string;
  allDone: boolean;
}

const PLAN_TOOL_NAMES = new Set([
  "plan_update",
  "update_steps",
  "todo_write",
  "todowrite",
  "write_todos",
  "update_plan",
]);

const FOCUS_TOOL_NAMES = new Set(["update_focus"]);

function normalizeToolTitleKey(rawTitle?: string | null): string {
  const s = String(rawTitle || "")
    .trim()
    .replace(/^run\s+/i, "")
    .replace(/^mcp__[a-z0-9_-]+__/i, "")
    .trim()
    .toLowerCase();
  return s;
}

function normalizeStepStatus(raw: unknown): AgentPlanStepStatus {
  const s = String(raw || "pending").trim().toLowerCase();
  if (s === "completed" || s === "done" || s === "succeeded" || s === "finished") return "done";
  if (s === "in_progress" || s === "in-progress" || s === "running" || s === "active" || s === "working") {
    return "in_progress";
  }
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled") return "skipped";
  return "pending";
}

function parseRawStepsArray(rawInput: any): AgentPlanStep[] | null {
  let obj = rawInput;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;

  const list =
    (Array.isArray(obj.entries) && obj.entries) ||
    (Array.isArray(obj.steps) && obj.steps) ||
    (Array.isArray(obj.todos) && obj.todos) ||
    (Array.isArray(obj.plan) && obj.plan) ||
    null;
  if (!list) return null;

  const out: AgentPlanStep[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const title = String(
      item.title ?? item.content ?? item.step ?? item.text ?? item.description ?? ""
    ).trim();
    if (!title) continue;
    out.push({
      title,
      status: normalizeStepStatus(item.status),
    });
  }
  return out.length > 0 ? out : null;
}

export function isPlanOrFocusToolMessage(msg: SupervisorMessage): boolean {
  if (msg.role !== "tool" && msg.kind !== "tool_call") return false;
  const tc = msg.toolCall;
  if (!tc) return false;
  if (tc.kind === "plan") return true;
  const key = normalizeToolTitleKey(tc.title);
  return PLAN_TOOL_NAMES.has(key) || FOCUS_TOOL_NAMES.has(key);
}

/**
 * Extracts the latest step checklist & focus phrase from a turn's (or session's) trace messages.
 * Supports ACP v1 `plan` notifications, Antigravity `update_steps` / `update_focus`,
 * DSH / Claude Code / OpenCode `todo_write` / `TodoWrite` / `write_todos`, and Codex `update_plan`.
 */
export function extractAgentPlanFromMessages(
  items: ReadonlyArray<SupervisorMessage>
): ExtractedAgentPlan | null {
  let latestSteps: AgentPlanStep[] | null = null;
  let latestFocus = "";

  for (const m of items) {
    if (m.role !== "tool" && m.kind !== "tool_call") continue;
    const tc = m.toolCall;
    if (!tc) continue;
    const key = normalizeToolTitleKey(tc.title);
    const rawIn = tc.raw_input;

    if (tc.kind === "plan" || PLAN_TOOL_NAMES.has(key) || parseRawStepsArray(rawIn)) {
      const parsedSteps = parseRawStepsArray(rawIn);
      if (parsedSteps && parsedSteps.length > 0) {
        latestSteps = parsedSteps;
      }
      if (rawIn && typeof rawIn === "object" && typeof (rawIn as any).focus === "string") {
        const f = String((rawIn as any).focus).trim();
        if (f) latestFocus = f;
      }
    } else if (FOCUS_TOOL_NAMES.has(key)) {
      let obj = rawIn;
      if (typeof obj === "string") {
        try {
          obj = JSON.parse(obj);
        } catch {
          obj = null;
        }
      }
      if (obj && typeof obj === "object" && typeof (obj as any).focus === "string") {
        const f = String((obj as any).focus).trim();
        if (f) latestFocus = f;
      }
    }
  }

  if (!latestSteps || latestSteps.length === 0) {
    return null;
  }

  let doneCount = 0;
  let activeStep: AgentPlanStep | null = null;
  for (const st of latestSteps) {
    if (st.status === "done" || st.status === "skipped") {
      doneCount += 1;
    } else if (!activeStep && st.status === "in_progress") {
      activeStep = st;
    }
  }

  const totalCount = latestSteps.length;
  return {
    steps: latestSteps,
    doneCount,
    totalCount,
    activeStep,
    focusText: latestFocus,
    allDone: totalCount > 0 && doneCount >= totalCount,
  };
}

/**
 * Extracts the active or most recent turn's plan across all messages in a conversation thread
 * for the top-right floating plan card mode.
 */
export function extractLatestTurnPlan(
  messages: ReadonlyArray<SupervisorMessage>
): ExtractedAgentPlan | null {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const currentTurnSlice = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages;
  const fromCurrent = extractAgentPlanFromMessages(currentTurnSlice);
  if (fromCurrent) return fromCurrent;
  // Fall back to most recent plan earlier in the session if the latest user turn hasn't re-planned
  return extractAgentPlanFromMessages(messages);
}
