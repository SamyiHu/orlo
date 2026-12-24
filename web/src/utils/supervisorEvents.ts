import type { SupervisorMessage } from "../types";

export interface RawSupervisorEvent {
  seq?: number;
  kind?: string;
  step_id?: string | null;
  payload?: Record<string, any>;
  created_at?: string;
}

export interface TrackerAction {
  action: "open_gate" | "rerun_from_step" | "open_node_terminal" | string;
  step_id?: string;
  label?: string;
  note?: string;
}

export function rawEventToMessage(ev: RawSupervisorEvent): SupervisorMessage | null {
  const kind = String(ev.kind || "");
  const payload = ev.payload || {};
  if (kind === "user_message") {
    return {
      id: ev.seq,
      role: "user",
      kind: "text",
      content: String(payload.text || ""),
      created_at: ev.created_at,
      attachments: Array.isArray(payload.attachments) && payload.attachments.length > 0
        ? payload.attachments
        : undefined,
    };
  }
  if (kind === "assistant_message") {
    return {
      id: ev.seq,
      role: "assistant",
      kind: "text",
      content: String(payload.text || ""),
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "assistant_thought") {
    return {
      id: ev.seq,
      role: "thought",
      kind: "thought",
      content: String(payload.text || ""),
      created_at: ev.created_at,
    };
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    const tcId = String(payload.tool_call_id || ev.seq || "tc");
    const title = String(payload.title || payload.tool_call_id || "tool");
    const status = String(payload.status || (kind === "tool_call" ? "in_progress" : "completed"));
    return {
      id: ev.seq,
      role: "tool",
      kind: "tool_call",
      content: `${title} (${status})`,
      created_at: ev.created_at,
      toolCall: {
        tool_call_id: tcId,
        title,
        kind: payload.kind ? String(payload.kind) : undefined,
        status,
        raw_input: payload.raw_input,
        result_text: payload.result_text ? String(payload.result_text) : undefined,
      },
    };
  }
  if (kind === "provider_switched") {
    const fromPid = String(payload.from_provider || "旧引擎");
    const toPid = String(payload.to_provider || "新引擎");
    const turns = Number(payload.handoff_turns || 0);
    const omitted = Number(payload.omitted_turns || 0);
    const chars = Number(payload.handoff_chars || 0);
    const ctxSummary =
      turns > 0
        ? `已移交 ${turns} 轮脱敏上下文${omitted > 0 ? `（省略更早 ${omitted} 条）` : ""}${chars > 0 ? ` · ${chars} 字符` : ""}`
        : "已在新引擎建立空上下文会话";
    return {
      id: ev.seq,
      role: "system",
      kind: "provider_switched",
      content: `引擎切换：${fromPid} → ${toPid} · ${ctxSummary}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "worktree_switched") {
    const toWt = payload.to_worktree ? String(payload.to_worktree) : "";
    const createdBr = payload.created_branch ? String(payload.created_branch) : "";
    const wtTail = toWt.replace(/\\/g, "/").split("/").filter(Boolean).pop() || toWt;
    const targetLabel = createdBr
      ? `Worktree (${createdBr})`
      : toWt
        ? `Worktree (${wtTail})`
        : "项目主目录";
    const turns = Number(payload.handoff_turns || 0);
    const ctxSummary = turns > 0 ? ` · 已保留 ${turns} 轮脱敏上下文` : "";
    return {
      id: ev.seq,
      role: "system",
      kind: "worktree_switched",
      content: `工作区切换 → ${targetLabel}${ctxSummary}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "permission_decision" && payload.actor === "storm_circuit_breaker") {
    const title = String(payload.tool_title || "工具调用");
    return {
      id: ev.seq,
      role: "system",
      kind: "storm_breaker",
      content: `权限防风暴熔断：连续拒绝「${title}」已达上限，本回合自动拦截后续重复弹窗`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "workflow_milestone") {
    const wfId = String(payload.workflow_id || "workflow");
    const rid = String(payload.run_id || "");
    const st = String(payload.status || "");
    const step = payload.step_id ? ` · ${String(payload.step_id)}` : "";
    const sum = payload.summary ? ` — ${String(payload.summary)}` : "";
    return {
      id: ev.seq,
      role: "system",
      kind: "workflow_milestone",
      content: `工作流进度 · ${wfId} (${rid}) → ${st}${step}${sum}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "error") {
    return {
      id: ev.seq,
      role: "assistant",
      kind: "error",
      content: `错误：${payload.error || "未知异常"}`,
      created_at: ev.created_at,
    };
  }
  return null;
}

export function mergeSupervisorMessage(
  prev: SupervisorMessage[],
  next: SupervisorMessage
): SupervisorMessage[] {
  if (next.role === "tool" && next.toolCall?.tool_call_id) {
    const tcId = next.toolCall.tool_call_id;
    const idx = prev.findIndex((m) => m.role === "tool" && m.toolCall?.tool_call_id === tcId);
    if (idx >= 0) {
      const existing = prev[idx];
      const merged: SupervisorMessage = {
        ...existing,
        content: next.content || existing.content,
        toolCall: {
          ...existing.toolCall!,
          ...next.toolCall,
          raw_input: next.toolCall.raw_input !== undefined ? next.toolCall.raw_input : existing.toolCall?.raw_input,
          result_text: next.toolCall.result_text || existing.toolCall?.result_text,
        },
      };
      const copy = [...prev];
      copy[idx] = merged;
      return copy;
    }
  }
  return [...prev, next];
}

export function eventsToMessages(events: RawSupervisorEvent[] | undefined): SupervisorMessage[] {
  if (!Array.isArray(events)) return [];
  let out: SupervisorMessage[] = [];
  for (const ev of events) {
    const m = rawEventToMessage(ev);
    if (m && (m.content || (m.attachments && m.attachments.length > 0))) out = mergeSupervisorMessage(out, m);
  }
  return out;
}

export function extractParamPatch(text: string): Record<string, unknown> | null {
  const m = text.match(/```wf_param_patch\s*(\{[\s\S]*?\})\s*```/i);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1]);
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    return null;
  }
}

export function extractTrackerAction(text: string): TrackerAction | null {
  const m = text.match(/```wf_tracker_action\s*(\{[\s\S]*?\})\s*```/i);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1]);
    return obj && typeof obj === "object" && obj.action ? (obj as TrackerAction) : null;
  } catch {
    return null;
  }
}

export function stripSpecialFences(text: string): string {
  return text
    .replace(/```wf_tracker_action[\s\S]*?```/gi, "")
    .trim();
}
