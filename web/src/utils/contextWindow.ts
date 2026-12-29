import type { SessionUsageInfo, SupervisorMessage } from "../types";

export type ContextUsedSource = "engine" | "api_step" | "api_turn" | "compacted" | "estimated";
export type ContextSizeSource = "engine" | "inferred" | "unknown";
export type ContextTone = "default" | "warn" | "danger";

export interface ModelContextWindowHint {
  size: number | null;
  autoCompactThreshold: number | null;
}

export interface ContextWindowMetrics {
  usedSource: ContextUsedSource;
  hasRealContext: boolean;
  provenanceLabel: string;
  provenanceTooltip: string;
  totalUsed: number;
  contextSize: number | null;
  sizeSource: ContextSizeSource;
  freeTokens: number | null;
  usedPct: number | null;
  usedBarPct: number;
  autoCompactThreshold: number | null;
  autoCompactSource: "engine" | "inferred" | null;
  autoCompactPct: number | null;
  compactsAutomatically: boolean | null;
  hasRealBreakdown: boolean;
  instrTokens: number | null;
  convTokens: number | null;
  instrPct: number;
  convPct: number;
  tone: ContextTone;
  justCompacted: boolean;
  compactionCount: number;
  lastCompactedBefore: number | null;
  lastCompactedAfter: number | null;
  lastCompactedSource: "native_acp" | "detected_drop" | "rebuild" | null;
}

export function formatCompactTokens(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) {
    const k = n / 1_000;
    return k >= 100 ? `${Math.round(k)}K` : `${k.toFixed(1)}K`;
  }
  return `${Math.round(n)}`;
}

/**
 * Mirrors Rust `infer_model_context_window_and_compact` in `crates/orlo-core/src/supervisor/stream.rs`.
 * Returns `{ size: null, autoCompactThreshold: null }` for unrecognized models instead of fabricating 200K.
 */
export function inferModelContextWindow(
  modelName?: string | null,
  providerId?: string | null
): ModelContextWindowHint {
  const m = (modelName || "").trim().toLowerCase();
  const p = (providerId || "").trim().toLowerCase();
  const key = `${m} ${p}`;

  if (
    key.includes("gemini") ||
    key.includes("neon") ||
    key.includes("carbon") ||
    key.includes("hydrogen") ||
    key.includes("helium") ||
    p.includes("agy")
  ) {
    return {
      size: 1_048_576,
      autoCompactThreshold: p.includes("agy") ? 500_000 : null,
    };
  }
  if (
    key.includes("claude") ||
    key.includes("sonnet") ||
    key.includes("opus") ||
    key.includes("haiku")
  ) {
    if (key.includes("1m")) {
      return { size: 1_000_000, autoCompactThreshold: 800_000 };
    }
    return { size: 200_000, autoCompactThreshold: 160_000 };
  }
  if (key.includes("deepseek") || p.includes("dsh")) {
    return { size: 128_000, autoCompactThreshold: null };
  }
  if (key.includes("glm-5") || key.includes("glm-4.5") || key.includes("glm-4")) {
    return { size: 128_000, autoCompactThreshold: null };
  }
  if (key.includes("gpt-4.1")) {
    return { size: 1_000_000, autoCompactThreshold: null };
  }
  if (key.includes("gpt-5")) {
    return { size: 400_000, autoCompactThreshold: null };
  }
  if (key.includes("gpt-4o") || key.includes("gpt-4")) {
    return { size: 128_000, autoCompactThreshold: null };
  }
  if (key.includes("o3") || key.includes("o4") || key.includes("o1") || p.includes("codex")) {
    return { size: 200_000, autoCompactThreshold: null };
  }
  if (key.includes("kimi-k2") || key.includes("qwen3")) {
    return { size: 256_000, autoCompactThreshold: null };
  }
  if (key.includes("qwen") || key.includes("kimi") || key.includes("minimax")) {
    return { size: 128_000, autoCompactThreshold: null };
  }
  return { size: null, autoCompactThreshold: null };
}

