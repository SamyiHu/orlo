import type { SupervisorMessage } from "../types";
import { formatCompactTokens } from "./contextWindow";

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
    const text = String(payload.text || "");
    if (!text.trim()) return null;
    return {
      id: ev.seq,
      role: "assistant",
      kind: "text",
      content: text,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "assistant_thought") {
    const text = String(payload.text || "");
    if (!text.trim()) return null;
    return {
      id: ev.seq,
      role: "thought",
      kind: "thought",
      content: text,
      created_at: ev.created_at,
      started_at:
        typeof payload.started_at === "string" && payload.started_at.trim()
          ? payload.started_at
          : undefined,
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
  if (kind === "session_compacted") {
    const before = Number(payload.before_turns || 0);
    const rawKept = Number(payload.kept_recent_turns || 0);
    const kept = before > 0 ? Math.min(rawKept, before) : rawKept;
    const files = Number(payload.touched_files_count || 0);
    const mode = String(payload.mode || "");
    const modelSummarized = Boolean(payload.model_summarized || mode === "handoff");
    const beforeTok =
      typeof payload.before_tokens === "number" && payload.before_tokens > 0
        ? formatCompactTokens(payload.before_tokens)
        : "";
    const span = beforeTok ? `（${beforeTok} → 新会话）` : "";
    const headline = modelSummarized
      ? `上下文已压缩${span}`
      : `上下文已截取压缩${span}`;
    return {
      id: ev.seq,
      role: "system",
      kind: "session_compacted",
      content: `${headline}：保留最近 ${kept} 轮（原 ${before} 轮）${files > 0 ? ` · 追踪 ${files} 个近期文件` : ""}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "native_compacted") {
    const source = String(payload.source || "native_acp");
    const beforeTok =
      typeof payload.before_tokens === "number" && payload.before_tokens > 0
        ? formatCompactTokens(payload.before_tokens)
        : "";
    const afterTok =
      typeof payload.after_tokens === "number" && payload.after_tokens > 0
        ? formatCompactTokens(payload.after_tokens)
        : "";
    const span =
      beforeTok && afterTok
        ? `（${beforeTok} → ${afterTok}）`
        : beforeTok
          ? `（压缩前 ${beforeTok}）`
          : "";
    const rawSummary = typeof payload.summary === "string" ? payload.summary.trim() : "";
    const summarySnippet = rawSummary
      ? ` · ${rawSummary.length > 140 ? `${rawSummary.slice(0, 140)}…` : rawSummary}`
      : "";
    const title =
      source === "detected_drop"
        ? `上下文已自动压缩${span}`
        : `上下文已压缩${span}`;
    return {
      id: ev.seq,
      role: "system",
      kind: "native_compacted",
      content: `${title}${summarySnippet}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "thread_forked") {
    const srcTitle = String(payload.source_title || payload.source_session_id || "原会话");
    const copied = Number(payload.copied_events || 0);
    return {
      id: ev.seq,
      role: "system",
      kind: "thread_forked",
      content: `从「${srcTitle}」分叉${copied > 0 ? `（继承 ${copied} 条历史事件）` : ""}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "context_pressure") {
    const pct = Math.round(Number(payload.used_pct ?? payload.pct ?? 0));
    const autoTh =
      typeof payload.auto_compact_threshold === "number" && payload.auto_compact_threshold > 0
        ? `（接近约 ${formatCompactTokens(payload.auto_compact_threshold)} 自动压缩线）`
        : "";
    return {
      id: ev.seq,
      role: "system",
      kind: "context_pressure",
      content: `上下文窗口占用已达 ${pct}%${autoTh}，可在底栏上下文面板压缩或输入 /compact`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "prompt_queued") {
    return null;
  }
  if (kind === "turn_steered") {
    return null;
  }
  if (kind === "hook_blocked") {
    const name = String(payload.hook_name || payload.hook_id || "Hook");
    const reason = String(payload.reason || "命中确定性安全护栏");
    return {
      id: ev.seq,
      role: "system",
      kind: "hook_blocked",
      content: `确定性 Hook 拦截（${name}）：${reason}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "hook_verification") {
    const ok = Boolean(payload.ok);
    const name = String(payload.hook_name || payload.hook_id || "PostTurn Hook");
    const preview = payload.output_preview ? ` · ${String(payload.output_preview).slice(0, 120)}` : "";
    return {
      id: ev.seq,
      role: "system",
      kind: "hook_verification",
      content: `确定性验证（${name}）：${ok ? "通过" : "未通过"}${preview}`,
      created_at: ev.created_at,
      meta: payload,
    };
  }
  if (kind === "auto_review_result") {
    const verdict = String(payload.verdict || "INFO").toUpperCase();
    const sum = payload.summary ? ` — ${String(payload.summary).slice(0, 140)}` : "";
    return {
      id: ev.seq,
      role: "system",
      kind: "auto_review_result",
      content: `自动 Diff 审阅（${verdict}）${sum}`,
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
  if (kind === "plan_update") {
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    const focus = typeof payload.focus === "string" ? payload.focus.trim() : "";
    if (entries.length === 0 && !focus) return null;
    return {
      id: ev.seq,
      role: "tool",
      kind: "tool_call",
      content: "plan_update",
      created_at: ev.created_at,
      meta: payload,
      toolCall: {
        tool_call_id: `plan_${ev.seq}`,
        title: "plan_update",
        kind: "plan",
        status: "completed",
        raw_input: payload,
      },
    };
  }
  if (kind === "delegation_event") {
    const dlgId = String(payload.delegation_id || ev.seq || "dlg");
    const role = String(payload.role || "specialist");
    const pid = String(payload.provider_id || "subagent");
    const status = String(payload.status || "running");
    return {
      id: ev.seq,
      role: "tool",
      kind: "tool_call",
      content: `委派子 ACP · ${role} (${pid})`,
      created_at: ev.created_at,
      meta: payload,
      toolCall: {
        tool_call_id: dlgId,
        title: `委派子 ACP · ${role} (${pid})`,
        kind: "delegation",
        status,
        raw_input: payload,
        result_text: payload.result_text ? String(payload.result_text) : undefined,
      },
    };
  }
  if (kind === "turn_end") {
    const sr = String(payload.stop_reason || "").toLowerCase();
    if (sr === "cancelled" || sr === "force_cancelled" || sr === "stopped" || sr === "interrupted") {
      return {
        id: ev.seq,
        role: "system",
        kind: "turn_cancelled",
        content: "",
        created_at: ev.created_at,
        meta: payload,
      };
    }
    return null;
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
    if (
      m &&
      (m.kind === "turn_cancelled" ||
        m.content ||
        (m.attachments && m.attachments.length > 0))
    ) {
      out = mergeSupervisorMessage(out, m);
    }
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
