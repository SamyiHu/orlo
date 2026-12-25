import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  FileEdit,
  GitFork,
  Hash,
  Loader2,
  Plug,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { AgentMarkdown } from "./AgentMarkdown";
import { LiveElapsedBadge } from "./LiveElapsedBadge";
import { SmoothCollapse } from "./SmoothCollapse";
import { useSmoothStreamText } from "../utils/useSmoothStreamText";
import type { SupervisorMessage } from "../types";
import type { TraceSegment } from "../utils/messageGrouping";
export {
  groupMessagesForRender,
  type ChatRenderBlock,
  type SwitchGroupBlock,
  type TraceDisplayMode,
  type TraceGroupBlock,
  type TraceSegment,
} from "../utils/messageGrouping";

function formatDurationCn(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec < 0) return "";
  const rounded = Math.round(sec);
  if (rounded < 1) return "<1s";
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function computeDurationSec(startTs?: string, endTs?: string): number | null {
  if (!startTs || !endTs) return null;
  const s = Date.parse(startTs);
  const e = Date.parse(endTs);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return (e - s) / 1000;
}

function shortPath(p: string): string {
  const clean = p.replace(/\\/g, "/").trim();
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 2) return clean;
  return parts.slice(-2).join("/");
}

function extractRawInputObj(raw: unknown): Record<string, any> | null {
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

interface DescribedTool {
  category: "cmd" | "read" | "edit" | "search" | "mcp" | "delegate" | "other";
  verb: string;
  detail: string;
  fullCommand?: string;
}

function describeToolCall(msg: SupervisorMessage): DescribedTool {
  const tc = msg.toolCall;
  const rawTitle = String(tc?.title || msg.content || "tool").trim();
  const lower = rawTitle.toLowerCase();
  const obj = extractRawInputObj(tc?.raw_input);

  const firstLine = (v: unknown, maxLen = 78): string => {
    if (typeof v !== "string") return "";
    const line = v.replace(/\s+/g, " ").trim();
    return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
  };

  if (lower.includes("orlo_batch_search")) {
    const queries = Array.isArray(obj?.queries) ? obj.queries : [];
    const cnt = queries.length;
    const firstPat = cnt > 0 ? firstLine(queries[0]?.pattern, 44) : "";
    const detail = cnt > 1 ? `${cnt} 项查询${firstPat ? `（${firstPat} 等）` : ""}` : firstPat;
    return { category: "search", verb: "批量检索", detail };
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
    const detail = cnt > 1 ? `${cnt} 个文件${firstPath ? `（${firstPath} 等）` : ""}` : firstPath;
    return { category: "read", verb: obj?.outline ? "批量大纲" : "批量读取", detail };
  }

  if (lower.includes("orlo_batch_edit")) {
    const edits = Array.isArray(obj?.edits) ? obj.edits : [];
    const cnt = edits.length;
    const firstPath =
      cnt > 0 && typeof edits[0]?.path === "string" ? shortPath(edits[0].path) : "";
    const detail = cnt > 1 ? `${cnt} 个文件${firstPath ? `（${firstPath} 等）` : ""}` : firstPath;
    return { category: "edit", verb: "批量编辑", detail };
  }

  if (lower.includes("orlo_run_checks")) {
    const commands = Array.isArray(obj?.commands) ? obj.commands : [];
    const cnt = commands.length;
    const firstName =
      cnt > 0 ? firstLine(commands[0]?.name || commands[0]?.command, 44) : "";
    const detail = cnt > 1 ? `${cnt} 条检查${firstName ? `（${firstName} 等）` : ""}` : firstName;
    return { category: "cmd", verb: "并发检查", detail };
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
      verb: tc?.kind === "delegation" ? "委派子 ACP" : "委派子 ACP",
      detail,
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
    const summary =
      firstLine(obj?.description, 92) ||
      firstLine(obj?.explanation, 92) ||
      firstLine(rawCmd, 92);
    const needsExpand = rawCmd.length > 76 || rawCmd.includes("\n");
    return {
      category: "cmd",
      verb: "运行命令",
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
      verb: "读取文件",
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
      verb: "编辑文件",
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
    return { category: "search", verb: "检索文件", detail };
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

function buildActionSummary(items: SupervisorMessage[]): string {
  const cats = new Set<DescribedTool["category"]>();
  for (const m of items) {
    if (m.role === "tool" || m.kind === "tool_call") {
      cats.add(describeToolCall(m).category);
    }
  }
  if (cats.size === 0) return "已完成分析";
  const phrases: string[] = [];
  if (cats.has("search")) phrases.push("检索了文件");
  if (cats.has("read")) phrases.push("读取了文件");
  if (cats.has("cmd")) phrases.push("执行了命令");
  if (cats.has("edit")) phrases.push("修改了文件");
  if (cats.has("delegate")) phrases.push("委派了子 ACP");
  if (cats.has("mcp") || cats.has("other")) phrases.push("调用了工具");
  if (phrases.length === 1) return phrases[0];
  if (phrases.length === 2) return `${phrases[0]}并${phrases[1]}`;
  return `${phrases.slice(0, -1).join("、")}并${phrases[phrases.length - 1]}`;
}

export interface DelegationOpenInfo {
  delegationId: string;
  subSessionId?: string;
  title?: string;
  providerId?: string;
  model?: string;
  role?: string;
  status?: string;
  prompt?: string;
}

const TraceToolRow: React.FC<{
  msg: SupervisorMessage;
  repeatCount?: number;
  turnFinished?: boolean;
}> = React.memo(({ msg, repeatCount = 1, turnFinished = false }) => {
  const [open, setOpen] = useState(false);
  const tc = msg.toolCall;
  const desc = useMemo(() => describeToolCall(msg), [msg]);
  const rawStatus = String(tc?.status || "completed").toLowerCase();
  const status =
    turnFinished && (rawStatus === "in_progress" || rawStatus === "running" || rawStatus === "pending")
      ? "completed"
      : rawStatus;
  const isRunning = status === "in_progress" || status === "running" || status === "pending";
  const isFailed = status === "failed" || status === "error";
  const hasDetail = Boolean(
    desc.fullCommand ||
      (tc?.raw_input !== undefined && tc?.raw_input !== null && tc?.raw_input !== "") ||
      tc?.result_text
  );

  const renderIcon = () => {
    if (isRunning) return <Loader2 size={13} className="spin" style={{ color: "var(--accent)" }} />;
    if (isFailed) return <AlertCircle size={13} style={{ color: "var(--danger)" }} />;
    switch (desc.category) {
      case "cmd":
        return <Terminal size={13} />;
      case "read":
        return <FileCode2 size={13} />;
      case "edit":
        return <FileEdit size={13} />;
      case "search":
        return <Search size={13} />;
      case "delegate":
        return <GitFork size={13} style={{ color: "var(--accent)" }} />;
      case "mcp":
        return <Plug size={13} />;
      default:
        return <Wrench size={13} />;
    }
  };

  return (
    <div className={`trace-step-item ${isFailed ? "failed" : isRunning ? "running" : ""}`}>
      <div className="trace-step-head-bar">
        <button
          type="button"
          className="trace-step-row"
          onClick={() => hasDetail && setOpen((v) => !v)}
          style={{ cursor: hasDetail ? "pointer" : "default" }}
        >
          <span className="trace-step-ico">{renderIcon()}</span>
          <span className="trace-step-verb">{desc.verb}</span>
          {desc.detail && (
            <>
              <span className="trace-step-dot">·</span>
              <span className="trace-step-detail mono" title={desc.detail}>
                {desc.detail}
              </span>
            </>
          )}
          {repeatCount > 1 && (
            <span
              className="trace-step-count-tag mono"
              title={`连续执行了 ${repeatCount} 次相同操作（已折叠合并显示）`}
            >
              ×{repeatCount}
            </span>
          )}
          {isFailed && <span className="trace-step-fail-tag">失败</span>}
          {isRunning && <span className="trace-step-run-tag">执行中</span>}
          {hasDetail && (
            <span className={`trace-step-chevron ${open ? "is-open" : ""}`}>
              <ChevronRight size={12} />
            </span>
          )}
        </button>
      </div>

      {hasDetail && (
        <SmoothCollapse open={open}>
          <div className="trace-step-detail-box">
            {repeatCount > 1 && (
              <div className="trace-step-repeat-note">
                已折叠连续 {repeatCount} 次相同操作，以下展示最近一次详情
              </div>
            )}
            {desc.fullCommand && (
              <div className="trace-detail-sec">
                <div className="trace-detail-label">
                  {desc.category === "cmd" ? "完整命令" : "完整路径 / 目标"}
                </div>
                <pre className="mono">{desc.fullCommand}</pre>
              </div>
            )}
            {tc?.raw_input !== undefined && tc?.raw_input !== null && tc?.raw_input !== "" && (
              <div className="trace-detail-sec">
                <div className="trace-detail-label">输入参数</div>
                <pre className="mono">
                  {typeof tc.raw_input === "string"
                    ? tc.raw_input
                    : JSON.stringify(tc.raw_input, null, 2)}
                </pre>
              </div>
            )}
            {tc?.result_text && (
              <div className="trace-detail-sec">
                <div className="trace-detail-label">返回输出</div>
                <pre className="mono">{tc.result_text}</pre>
              </div>
            )}
          </div>
        </SmoothCollapse>
      )}
    </div>
  );
});

const TraceThoughtRow: React.FC<{
  content: string;
  defaultOpen?: boolean;
  live?: boolean;
  smoothReveal?: boolean;
  initialRevealLen?: number;
  onRevealProgress?: (text: string, revealedLen: number) => void;
}> = React.memo(({
  content,
  defaultOpen = false,
  live = false,
  smoothReveal = false,
  initialRevealLen = 0,
  onRevealProgress,
}) => {
  const [open, setOpen] = useState(defaultOpen || live || smoothReveal);
  const { displayText, revealedLen, isCatchingUp } = useSmoothStreamText(
    content,
    live || smoothReveal,
    initialRevealLen
  );
  const textRef = useRef<HTMLDivElement | null>(null);
  const isActivelyStreaming = live || isCatchingUp;
  const isOpen = isActivelyStreaming ? true : open;

  useEffect(() => {
    if (live && onRevealProgress) {
      onRevealProgress(content, revealedLen);
    }
  }, [live, content, revealedLen, onRevealProgress]);

  useEffect(() => {
    if (!isActivelyStreaming) return;
    const el = textRef.current;
    if (!el) return;
    if (el.scrollHeight > el.clientHeight) {
      el.scrollTop = el.scrollHeight;
    }
  }, [displayText, isActivelyStreaming]);

  return (
    <div className={`trace-thought-item ${isOpen ? "is-open" : ""}`}>
      <button
        type="button"
        className={`trace-thought-head ${isOpen ? "is-open" : ""}`}
        aria-expanded={isOpen}
        onClick={() => !live && setOpen((v) => !v)}
      >
        <span className={`trace-thought-chevron ${isOpen ? "is-open" : ""}`}>
          <ChevronRight size={12} />
        </span>
        <Brain size={12} />
        <span>{isActivelyStreaming ? "正在思考…" : "思考"}</span>
        <span className="trace-thought-chars">{displayText.length} 字</span>
      </button>
      <SmoothCollapse open={isOpen}>
        <div
          ref={textRef}
          className={`trace-thought-text ${isActivelyStreaming ? "live-stream" : ""}`}
        >
          {displayText}
          {isActivelyStreaming && <span className="trace-thought-caret" aria-hidden="true" />}
        </div>
      </SmoothCollapse>
    </div>
  );
});

type CollapsedTraceEntry =
  | { kind: "thought"; key: string; msg: SupervisorMessage }
  | {
      kind: "tool";
      key: string;
      sig: string;
      msg: SupervisorMessage;
      count: number;
    };

function buildCollapsedTraceEntries(
  items: SupervisorMessage[],
  isLive: boolean
): CollapsedTraceEntry[] {
  const out: CollapsedTraceEntry[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    const m = items[idx];
    if (m.role === "thought" || m.kind === "thought") {
      out.push({ kind: "thought", key: String(m.id ?? `th-${idx}`), msg: m });
      continue;
    }
    const desc = describeToolCall(m);
    const rawStatus = String(m.toolCall?.status || "completed").toLowerCase();
    const status =
      !isLive && (rawStatus === "in_progress" || rawStatus === "running" || rawStatus === "pending")
        ? "completed"
        : rawStatus;
    const sig = `${desc.category}|${desc.verb}|${desc.detail}|${status}`;
    const prev = out[out.length - 1];
    if (prev && prev.kind === "tool" && prev.sig === sig) {
      prev.count += 1;
      prev.msg = m;
    } else {
      out.push({
        kind: "tool",
        key: String(m.toolCall?.tool_call_id || m.id || `tc-${idx}`),
        sig,
        msg: m,
        count: 1,
      });
    }
  }
  return out;
}

const TraceEntriesList: React.FC<{
  entries: CollapsedTraceEntry[];
  itemsCount: number;
  isLive: boolean;
  liveThought?: string;
  initialThoughtKeysRef: React.MutableRefObject<Set<string> | null>;
  thoughtSeedLenMapRef: React.MutableRefObject<Map<string, number>>;
  lastLiveProgressRef: React.MutableRefObject<{ text: string; revealedLen: number }>;
  onLiveRevealProgress: (text: string, revealedLen: number) => void;
}> = React.memo(({
  entries,
  itemsCount,
  isLive,
  liveThought = "",
  initialThoughtKeysRef,
  thoughtSeedLenMapRef,
  lastLiveProgressRef,
  onLiveRevealProgress,
}) => (
  <div className="trace-step-list">
    {entries.map((entry) => {
      if (entry.kind === "thought") {
        const isNewlyFlushedLive =
          isLive && !initialThoughtKeysRef.current?.has(entry.key);
        let seedLen = thoughtSeedLenMapRef.current.get(entry.key);
        if (seedLen === undefined) {
          if (isNewlyFlushedLive) {
            const prevLive = lastLiveProgressRef.current;
            if (
              prevLive.text &&
              (entry.msg.content.startsWith(prevLive.text) ||
                prevLive.text.startsWith(entry.msg.content))
            ) {
              seedLen = Math.min(prevLive.revealedLen, entry.msg.content.length);
            } else {
              seedLen = 0;
            }
          } else {
            seedLen = entry.msg.content.length;
          }
          thoughtSeedLenMapRef.current.set(entry.key, seedLen);
        }
        return (
          <TraceThoughtRow
            key={entry.key}
            content={entry.msg.content}
            defaultOpen={itemsCount === 1 || isNewlyFlushedLive}
            smoothReveal={isNewlyFlushedLive}
            initialRevealLen={seedLen}
          />
        );
      }
      return (
        <TraceToolRow
          key={entry.key}
          msg={entry.msg}
          repeatCount={entry.count}
          turnFinished={!isLive}
        />
      );
    })}

    {isLive && liveThought && (
      <TraceThoughtRow
        content={liveThought}
        live
        onRevealProgress={onLiveRevealProgress}
      />
    )}
  </div>
));

const UnifiedTraceStep: React.FC<{
  items: SupervisorMessage[];
  isLive: boolean;
  isActiveLastStep: boolean;
  liveThought?: string;
  initialThoughtKeysRef: React.MutableRefObject<Set<string> | null>;
  thoughtSeedLenMapRef: React.MutableRefObject<Map<string, number>>;
  lastLiveProgressRef: React.MutableRefObject<{ text: string; revealedLen: number }>;
  onLiveRevealProgress: (text: string, revealedLen: number) => void;
}> = React.memo(({
  items,
  isLive,
  isActiveLastStep,
  liveThought = "",
  initialThoughtKeysRef,
  thoughtSeedLenMapRef,
  lastLiveProgressRef,
  onLiveRevealProgress,
}) => {
  const [open, setOpen] = useState(Boolean(isLive && isActiveLastStep));

  useEffect(() => {
    if (isLive && isActiveLastStep) {
      setOpen(true);
    }
  }, [isLive, isActiveLastStep]);

  const summaryPhrase = useMemo(() => buildActionSummary(items), [items]);
  const entries = useMemo(() => buildCollapsedTraceEntries(items, isLive), [items, isLive]);

  return (
    <div className={`trace-unified-step ${open ? "is-open" : ""}`}>
      <button
        type="button"
        className="trace-unified-step-head"
        data-testid="unified-trace-step-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Hash size={12.5} className="trace-unified-step-hash" aria-hidden="true" />
        <span className="trace-unified-step-summary">{summaryPhrase}</span>
        <span className={`trace-unified-step-chevron ${open ? "is-open" : ""}`}>
          <ChevronRight size={12} />
        </span>
      </button>
      <SmoothCollapse open={open}>
        <TraceEntriesList
          entries={entries}
          itemsCount={items.length}
          isLive={isLive && isActiveLastStep}
          liveThought={isActiveLastStep ? liveThought : ""}
          initialThoughtKeysRef={initialThoughtKeysRef}
          thoughtSeedLenMapRef={thoughtSeedLenMapRef}
          lastLiveProgressRef={lastLiveProgressRef}
          onLiveRevealProgress={onLiveRevealProgress}
        />
      </SmoothCollapse>
    </div>
  );
});

export interface TurnTraceGroupProps {
  items: SupervisorMessage[];
  startTs?: string;
  endTs?: string;
  isLive?: boolean;
  isContinuation?: boolean;
  unified?: boolean;
  segments?: TraceSegment[];
  hasFinalReply?: boolean;
  wasCancelled?: boolean;
  liveThought?: string;
  elapsedSec?: number;
  providerLabel?: string;
}

export const TurnTraceGroup: React.FC<TurnTraceGroupProps> = React.memo(({
  items,
  startTs,
  endTs,
  isLive = false,
  isContinuation = false,
  unified = false,
  segments,
  hasFinalReply,
  wasCancelled = false,
  liveThought = "",
  elapsedSec,
  providerLabel,
}) => {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const hasProseSegments = Boolean(segments?.some((s) => s.kind === "prose"));
  // In unified mode, keep tool steps expanded while running or interrupted/cancelled,
  // and collapse ONLY the tool steps once completed (keeping intermediate prose continuous).
  // In segmented mode, default collapsed so thoughts stay compact behind step timers.
  const defaultExpanded = unified
    ? Boolean(isLive || wasCancelled || hasFinalReply === false)
    : false;
  const expanded = userToggled !== null ? userToggled : defaultExpanded;

  // Snapshot initial thought keys so historical thoughts render instantly,
  // while newly flushed live thoughts continue smoothly revealing character-by-character.
  const initialThoughtKeysRef = useRef<Set<string> | null>(null);
  if (initialThoughtKeysRef.current === null) {
    initialThoughtKeysRef.current = new Set(
      items
        .map((m, idx) =>
          m.role === "thought" || m.kind === "thought" ? String(m.id ?? `th-${idx}`) : ""
        )
        .filter(Boolean)
    );
  }
  const lastLiveProgressRef = useRef<{ text: string; revealedLen: number }>({
    text: "",
    revealedLen: 0,
  });
  const thoughtSeedLenMapRef = useRef<Map<string, number>>(new Map());
  const handleLiveRevealProgress = React.useCallback((text: string, revealedLen: number) => {
    lastLiveProgressRef.current = { text, revealedLen };
  }, []);

  const toolCount = useMemo(
    () => items.filter((m) => m.role === "tool" || m.kind === "tool_call").length,
    [items]
  );

  const durationText = useMemo(() => {
    if (isLive && typeof elapsedSec === "number") {
      return `${elapsedSec.toFixed(1)}s`;
    }
    const sec = computeDurationSec(startTs, endTs);
    return formatDurationCn(sec);
  }, [isLive, elapsedSec, startTs, endTs]);

  const summaryPhrase = useMemo(() => buildActionSummary(items), [items]);
  const collapsedEntries = useMemo(
    () => buildCollapsedTraceEntries(items, isLive),
    [items, isLive]
  );

  const useTimelineLayout = Boolean(
    unified && segments && segments.length > 0 && (segments.length > 1 || hasProseSegments)
  );
  const lastStepSegIdx = useMemo(() => {
    if (!segments) return -1;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i].kind === "step") return i;
    }
    return -1;
  }, [segments]);
  const lastSegIsStep = Boolean(segments && segments.length > 0 && segments[segments.length - 1].kind === "step");

  const headerTitle = isLive
    ? liveThought
      ? `${providerLabel || "Agent"} 思考中…`
      : toolCount > 0
      ? `正在执行工具…`
      : `${providerLabel || "Agent"} 正在处理…`
    : unified
    ? wasCancelled
      ? durationText
        ? `已停止，用时 ${durationText}`
        : "已停止"
      : durationText
      ? `已完成，用时 ${durationText}`
      : "已完成"
    : wasCancelled
    ? "已停止"
    : durationText
    ? `已工作 ${durationText}`
    : "已分析";

  return (
    <div
      data-testid={unified ? "unified-trace-group" : undefined}
      className={`trace-group ${expanded ? "expanded" : "collapsed"} ${isLive ? "live" : ""} ${
        unified ? "is-unified" : ""
      } ${useTimelineLayout && hasProseSegments ? "has-visible-prose" : ""} ${
        isContinuation ? "is-continuation" : ""
      }`}
    >
      <button
        type="button"
        className="trace-group-header"
        onClick={() => setUserToggled(!expanded)}
      >
        {isLive && <Loader2 size={13} className="spin" style={{ color: "var(--accent)", flexShrink: 0 }} />}
        <span className="trace-group-title">{headerTitle}</span>
        {isLive ? (
          typeof elapsedSec === "number" ? (
            <span className="trace-group-elapsed mono">{durationText}</span>
          ) : (
            <LiveElapsedBadge active={isLive} className="trace-group-elapsed mono" />
          )
        ) : null}
        <span className={`trace-group-caret ${expanded ? "is-open" : ""}`}>
          <ChevronRight size={13} />
        </span>
      </button>

      {useTimelineLayout && segments ? (
        <div className="trace-unified-timeline" data-testid="trace-unified-timeline">
          {segments.map((seg, segIdx) => {
            if (seg.kind === "prose") {
              return (
                <div
                  key={seg.id}
                  className="trace-unified-prose"
                  data-testid="trace-unified-prose"
                >
                  <AgentMarkdown content={seg.msg.content} />
                </div>
              );
            }
            return (
              <SmoothCollapse
                key={seg.id}
                open={expanded}
                className="trace-unified-step-collapse"
              >
                <UnifiedTraceStep
                  items={seg.items}
                  isLive={isLive}
                  isActiveLastStep={segIdx === lastStepSegIdx}
                  liveThought={isLive && segIdx === lastStepSegIdx ? liveThought : ""}
                  initialThoughtKeysRef={initialThoughtKeysRef}
                  thoughtSeedLenMapRef={thoughtSeedLenMapRef}
                  lastLiveProgressRef={lastLiveProgressRef}
                  onLiveRevealProgress={handleLiveRevealProgress}
                />
              </SmoothCollapse>
            );
          })}
          {isLive && liveThought && !lastSegIsStep && (
            <TraceThoughtRow
              content={liveThought}
              live
              onRevealProgress={handleLiveRevealProgress}
            />
          )}
        </div>
      ) : (
        <SmoothCollapse open={expanded}>
          <div className="trace-group-body">
            <div className="trace-section-label">
              <CheckCircle2 size={12} style={{ color: isLive ? "var(--accent)" : "var(--text-subtle)" }} />
              <span>{isLive ? "执行轨迹" : summaryPhrase}</span>
            </div>

            <TraceEntriesList
              entries={collapsedEntries}
              itemsCount={items.length}
              isLive={isLive}
              liveThought={liveThought}
              initialThoughtKeysRef={initialThoughtKeysRef}
              thoughtSeedLenMapRef={thoughtSeedLenMapRef}
              lastLiveProgressRef={lastLiveProgressRef}
              onLiveRevealProgress={handleLiveRevealProgress}
            />
          </div>
        </SmoothCollapse>
      )}
    </div>
  );
});
