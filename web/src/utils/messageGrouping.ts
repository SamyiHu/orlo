import type { SupervisorMessage } from "../types";

export interface TraceGroupBlock {
  type: "trace";
  id: string;
  items: SupervisorMessage[];
  startTs?: string;
  endTs?: string;
  providerId?: string;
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
  | { type: "assistant"; msg: SupervisorMessage; origIdx: number; providerId?: string }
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
  fallbackProviderId?: string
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

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const isTraceItem =
      m.role === "thought" || m.kind === "thought" || m.role === "tool" || m.kind === "tool_call";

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
      if (!currentTrace) {
        currentTrace = {
          type: "trace",
          id: `trace-${m.id ?? i}`,
          items: [m],
          startTs: m.created_at,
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
  return blocks;
}
