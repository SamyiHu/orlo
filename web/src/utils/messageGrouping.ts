import type { SupervisorMessage } from "../types";
import { extractAgentPlanFromMessages, type ExtractedAgentPlan } from "./agentPlanExtractor";

export type TraceDisplayMode = "segmented" | "unified";

export type TraceSegment =
  | { kind: "step"; id: string; items: SupervisorMessage[]; startTs?: string; endTs?: string }
  | { kind: "prose"; id: string; msg: SupervisorMessage };

export interface TraceGroupBlock {
  type: "trace";
  id: string;
  items: SupervisorMessage[];
  startTs?: string;
  endTs?: string;
  providerId?: string;
  isTurnStart?: boolean;
  isTurnContinuation?: boolean;
  unified?: boolean;
  segments?: TraceSegment[];
  hasFinalReply?: boolean;
  wasCancelled?: boolean;
  turnPlan?: ExtractedAgentPlan | null;
}

export interface SwitchGroupBlock {
  type: "switch_group";
  id: string;
  kind: "provider_switched" | "worktree_switched";
  events: SupervisorMessage[];
  origIdx: number;
}

export type ChatRenderBlock =
  | { type: "user"; msg: SupervisorMessage; origIdx: number }
  | {
      type: "assistant";
      msg: SupervisorMessage;
      origIdx: number;
      providerId?: string;
      isIntermediate?: boolean;
      isTurnContinuation?: boolean;
    }
  | { type: "error"; msg: SupervisorMessage; origIdx: number; providerId?: string }
  | { type: "system"; msg: SupervisorMessage; origIdx: number }
  | SwitchGroupBlock
  | TraceGroupBlock;