export function estimateTokensFromText(text?: string | null): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.45 + other / 4);
}

function estimatePayloadTokens(val: unknown, maxChars = 12_000): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === "string") {
    return estimateTokensFromText(val.length > maxChars ? val.slice(0, maxChars) : val);
  }
  try {
    const s = JSON.stringify(val);
    if (!s || s === "{}" || s === "null") return 0;
    return estimateTokensFromText(s.length > maxChars ? s.slice(0, maxChars) : s);
  } catch {
    return 0;
  }
}

export function estimateFullLocalContextTokens(opts: {
  messages: SupervisorMessage[];
  toolCalls?: Array<Record<string, any>>;
  toolCallCount?: number;
}): number {
  const { messages, toolCalls = [], toolCallCount = 0 } = opts;

  // Respect latest compaction boundary so compacted history is never double-counted locally
  let boundaryIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "system" && (m.kind === "session_compacted" || m.kind === "native_compacted")) {
      boundaryIdx = i;
      break;
    }
  }
  const activeMessages = boundaryIdx >= 0 ? messages.slice(boundaryIdx + 1) : messages;

  let tokens = 0;
  let substantiveTurns = 0;
  const seenToolIds = new Set<string>();

  for (const m of activeMessages) {
    if (m.role === "user" || m.role === "assistant" || m.role === "thought") {
      if (m.content) {
        tokens += estimateTokensFromText(m.content);
        if (m.role === "user" || m.role === "assistant") substantiveTurns++;
      }
      if (Array.isArray(m.attachments) && m.attachments.length > 0) {
        for (const att of m.attachments) {
          const mime = String(att?.mime_type || "").toLowerCase();
          const name = String(att?.name || "").toLowerCase();
          const isImage =
            mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|svg|heic)$/i.test(name);
          tokens += isImage ? 1_200 : 400;
        }
      }
    } else if (m.role === "tool" && m.toolCall) {
      if (m.toolCall.tool_call_id) seenToolIds.add(m.toolCall.tool_call_id);
      tokens += estimateTokensFromText(m.toolCall.title);
      tokens += estimatePayloadTokens(m.toolCall.raw_input);
      tokens += estimatePayloadTokens(m.toolCall.result_text);
      tokens += 60;
    }
  }

  // Only include extra tool_calls when not post-compaction-empty and not already counted in messages
  if (boundaryIdx < 0 && Array.isArray(toolCalls) && toolCalls.length > 0) {
    for (const tc of toolCalls) {
      const id = tc?.tool_call_id ? String(tc.tool_call_id) : "";
      if (id && seenToolIds.has(id)) continue;
      if (id) seenToolIds.add(id);
      tokens += estimateTokensFromText(tc?.title ? String(tc.title) : "");
      tokens += estimatePayloadTokens(tc?.raw_input);
      tokens += estimatePayloadTokens(tc?.result_text);
      tokens += 60;
    }
  }

  // Add realistic system-prompt & tool-schema baseline only when conversation has active content
  const effectiveToolCount = Math.max(seenToolIds.size, boundaryIdx < 0 ? toolCallCount : 0);
  if (substantiveTurns > 0 || tokens > 0) {
    const baseline = Math.min(14_000, 3_000 + effectiveToolCount * 140);
    tokens += baseline;
  } else if (boundaryIdx >= 0) {
    // Immediately after a compaction boundary with no new turns yet: tiny summary residual
    tokens = Math.min(2_400, estimateTokensFromText(messages[boundaryIdx]?.content));
  }

  return Math.max(0, Math.round(tokens));
}

