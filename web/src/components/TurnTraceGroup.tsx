import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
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
import { computeTraceGroupBodyState, type TraceSegment } from "../utils/messageGrouping";
import {
  extractAgentPlanFromMessages,
  isPlanOrFocusToolMessage,
  type ExtractedAgentPlan,
} from "../utils/agentPlanExtractor";
import { buildActionSummary, describeToolCall } from "../utils/toolCallDescribe";
import { resolveProviderDisplayName } from "../utils/providerIdentity";
import { useRunStore } from "../stores/runStore";
import {
  AgentStepsCard,
  AgentStepsInlineBadge,
  usePlanDisplayMode,
} from "./AgentStepsCard";
import { useI18n } from "../i18n";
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
  const { isEn, pick } = useI18n();
  const [open, setOpen] = useState(false);
  const tc = msg.toolCall;
  const desc = useMemo(() => describeToolCall(msg, isEn), [msg, isEn]);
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
              title={pick(
                `连续执行了 ${repeatCount} 次相同操作（已折叠合并显示）`,
                `Repeated ${repeatCount} identical consecutive steps (collapsed)`
              )}
            >
              ×{repeatCount}
            </span>
          )}
          {isFailed && <span className="trace-step-fail-tag">{pick("失败", "Failed")}</span>}
          {isRunning && <span className="trace-step-run-tag">{pick("执行中", "Running")}</span>}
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
                {pick(
                  `已折叠连续 ${repeatCount} 次相同操作，以下展示最近一次详情`,
                  `Collapsed ${repeatCount} consecutive identical steps — showing latest`
                )}
              </div>
            )}
            {desc.fullCommand && (
              <div className="trace-detail-sec">
                <div className="trace-detail-label">
                  {desc.category === "cmd" ? pick("完整命令", "Full Command") : pick("完整路径 / 目标", "Full Path / Target")}
                </div>
                <pre className="mono">{desc.fullCommand}</pre>
              </div>
            )}
            {tc?.raw_input !== undefined && tc?.raw_input !== null && tc?.raw_input !== "" && (
              <div className="trace-detail-sec">
                <div className="trace-detail-label">{pick("输入参数", "Input")}</div>
                <pre className="mono">
                  {typeof tc.raw_input === "string"
                    ? tc.raw_input
                    : JSON.stringify(tc.raw_input, null, 2)}
                </pre>
              </div>
            )}
            {tc?.result_text && (
              <div className="trace-detail-sec">
                <div className="trace-detail-label">{pick("返回输出", "Output")}</div>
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
  const { pick } = useI18n();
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
        <span>{isActivelyStreaming ? pick("正在思考…", "Thinking…") : pick("思考", "Thought")}</span>
        <span className="trace-thought-chars">{pick(`${displayText.length} 字`, `${displayText.length} chars`)}</span>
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
  isTurnActive: boolean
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
      !isTurnActive && (rawStatus === "in_progress" || rawStatus === "running" || rawStatus === "pending")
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
  turnActive?: boolean;
  liveThought?: string;
  initialThoughtKeysRef: React.MutableRefObject<Set<string> | null>;
  thoughtSeedLenMapRef: React.MutableRefObject<Map<string, number>>;
  lastLiveProgressRef: React.MutableRefObject<{ text: string; revealedLen: number }>;
  onLiveRevealProgress: (text: string, revealedLen: number) => void;
}> = React.memo(({
  entries,
  itemsCount,
  isLive,
  turnActive = false,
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
          turnFinished={!isLive && !turnActive}
        />
      );
    })}

    {isLive && liveThought.trim() && (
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
  turnActive?: boolean;
  isActiveLastStep: boolean;
  liveThought?: string;
  initialThoughtKeysRef: React.MutableRefObject<Set<string> | null>;
  thoughtSeedLenMapRef: React.MutableRefObject<Map<string, number>>;
  lastLiveProgressRef: React.MutableRefObject<{ text: string; revealedLen: number }>;
  onLiveRevealProgress: (text: string, revealedLen: number) => void;
}> = React.memo(({
  items,
  isLive,
  turnActive = false,
  isActiveLastStep,
  liveThought = "",
  initialThoughtKeysRef,
  thoughtSeedLenMapRef,
  lastLiveProgressRef,
  onLiveRevealProgress,
}) => {
  const { isEn } = useI18n();
  const [open, setOpen] = useState(Boolean(isLive && isActiveLastStep));

  useEffect(() => {
    if (isLive && isActiveLastStep) {
      setOpen(true);
    }
  }, [isLive, isActiveLastStep]);

  const summaryPhrase = useMemo(() => buildActionSummary(items, isEn), [items, isEn]);
  const entries = useMemo(
    () => buildCollapsedTraceEntries(items, Boolean(isLive || turnActive)),
    [items, isLive, turnActive]
  );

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
          turnActive={Boolean(isLive || turnActive)}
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
  /** True while the enclosing turn is still executing (even after interim prose begins). */
  turnActive?: boolean;
  isContinuation?: boolean;
  unified?: boolean;
  segments?: TraceSegment[];
  hasFinalReply?: boolean;
  wasCancelled?: boolean;
  turnPlan?: ExtractedAgentPlan | null;
  liveThought?: string;
  elapsedSec?: number;
  providerLabel?: string;
}

export const TurnTraceGroup: React.FC<TurnTraceGroupProps> = React.memo(({
  items,
  startTs,
  endTs,
  isLive = false,
  turnActive = false,
  isContinuation = false,
  unified = false,
  segments,
  hasFinalReply,
  wasCancelled = false,
  turnPlan,
  liveThought = "",
  elapsedSec,
  providerLabel,
}) => {
  const { isEn, pick } = useI18n();
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);
  const friendlyProvider = useMemo(
    () => (providerLabel ? resolveProviderDisplayName(providerLabel, acpProviders, isEn) : ""),
    [acpProviders, isEn, providerLabel]
  );
  const [planDisplayMode, setPlanDisplayMode] = usePlanDisplayMode();
  const [stepsUserToggled, setStepsUserToggled] = useState<boolean | null>(null);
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

  const visibleTraceItems = useMemo(
    () => items.filter((m) => !isPlanOrFocusToolMessage(m)),
    [items]
  );
  const resolvedPlan = useMemo(
    () => turnPlan ?? (isLive ? extractAgentPlanFromMessages(items) : null),
    [isLive, items, turnPlan]
  );

  const toolCount = useMemo(
    () => visibleTraceItems.filter((m) => m.role === "tool" || m.kind === "tool_call").length,
    [visibleTraceItems]
  );

  const durationText = useMemo(() => {
    if (isLive && typeof elapsedSec === "number") {
      return `${elapsedSec.toFixed(1)}s`;
    }
    const sec = computeDurationSec(startTs, endTs);
    return formatDurationCn(sec);
  }, [isLive, elapsedSec, startTs, endTs]);

  const summaryPhrase = useMemo(
    () => buildActionSummary(visibleTraceItems, isEn),
    [visibleTraceItems, isEn]
  );
  const effectiveTurnActive = Boolean(isLive || turnActive);
  const collapsedEntries = useMemo(
    () => buildCollapsedTraceEntries(visibleTraceItems, effectiveTurnActive),
    [visibleTraceItems, effectiveTurnActive]
  );

  const useTimelineLayout = Boolean(
    unified && segments && segments.length > 0 && (segments.length > 1 || hasProseSegments)
  );
  const { hasLiveThought, hasTraceBody, effectiveExpanded } = computeTraceGroupBodyState({
    useTimelineLayout,
    segmentsCount: segments?.length ?? 0,
    collapsedEntriesCount: collapsedEntries.length,
    isLive,
    liveThought,
    expanded,
  });

  const lastStepSegIdx = useMemo(() => {
    if (!segments) return -1;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i].kind === "step") return i;
    }
    return -1;
  }, [segments]);
  const lastSegIsStep = Boolean(segments && segments.length > 0 && segments[segments.length - 1].kind === "step");

  const defaultStepsOpen = Boolean(
    resolvedPlan && planDisplayMode === "inline" && (effectiveTurnActive || !resolvedPlan.allDone)
  );
  const stepsOpen =
    Boolean(resolvedPlan) &&
    (planDisplayMode === "inline"
      ? stepsUserToggled !== null
        ? stepsUserToggled
        : defaultStepsOpen
      : Boolean(stepsUserToggled));

  const headerTitle = isLive
    ? hasLiveThought
      ? pick(`${friendlyProvider || "Agent"} 思考中…`, `${friendlyProvider || "Agent"} thinking…`)
      : toolCount > 0
      ? pick("正在执行工具…", "Running tools…")
      : pick(`${friendlyProvider || "Agent"} 正在处理…`, `${friendlyProvider || "Agent"} working…`)
    : unified
    ? wasCancelled
      ? durationText
        ? pick(`已停止，用时 ${durationText}`, `Stopped after ${durationText}`)
        : pick("已停止", "Stopped")
      : durationText
      ? pick(`已完成，用时 ${durationText}`, `Completed in ${durationText}`)
      : pick("已完成", "Completed")
    : wasCancelled
    ? pick("已停止", "Stopped")
    : durationText
    ? pick(`已工作 ${durationText}`, `Worked ${durationText}`)
    : pick("已分析", "Analyzed");

  return (
    <div
      data-testid={unified ? "unified-trace-group" : undefined}
      data-has-body={hasTraceBody || Boolean(resolvedPlan) ? "1" : "0"}
      className={`trace-group ${effectiveExpanded ? "expanded" : "collapsed"} ${isLive ? "live" : ""} ${
        unified ? "is-unified" : ""
      } ${!hasTraceBody && !resolvedPlan ? "is-empty" : ""} ${
        useTimelineLayout && hasProseSegments ? "has-visible-prose" : ""
      } ${isContinuation ? "is-continuation" : ""}`}
    >
      <div className="trace-group-header-bar">
        <button
          type="button"
          className="trace-group-header"
          disabled={!hasTraceBody}
          aria-expanded={hasTraceBody ? effectiveExpanded : undefined}
          onClick={() => {
            if (!hasTraceBody) return;
            setUserToggled(!expanded);
          }}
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
          {hasTraceBody && (
            <span className={`trace-group-caret ${effectiveExpanded ? "is-open" : ""}`}>
              <ChevronRight size={13} />
            </span>
          )}
        </button>

        {resolvedPlan && (
          <AgentStepsInlineBadge
            plan={resolvedPlan}
            open={stepsOpen}
            onToggle={() => {
              if (planDisplayMode === "top_right") {
                setStepsUserToggled((prev) => !prev);
              } else {
                setStepsUserToggled(!stepsOpen);
              }
            }}
          />
        )}
      </div>

      {resolvedPlan && (
        <SmoothCollapse open={stepsOpen}>
          <AgentStepsCard
            plan={resolvedPlan}
            turnActive={effectiveTurnActive}
            variant="inline"
            onSwitchPlacement={() => {
              setStepsUserToggled(null);
              setPlanDisplayMode("top_right");
            }}
          />
        </SmoothCollapse>
      )}

      {hasTraceBody && useTimelineLayout && segments ? (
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
                open={effectiveExpanded}
                className="trace-unified-step-collapse"
              >
                <UnifiedTraceStep
                  items={seg.items}
                  isLive={isLive}
                  turnActive={effectiveTurnActive}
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
          {hasLiveThought && !lastSegIsStep && (
            <TraceThoughtRow
              content={liveThought}
              live
              onRevealProgress={handleLiveRevealProgress}
            />
          )}
        </div>
      ) : (
        <SmoothCollapse open={effectiveExpanded}>
          {hasTraceBody && (
            <div className="trace-group-body">
              <div className="trace-section-label">
                {isLive ? (
                  <Activity size={12} style={{ color: "var(--accent)", flexShrink: 0 }} />
                ) : (
                  <CheckCircle2 size={12} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
                )}
                <span>{isLive ? pick("执行轨迹", "Execution Trace") : summaryPhrase}</span>
              </div>

              <TraceEntriesList
                entries={collapsedEntries}
                itemsCount={items.length}
                isLive={isLive}
                turnActive={effectiveTurnActive}
                liveThought={liveThought}
                initialThoughtKeysRef={initialThoughtKeysRef}
                thoughtSeedLenMapRef={thoughtSeedLenMapRef}
                lastLiveProgressRef={lastLiveProgressRef}
                onLiveRevealProgress={handleLiveRevealProgress}
              />
            </div>
          )}
        </SmoothCollapse>
      )}
    </div>
  );
});