function normalizeWorktreeKey(val: unknown): string {
  if (val === null || val === undefined) return "";
  return String(val).trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isProviderSwitchNetNoOp(events: SupervisorMessage[]): boolean {
  if (events.length === 0) return true;
  const firstFrom = String(events[0]?.meta?.from_provider || "").trim();
  const lastTo = String(events[events.length - 1]?.meta?.to_provider || "").trim();
  return Boolean(firstFrom && lastTo && firstFrom === lastTo);
}

function isWorktreeSwitchNetNoOp(events: SupervisorMessage[]): boolean {
  if (events.length === 0) return true;
  const firstMeta = events[0]?.meta;
  const lastMeta = events[events.length - 1]?.meta;
  if (!firstMeta || !lastMeta || !("from_worktree" in firstMeta) || !("to_worktree" in lastMeta)) {
    return false;
  }
  return normalizeWorktreeKey(firstMeta.from_worktree) === normalizeWorktreeKey(lastMeta.to_worktree);
}

/**
 * Groups raw supervisor messages into renderable chat blocks:
 * 1. Collects contiguous thought/tool items into `TraceGroupBlock`.
 * 2. Reconstructs per-message historical `providerId` using `provider_switched` boundaries
 *    so older replies never retroactively change avatar/name when switching engines.
 * 3. Coalesces consecutive `provider_switched` / `worktree_switched` events occurring between
 *    conversation turns into a single quiet `SwitchGroupBlock`, suppressing net no-op switches
 *    (e.g. A -> B -> A with zero messages sent in between).
 */
export function groupMessagesForRender(
  messages: SupervisorMessage[],
  fallbackProviderId?: string,
  traceDisplayMode: TraceDisplayMode = "segmented"
): ChatRenderBlock[] {
  const blocks: ChatRenderBlock[] = [];
  let currentTrace: TraceGroupBlock | null = null;

  // Infer initial provider from the first provider_switched event if present.
  const firstProviderSwitch = messages.find(
    (m) => m.role === "system" && m.kind === "provider_switched" && m.meta?.from_provider
  );
  let activeProviderId: string | undefined =
    (firstProviderSwitch?.meta?.from_provider
      ? String(firstProviderSwitch.meta.from_provider)
      : undefined) || fallbackProviderId;

  // Buffer consecutive switch events between real conversation blocks so ping-pong or
  // interleaved engine/worktree switches collapse cleanly into at most one divider per kind.
  let pendingProviderSwitches: { events: SupervisorMessage[]; firstIdx: number } | null = null;
  let pendingWorktreeSwitches: { events: SupervisorMessage[]; firstIdx: number } | null = null;
  const pendingOrder: Array<"provider_switched" | "worktree_switched"> = [];

  const flushSwitches = () => {
    for (const kind of pendingOrder) {
      if (kind === "provider_switched" && pendingProviderSwitches) {
        const { events, firstIdx } = pendingProviderSwitches;
        if (!isProviderSwitchNetNoOp(events)) {
          const last = events[events.length - 1];
          blocks.push({
            type: "switch_group",
            id: `sw-provider-${last.id ?? firstIdx}`,
            kind: "provider_switched",
            events,
            origIdx: firstIdx,
          });
        }
        pendingProviderSwitches = null;
      } else if (kind === "worktree_switched" && pendingWorktreeSwitches) {
        const { events, firstIdx } = pendingWorktreeSwitches;
        if (!isWorktreeSwitchNetNoOp(events)) {
          const last = events[events.length - 1];
          blocks.push({
            type: "switch_group",
            id: `sw-wt-${last.id ?? firstIdx}`,
            kind: "worktree_switched",
            events,
            origIdx: firstIdx,
          });
        }
        pendingWorktreeSwitches = null;
      }
    }
    pendingOrder.length = 0;
  };

  const flushTrace = (nextTs?: string) => {
    if (!currentTrace) return;
    if (nextTs && (!currentTrace.endTs || Date.parse(nextTs) > Date.parse(currentTrace.endTs))) {
      currentTrace.endTs = nextTs;
    }
    blocks.push(currentTrace);
    currentTrace = null;
  };

  const cancelledBeforeIdx = new Set<number>();
  let lastUserCreatedAt: string | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const isTraceItem =
      m.role === "thought" || m.kind === "thought" || m.role === "tool" || m.kind === "tool_call";

    if (m.role === "assistant" && m.kind !== "error" && !String(m.content || "").trim()) {
      continue;
    }

    if (m.role === "system" && m.kind === "turn_cancelled") {
      flushTrace(m.created_at);
      cancelledBeforeIdx.add(blocks.length);
      continue;
    }

    if (m.role === "system" && (m.kind === "provider_switched" || m.kind === "worktree_switched")) {
      flushTrace(m.created_at);
      if (m.kind === "provider_switched") {
        if (m.meta?.to_provider) {
          activeProviderId = String(m.meta.to_provider);
        }
        if (!pendingProviderSwitches) {
          pendingProviderSwitches = { events: [m], firstIdx: i };
          pendingOrder.push("provider_switched");
        } else {
          pendingProviderSwitches.events.push(m);
        }
      } else {
        if (!pendingWorktreeSwitches) {
          pendingWorktreeSwitches = { events: [m], firstIdx: i };
          pendingOrder.push("worktree_switched");
        } else {
          pendingWorktreeSwitches.events.push(m);
        }
      }
      continue;
    }

    // Any non-switch message closes the current idle switch buffer first.
    flushSwitches();

    if (isTraceItem) {
      const tracePid =
        (m.meta?.provider_id ? String(m.meta.provider_id) : undefined) || activeProviderId;
      let itemStartTs = m.started_at || m.created_at;
      if (!m.started_at && (m.role === "thought" || m.kind === "thought") && lastUserCreatedAt) {
        const uMs = Date.parse(lastUserCreatedAt);
        const mMs = m.created_at ? Date.parse(m.created_at) : Number.NaN;
        if (Number.isFinite(uMs) && (!Number.isFinite(mMs) || uMs <= mMs)) {
          itemStartTs = lastUserCreatedAt;
        }
      }
      lastUserCreatedAt = undefined;
      if (!currentTrace) {
        currentTrace = {
          type: "trace",
          id: `trace-${m.id ?? i}`,
          items: [m],
          startTs: itemStartTs,
          endTs: m.created_at,
          providerId: tracePid,
        };
      } else {
        currentTrace.items.push(m);
        if (m.created_at) currentTrace.endTs = m.created_at;
      }
      continue;
    }

    if (m.role === "user") {
      flushTrace();
      lastUserCreatedAt = m.created_at;
      blocks.push({ type: "user", msg: m, origIdx: i });
      continue;
    }

    if (m.role === "system") {
      flushTrace(m.created_at);
      blocks.push({ type: "system", msg: m, origIdx: i });
      continue;
    }

    if (m.kind === "error") {
      flushTrace(m.created_at);
      const errPid =
        (m.meta?.provider_id ? String(m.meta.provider_id) : undefined) || activeProviderId;
      blocks.push({ type: "error", msg: m, origIdx: i, providerId: errPid });
      continue;
    }

    // Assistant reply closes any preceding trace and supplies end timestamp for duration
    flushTrace(m.created_at);
    const msgPid =
      (m.meta?.provider_id ? String(m.meta.provider_id) : undefined) || activeProviderId;
    blocks.push({ type: "assistant", msg: m, origIdx: i, providerId: msgPid });
  }

  flushTrace();
  flushSwitches();

  // Annotate multi-step assistant turns so traces and intermediate prose flow continuously
  // without repeating provider headers or footer action bars between steps.
  const finalBlocks: ChatRenderBlock[] = [];
  let turnBlocks: ChatRenderBlock[] = [];

  const earliestTs = (candidates: Array<string | undefined>): string | undefined => {
    let best: string | undefined;
    let bestMs = Number.POSITIVE_INFINITY;
    for (const c of candidates) {
      if (!c) continue;
      const ms = Date.parse(c);
      if (Number.isFinite(ms) && ms < bestMs) {
        bestMs = ms;
        best = c;
      } else if (!best) {
        best = c;
      }
    }
    return best;
  };

  const latestTs = (candidates: Array<string | undefined>): string | undefined => {
    let best: string | undefined;
    let bestMs = Number.NEGATIVE_INFINITY;
    for (const c of candidates) {
      if (!c) continue;
      const ms = Date.parse(c);
      if (Number.isFinite(ms) && ms > bestMs) {
        bestMs = ms;
        best = c;
      } else if (!best) {
        best = c;
      }
    }
    return best;
  };

  const finalizeTurn = (wasCancelled = false) => {
    if (turnBlocks.length === 0) return;

    const hasTrace = turnBlocks.some((b) => b.type === "trace");
    if (traceDisplayMode === "unified" && hasTrace) {
      const lastBlk = turnBlocks[turnBlocks.length - 1];
      const trailingFinal = lastBlk.type === "assistant" ? lastBlk : null;
      const prefixBlocks = trailingFinal ? turnBlocks.slice(0, -1) : turnBlocks;

      const segments: TraceSegment[] = [];
      const allItems: SupervisorMessage[] = [];
      const prefixStarts: Array<string | undefined> = [];
      const prefixEnds: Array<string | undefined> = [];
      let firstTraceId = "";
      let providerId: string | undefined;

      for (const blk of prefixBlocks) {
        if (blk.type === "trace") {
          if (!providerId && blk.providerId) providerId = blk.providerId;
          if (!firstTraceId) firstTraceId = blk.id;
          segments.push({
            kind: "step",
            id: blk.id,
            items: blk.items,
            startTs: blk.startTs,
            endTs: blk.endTs,
          });
          allItems.push(...blk.items);
          prefixStarts.push(blk.startTs);
          prefixEnds.push(blk.endTs);
        } else if (blk.type === "assistant") {
          if (!providerId && blk.providerId) providerId = blk.providerId;
          segments.push({
            kind: "prose",
            id: `prose-${blk.msg.id ?? blk.origIdx}`,
            msg: blk.msg,
          });
          prefixStarts.push(blk.msg.created_at);
          prefixEnds.push(blk.msg.created_at);
        }
      }

      if (!providerId && trailingFinal?.providerId) {
        providerId = trailingFinal.providerId;
      }
      const startTs = earliestTs(prefixStarts);
      const finalCreatedAt = trailingFinal?.msg.created_at;
      const endTs =
        finalCreatedAt &&
        (!startTs ||
          !Number.isFinite(Date.parse(startTs)) ||
          (Number.isFinite(Date.parse(finalCreatedAt)) &&
            Date.parse(finalCreatedAt) >= Date.parse(startTs)))
          ? finalCreatedAt
          : latestTs(prefixEnds);

      const turnPlan = extractAgentPlanFromMessages(allItems);

      finalBlocks.push({
        type: "trace",
        id: `unified-${firstTraceId || (trailingFinal?.msg.id ?? trailingFinal?.origIdx ?? 0)}`,
        items: allItems,
        startTs,
        endTs,
        providerId,
        isTurnStart: true,
        isTurnContinuation: false,
        unified: true,
        segments,
        hasFinalReply: Boolean(trailingFinal),
        wasCancelled,
        turnPlan,
      });

      if (trailingFinal) {
        finalBlocks.push({
          ...trailingFinal,
          isTurnContinuation: true,
          isIntermediate: false,
        });
      }
      turnBlocks = [];
      return;
    }

    let lastAssistantPos = -1;
    let lastTracePos = -1;
    const allTurnTraceItems: SupervisorMessage[] = [];
    let hasSeenVisible = false;
    for (let k = 0; k < turnBlocks.length; k++) {
      const tb = turnBlocks[k];
      if (tb.type === "assistant") {
        lastAssistantPos = k;
      } else if (tb.type === "trace") {
        lastTracePos = k;
        allTurnTraceItems.push(...tb.items);
      }
    }
    const turnPlan =
      allTurnTraceItems.length > 0 ? extractAgentPlanFromMessages(allTurnTraceItems) : null;
    for (let k = 0; k < turnBlocks.length; k++) {
      const blk = turnBlocks[k];
      if (blk.type === "trace") {
        if (!hasSeenVisible) {
          blk.isTurnStart = true;
          hasSeenVisible = true;
        } else {
          blk.isTurnContinuation = true;
        }
        // Only the final trace segment in the turn was interrupted; earlier segments already completed!
        if (wasCancelled && k === lastTracePos) {
          blk.wasCancelled = true;
        }
        if (turnPlan && k === lastTracePos) {
          blk.turnPlan = turnPlan;
        }
      } else if (blk.type === "assistant") {
        if (hasSeenVisible) {
          blk.isTurnContinuation = true;
        } else {
          hasSeenVisible = true;
        }
        blk.isIntermediate = k !== lastAssistantPos || k < turnBlocks.length - 1;
      }
      finalBlocks.push(blk);
    }
    turnBlocks = [];
  };

  for (let i = 0; i < blocks.length; i++) {
    if (cancelledBeforeIdx.has(i)) {
      finalizeTurn(true);
    }
    const blk = blocks[i];
    if (blk.type === "trace" || blk.type === "assistant") {
      turnBlocks.push(blk);
    } else {
      finalizeTurn(false);
      finalBlocks.push(blk);
    }
  }
  finalizeTurn(cancelledBeforeIdx.has(blocks.length));

  return finalBlocks;
}

export interface TraceGroupBodyStateInput {
  useTimelineLayout: boolean;
  segmentsCount: number;
  collapsedEntriesCount: number;
  isLive: boolean;
  liveThought?: string;
  expanded: boolean;
}

export interface TraceGroupBodyState {
  hasLiveThought: boolean;
  hasTraceBody: boolean;
  effectiveExpanded: boolean;
}

/**
 * Determines whether TurnTraceGroup actually has expandable trace content.
 * Prevents rendering an empty "执行轨迹" stub or interactive chevron while a live turn
 * is still waiting for its first thought token or tool call.
 */
export function computeTraceGroupBodyState(
  input: TraceGroupBodyStateInput
): TraceGroupBodyState {
  const hasLiveThought = Boolean(input.isLive && (input.liveThought ?? "").trim().length > 0);
  const hasTraceBody = Boolean(
    (input.useTimelineLayout && input.segmentsCount > 0) ||
      input.collapsedEntriesCount > 0 ||
      hasLiveThought
  );
  return {
    hasLiveThought,
    hasTraceBody,
    effectiveExpanded: hasTraceBody && input.expanded,
  };
}