export function deriveContextWindowMetrics(opts: {
  usage?: SessionUsageInfo | null;
  messages: SupervisorMessage[];
  toolCalls?: Array<Record<string, any>>;
  toolCallCount?: number;
  modelName?: string | null;
  providerId?: string | null;
  locale?: "zh-CN" | "en-US";
}): ContextWindowMetrics {
  const { usage, messages, toolCalls, toolCallCount, modelName, providerId, locale } = opts;
  const isEn = locale === "en-US";

  const inferred = inferModelContextWindow(modelName, providerId);

  let contextSize: number | null = null;
  let sizeSource: ContextSizeSource = "unknown";
  if (typeof usage?.size === "number" && Number.isFinite(usage.size) && usage.size > 0) {
    contextSize = Math.round(usage.size);
    sizeSource = "engine";
  } else if (inferred.size !== null) {
    contextSize = inferred.size;
    sizeSource = "inferred";
  }

  let autoCompactThreshold: number | null = null;
  let autoCompactSource: "engine" | "inferred" | null = null;
  if (
    typeof usage?.auto_compact_threshold === "number" &&
    Number.isFinite(usage.auto_compact_threshold) &&
    usage.auto_compact_threshold > 0
  ) {
    autoCompactThreshold = Math.round(usage.auto_compact_threshold);
    autoCompactSource = "engine";
  } else if (inferred.autoCompactThreshold !== null) {
    autoCompactThreshold = inferred.autoCompactThreshold;
    autoCompactSource = "inferred";
  }

  const compactsAutomatically =
    typeof usage?.compacts_automatically === "boolean" ? usage.compacts_automatically : null;

  let usedSource: ContextUsedSource;
  let totalUsed: number;
  if (typeof usage?.used === "number" && Number.isFinite(usage.used) && usage.used > 0) {
    usedSource = "engine";
    totalUsed = Math.round(usage.used);
  } else if (
    typeof usage?.last_step_input_tokens === "number" &&
    Number.isFinite(usage.last_step_input_tokens) &&
    usage.last_step_input_tokens > 0
  ) {
    usedSource = "api_step";
    totalUsed = Math.round(usage.last_step_input_tokens);
  } else if (
    typeof usage?.last_turn_input_tokens === "number" &&
    Number.isFinite(usage.last_turn_input_tokens) &&
    usage.last_turn_input_tokens > 0
  ) {
    usedSource = "api_turn";
    totalUsed = Math.round(usage.last_turn_input_tokens);
  } else if (usage?.compacted === true) {
    usedSource = "compacted";
    totalUsed = 0;
  } else {
    usedSource = "estimated";
    const est = estimateFullLocalContextTokens({ messages, toolCalls, toolCallCount });
    totalUsed = contextSize !== null ? Math.min(contextSize, est) : est;
  }

  const hasRealContext =
    usedSource === "engine" || usedSource === "api_step" || usedSource === "api_turn";

  const provenanceMeta: Record<ContextUsedSource, { label: string; tooltip: string }> = {
    engine: {
      label: isEn ? "Engine" : "引擎实报",
      tooltip: isEn
        ? "Actual context window usage reported directly by the ACP engine via usage_update"
        : "底层 ACP 引擎通过 usage_update 直接上报的真实上下文窗口占用",
    },
    api_step: {
      label: isEn ? "API Actual" : "API 实测",
      tooltip: isEn
        ? "Measured input tokens from the latest model API step (including instructions, history, and tool results)"
        : "取自最近一步模型 API 实测输入 token 数（含系统指令、历史与工具结果）",
    },
    api_turn: {
      label: isEn ? "API Actual" : "API 实测",
      tooltip: isEn
        ? "Measured input tokens from the latest model API turn"
        : "取自最近一轮模型 API 实测输入 token 数",
    },
    compacted: {
      label: isEn ? "Compacted" : "刚压缩",
      tooltip: isEn
        ? "Context was just compacted and reset; actual usage will update on the next turn"
        : "上下文已完成压缩并清空旧计数，下一轮对话后将由引擎上报真实新占用",
    },
    estimated: {
      label: isEn ? "Estimated" : "本地估算",
      tooltip: isEn
        ? "The ACP engine has not reported usage yet; estimated locally from messages, tool payloads, and attachments"
        : "当前 ACP 引擎尚未上报上下文占用，基于会话文本、工具载荷与附件进行本地估算",
    },
  };

  const hasRealBreakdown =
    typeof usage?.instructions_tokens === "number" &&
    Number.isFinite(usage.instructions_tokens) &&
    usage.instructions_tokens >= 0 &&
    typeof usage?.conversation_tokens === "number" &&
    Number.isFinite(usage.conversation_tokens) &&
    usage.conversation_tokens >= 0;

  const instrTokens = hasRealBreakdown ? Math.round(usage!.instructions_tokens!) : null;
  const convTokens = hasRealBreakdown ? Math.round(usage!.conversation_tokens!) : null;

  const freeTokens = contextSize !== null ? Math.max(0, contextSize - totalUsed) : null;
  const usedPct =
    contextSize !== null && contextSize > 0
      ? Math.min(100, Math.round((totalUsed / contextSize) * 100))
      : null;
  const usedBarPct =
    contextSize !== null && contextSize > 0
      ? Math.min(100, (totalUsed / contextSize) * 100)
      : 0;
  const instrPct =
    hasRealBreakdown && contextSize !== null && contextSize > 0 && instrTokens !== null
      ? Math.min(100, (instrTokens / contextSize) * 100)
      : 0;
  const convPct =
    hasRealBreakdown && contextSize !== null && contextSize > 0 && convTokens !== null
      ? Math.min(100 - instrPct, (convTokens / contextSize) * 100)
      : 0;

  const autoCompactPct =
    contextSize !== null &&
    contextSize > 0 &&
    autoCompactThreshold !== null &&
    autoCompactThreshold > 0 &&
    autoCompactThreshold < contextSize
      ? Math.max(5, Math.min(98, (autoCompactThreshold / contextSize) * 100))
      : null;

  let tone: ContextTone = "default";
  if (
    (usedPct !== null && usedPct >= 85) ||
    (autoCompactThreshold !== null && totalUsed >= autoCompactThreshold * 0.92)
  ) {
    tone = "danger";
  } else if (
    (usedPct !== null && usedPct >= 65) ||
    (autoCompactThreshold !== null && totalUsed >= autoCompactThreshold * 0.78)
  ) {
    tone = "warn";
  }

  const compactionCount =
    typeof usage?.compaction_count === "number" &&
    Number.isFinite(usage.compaction_count) &&
    usage.compaction_count > 0
      ? Math.round(usage.compaction_count)
      : 0;

  const lastCompactedBefore =
    typeof usage?.last_compacted_before_tokens === "number" &&
    Number.isFinite(usage.last_compacted_before_tokens) &&
    usage.last_compacted_before_tokens > 0
      ? Math.round(usage.last_compacted_before_tokens)
      : null;

  const lastCompactedAfter =
    typeof usage?.last_compacted_after_tokens === "number" &&
    Number.isFinite(usage.last_compacted_after_tokens) &&
    usage.last_compacted_after_tokens > 0
      ? Math.round(usage.last_compacted_after_tokens)
      : null;

  const rawSource = usage?.last_compacted_source;
  const lastCompactedSource: ContextWindowMetrics["lastCompactedSource"] =
    rawSource === "native_acp" || rawSource === "detected_drop" || rawSource === "rebuild"
      ? rawSource
      : null;

  return {
    usedSource,
    hasRealContext,
    provenanceLabel: provenanceMeta[usedSource].label,
    provenanceTooltip: provenanceMeta[usedSource].tooltip,
    totalUsed,
    contextSize,
    sizeSource,
    freeTokens,
    usedPct,
    usedBarPct,
    autoCompactThreshold,
    autoCompactSource,
    autoCompactPct,
    compactsAutomatically,
    hasRealBreakdown,
    instrTokens,
    convTokens,
    instrPct,
    convPct,
    tone,
    justCompacted: usedSource === "compacted",
    compactionCount,
    lastCompactedBefore,
    lastCompactedAfter,
    lastCompactedSource,
  };
}
