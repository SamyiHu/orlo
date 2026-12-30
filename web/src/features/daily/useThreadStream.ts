import { useEffect, useRef } from "react";
import { api, appendAuthToken } from "../../api/client";
import { useI18n } from "../../i18n";
import { notifyDesktop } from "../../utils/desktopNotify";
import { formatPermissionNotificationLabel } from "../../utils/toolCallDescribe";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import {
  eventsToMessages,
  mergeSupervisorMessage,
  rawEventToMessage,
} from "../../utils/supervisorEvents";
import { formatCompactTokens } from "../../utils/contextWindow";
import { ActiveStreamSpeedMeter } from "../../utils/usageBarLayout";
import type { ConfigOptionItem } from "../../components/AgentComposer";
import type {
  BackgroundTaskItem,
  QueuedPromptItem,
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../../types";

export interface QueuedStateUpdateInput {
  queueRev?: number;
  queuedPrompts?: QueuedPromptItem[];
  queuedCount?: number;
  fallbackAdd?: QueuedPromptItem;
  fallbackRemoveId?: string;
}

export function applyQueuedStateUpdate(
  prev: SupervisorSessionDetail | null,
  queueRevRef: React.MutableRefObject<number>,
  incoming: QueuedStateUpdateInput
): SupervisorSessionDetail | null {
  if (!prev) return prev;
  if (typeof incoming.queueRev === "number" && Number.isFinite(incoming.queueRev)) {
    if (incoming.queueRev < queueRevRef.current) {
      return prev;
    }
    queueRevRef.current = incoming.queueRev;
  }
  if (Array.isArray(incoming.queuedPrompts)) {
    const nextList = incoming.queuedPrompts;
    const qlen =
      typeof incoming.queuedCount === "number" && Number.isFinite(incoming.queuedCount)
        ? incoming.queuedCount
        : nextList.length;
    return { ...prev, queued_count: qlen, queued_prompts: nextList };
  }
  const prevList = Array.isArray(prev.queued_prompts) ? prev.queued_prompts : [];
  let nextList = prevList;
  if (incoming.fallbackAdd) {
    const addItem = incoming.fallbackAdd;
    nextList = prevList.some((x) => x.id === addItem.id) ? prevList : [...prevList, addItem];
  } else if (incoming.fallbackRemoveId) {
    nextList = prevList.filter((x) => x.id !== incoming.fallbackRemoveId);
  }
  const qlen =
    typeof incoming.queuedCount === "number" && Number.isFinite(incoming.queuedCount)
      ? incoming.queuedCount
      : nextList.length;
  return { ...prev, queued_count: qlen, queued_prompts: nextList };
}

export const threadPermissionsCache = new Map<string, SupervisorPermission[]>();

export function samePermissionList(a: SupervisorPermission[], b: SupervisorPermission[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const pa = a[i];
    const pb = b[i];
    if (
      pa.request_id !== pb.request_id ||
      pa.tool_title !== pb.tool_title ||
      pa.purpose !== pb.purpose ||
      pa.privacy_warning !== pb.privacy_warning ||
      (pa.options?.length || 0) !== (pb.options?.length || 0)
    ) {
      return false;
    }
  }
  return true;
}

export interface UseThreadStreamOpts {
  activeThreadId: string | null;
  streamNonce: number;
  queueRevRef: React.MutableRefObject<number>;
  lastCancelAtRef: React.MutableRefObject<number>;
  thoughtPendingRef: React.MutableRefObject<string>;
  streamPendingRef: React.MutableRefObject<string>;
  streamRafRef: React.MutableRefObject<number | null>;
  flushPendingDeltas: () => void;
  refreshProjectContextRef: React.MutableRefObject<() => Promise<void>>;
  refreshThreadsRef: React.MutableRefObject<() => Promise<void>>;
  pendingRejectGuidanceRef: React.MutableRefObject<{ sessionId: string; text: string } | null>;
  setDetail: React.Dispatch<React.SetStateAction<SupervisorSessionDetail | null>>;
  setMessages: React.Dispatch<React.SetStateAction<SupervisorMessage[]>>;
  setHasMoreEarlier: React.Dispatch<React.SetStateAction<boolean>>;
  setPermissions: React.Dispatch<React.SetStateAction<SupervisorPermission[]>>;
  setConfigOptions: React.Dispatch<React.SetStateAction<ConfigOptionItem[]>>;
  setStreamBuf: React.Dispatch<React.SetStateAction<string>>;
  setThoughtBuf: React.Dispatch<React.SetStateAction<string>>;
  setTurning: React.Dispatch<React.SetStateAction<boolean>>;
  setStopping: React.Dispatch<React.SetStateAction<boolean>>;
  onSnapshotMessages?: (msgs: SupervisorMessage[]) => void;
  onLiveSpeedUpdate?: (tps: number | null, streaming: boolean) => void;
  onBgTaskUpdate?: (task: BackgroundTaskItem) => void;
  patchThreadTitle: (sessionId: string, title: string) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export function useThreadStream(opts: UseThreadStreamOpts) {
  const {
    activeThreadId,
    streamNonce,
    queueRevRef,
    lastCancelAtRef,
    thoughtPendingRef,
    streamPendingRef,
    streamRafRef,
    flushPendingDeltas,
    refreshProjectContextRef,
    refreshThreadsRef,
    pendingRejectGuidanceRef,
    setDetail,
    setMessages,
    setHasMoreEarlier,
    setPermissions,
    setConfigOptions,
    setStreamBuf,
    setThoughtBuf,
    setTurning,
    setStopping,
    onSnapshotMessages,
    onLiveSpeedUpdate,
    onBgTaskUpdate,
    patchThreadTitle,
    showToast,
  } = opts;
  const { pick } = useI18n();
  const pickRef = useRef(pick);
  pickRef.current = pick;

  useEffect(() => {
    queueRevRef.current = 0;
    if (!activeThreadId) {
      setDetail(null);
      setMessages([]);
      setPermissions([]);
      setConfigOptions([]);
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
      setStopping(false);
      onLiveSpeedUpdate?.(null, false);
      return;
    }

    const targetThreadSummary = useWorkbenchStore
      .getState()
      .threads.find((t) => t.session_id === activeThreadId);
    const cachedPerms = threadPermissionsCache.get(activeThreadId);
    const initialPerms =
      targetThreadSummary &&
      String(targetThreadSummary.status || "").toUpperCase() !== "WAITING_PERMISSION"
        ? []
        : cachedPerms && cachedPerms.length > 0
          ? cachedPerms
          : [];
    setPermissions((prev) => (samePermissionList(prev, initialPerms) ? prev : initialPerms));

    let disposed = false;
    const speedMeter = new ActiveStreamSpeedMeter();
    let lastDeltaChannel: "thought" | "message" | null = null;
    let lastSpeedEmitAt = 0;
    onLiveSpeedUpdate?.(null, false);
    const finalizeSpeed = () => {
      const tps = speedMeter.getTps();
      onLiveSpeedUpdate?.(tps, false);
      speedMeter.reset();
      lastDeltaChannel = null;
      lastSpeedEmitAt = 0;
    };
    const es = new EventSource(
      appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(activeThreadId)}/stream`)
    );
    es.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          const s = msg.session || msg;
          const initialMsgs: SupervisorMessage[] = msg.events
            ? eventsToMessages(msg.events)
            : msg.messages || [];
          onSnapshotMessages?.(initialMsgs);
          queueRevRef.current = typeof s.queue_rev === "number" && Number.isFinite(s.queue_rev) ? s.queue_rev : 0;
          setDetail({ ...s, live: Boolean(s.is_live ?? s.live) });
          setMessages(initialMsgs);
          setHasMoreEarlier(Boolean(msg.has_more_earlier));
          const nextPerms: SupervisorPermission[] = s.pending_permissions || msg.pending_permissions || [];
          threadPermissionsCache.set(activeThreadId, nextPerms);
          setPermissions((prev) => (samePermissionList(prev, nextPerms) ? prev : nextPerms));
          setConfigOptions(s.config_options || []);
          setTurning(s.status === "RUNNING" || Boolean(msg.turning));
          setStopping(false);
          setStreamBuf(typeof msg.live_message === "string" ? msg.live_message : "");
          setThoughtBuf(typeof msg.live_thought === "string" ? msg.live_thought : "");
          return;
        }
        if (msg.type === "delta" && msg.text) {
          if (Date.now() - lastCancelAtRef.current > 3500) {
            setTurning(true);
          }
          const deltaText = String(msg.text);
          const nowPerf = performance.now();
          const ch: "thought" | "message" = msg.channel === "thought" ? "thought" : "message";
          if (lastDeltaChannel !== null && lastDeltaChannel !== ch) {
            speedMeter.pauseBurst();
          }
          lastDeltaChannel = ch;
          // Paragraph-level buffered thought summaries (e.g. Gemini agy-acp) arrive in coarse bursts
          // rather than live token streams — pause interval anchoring instead of distorting live t/s.
          if (ch === "thought" && deltaText.length >= 80) {
            speedMeter.pauseBurst();
          } else {
            speedMeter.onChunk(deltaText, nowPerf);
            if (nowPerf - lastSpeedEmitAt >= 400) {
              const liveTps = speedMeter.getTps();
              if (liveTps !== null) {
                lastSpeedEmitAt = nowPerf;
                onLiveSpeedUpdate?.(liveTps, true);
              }
            }
          }
          if (msg.channel === "thought") {
            thoughtPendingRef.current += deltaText;
          } else {
            streamPendingRef.current += deltaText;
          }
          if (streamRafRef.current === null) {
            streamRafRef.current = window.setTimeout(flushPendingDeltas, 36);
          }
          return;
        }
        if (msg.type === "event" && msg.event) {
          const parsed = rawEventToMessage(msg.event);
          if (msg.event.kind === "user_message") {
            speedMeter.reset();
            lastDeltaChannel = null;
            lastSpeedEmitAt = 0;
          }
          if (msg.event.kind === "assistant_message") {
            streamPendingRef.current = "";
            if (!thoughtPendingRef.current && streamRafRef.current !== null) {
              window.clearTimeout(streamRafRef.current);
              streamRafRef.current = null;
            }
            setStreamBuf("");
          }
          if (msg.event.kind === "assistant_thought") {
            thoughtPendingRef.current = "";
            if (!streamPendingRef.current && streamRafRef.current !== null) {
              window.clearTimeout(streamRafRef.current);
              streamRafRef.current = null;
            }
            setThoughtBuf("");
          }
          if (
            msg.event.kind === "tool_call" ||
            msg.event.kind === "tool_call_update" ||
            msg.event.kind === "permission_request"
          ) {
            speedMeter.pauseBurst();
          }
          if (
            msg.event.kind === "permission_request" &&
            msg.event.payload?.request_id &&
            !msg.event.payload?.auto_approved
          ) {
            const perm = msg.event.payload as SupervisorPermission;
            setPermissions((prev) => {
              const next = [...prev.filter((p) => p.request_id !== perm.request_id), perm];
              threadPermissionsCache.set(activeThreadId, next);
              return next;
            });
            void notifyDesktop(
              "Orlo · 需要授权审批",
              `Agent 请求执行：${perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作"}（点击回到审批界面）`,
              {
                eventKind: "gateWait",
                dedupeKey: `perm:${perm.request_id}`,
                navigateTo: activeThreadId
                  ? {
                      kind: "thread_permission",
                      sessionId: activeThreadId,
                      requestId: perm.request_id,
                    }
                  : { kind: "inbox", filter: "pending_permission" },
              }
            );
          }
          if (msg.event.kind === "permission_decision" && msg.event.payload?.request_id) {
            setPermissions((prev) => {
              const next = prev.filter((p) => p.request_id !== msg.event.payload.request_id);
              threadPermissionsCache.set(activeThreadId, next);
              return next;
            });
          }
          if (msg.event.kind === "provider_switched" && msg.event.payload?.to_provider) {
            const nextPid = String(msg.event.payload.to_provider);
            setDetail((d) => (d ? { ...d, provider_id: nextPid, live: true } : d));
            void refreshThreadsRef.current();
          }
          if (msg.event.kind === "worktree_switched") {
            const nextWt = msg.event.payload?.to_worktree
              ? String(msg.event.payload.to_worktree)
              : null;
            const nextCwd = msg.event.payload?.cwd ? String(msg.event.payload.cwd) : undefined;
            setDetail((d) =>
              d
                ? {
                    ...d,
                    worktree_path: nextWt,
                    ...(nextCwd ? { cwd: nextCwd } : {}),
                  }
                : d
            );
            void refreshThreadsRef.current();
            void refreshProjectContextRef.current();
          }
          if (msg.event.kind === "prompt_queued") {
            const payload = msg.event.payload || {};
            const incoming = Array.isArray(payload.queued_prompts) ? payload.queued_prompts : undefined;
            const qlen = Number(
              incoming?.length ??
                payload.queued_count ??
                payload.position ??
                payload.queue_len ??
                1
            );
            const qid = String(payload.queue_id || `q_${Date.now()}`);
            const preview = String(payload.preview || "");
            setDetail((d) =>
              applyQueuedStateUpdate(d, queueRevRef, {
                queueRev: typeof payload.queue_rev === "number" ? payload.queue_rev : undefined,
                queuedPrompts: incoming,
                queuedCount: qlen,
                fallbackAdd: incoming ? undefined : { id: qid, text: preview, preview },
              })
            );
          }
          if (msg.event.kind === "turn_steered") {
            setTurning(true);
            setStopping(false);
          }
          if (msg.event.kind === "prompt_dequeued" || msg.event.kind === "prompt_queue_removed") {
            const payload = msg.event.payload || {};
            const incoming = Array.isArray(payload.queued_prompts) ? payload.queued_prompts : undefined;
            const qid = payload.queue_id ? String(payload.queue_id) : undefined;
            const rem = Number(
              incoming?.length ??
                payload.remaining_queue ??
                payload.queued_count ??
                0
            );
            setDetail((d) =>
              applyQueuedStateUpdate(d, queueRevRef, {
                queueRev: typeof payload.queue_rev === "number" ? payload.queue_rev : undefined,
                queuedPrompts: incoming,
                queuedCount: rem,
                fallbackRemoveId: incoming ? undefined : qid,
              })
            );
          }
          if (msg.event.kind === "delegation_event") {
            void useWorkbenchStore.getState().refreshDelegations();
          }
          if (
            msg.event.kind === "swarm_board_message" ||
            msg.event.kind === "swarm_member_state"
          ) {
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("wf:swarm_board_event", {
                  detail: {
                    kind: msg.event.kind,
                    parent_session_id: activeThreadId,
                    payload: msg.event.payload || {},
                  },
                })
              );
            }
            return;
          }
          if (msg.event.kind === "session_compacted") {
            const p = msg.event.payload || {};
            setDetail((d) => {
              if (!d) return d;
              const nextUsage: Record<string, any> = { ...(d.usage || {}) };
              delete nextUsage.used;
              delete nextUsage.last_step_input_tokens;
              delete nextUsage.last_turn_input_tokens;
              delete nextUsage.last_compacted_after_tokens;
              nextUsage.compacted = true;
              nextUsage.last_compacted_source =
                p.model_summarized || p.mode === "handoff" ? "handoff" : "rebuild";
              if (typeof p.before_tokens === "number" && p.before_tokens > 0) {
                nextUsage.last_compacted_before_tokens = p.before_tokens;
              }
              return {
                ...d,
                compacting: false,
                compaction_stage: null,
                compaction_mode: null,
                usage: nextUsage,
              };
            });
          }
          if (msg.event.kind === "native_compacted") {
            const p = msg.event.payload || {};
            const isDetected = p.source === "detected_drop";
            const b =
              typeof p.before_tokens === "number" && p.before_tokens > 0
                ? formatCompactTokens(p.before_tokens)
                : "";
            const a =
              typeof p.after_tokens === "number" && p.after_tokens > 0
                ? formatCompactTokens(p.after_tokens)
                : "";
            const spanZh = b && a ? `（${b} → ${a}）` : b ? `（压缩前 ${b}）` : "";
            const spanEn = b && a ? ` (${b} → ${a})` : b ? ` (from ${b})` : "";
            showToast(
              isDetected
                ? pickRef.current(
                    `检测到引擎自动压缩了上下文${spanZh}`,
                    `Engine auto-compaction detected${spanEn}`
                  )
                : pickRef.current(
                    `引擎已完成原生上下文压缩${spanZh}`,
                    `Engine completed native context compaction${spanEn}`
                  ),
              "info"
            );
          }
          if (msg.event.kind === "context_pressure") {
            const pct = Math.round(
              Number(msg.event.payload?.used_pct ?? msg.event.payload?.pct ?? 0)
            );
            const th = msg.event.payload?.auto_compact_threshold;
            const hintZh =
              typeof th === "number" && th > 0
                ? `（接近 ${formatCompactTokens(th)} 自动压缩线）`
                : "";
            const hintEn =
              typeof th === "number" && th > 0
                ? ` (near ~${formatCompactTokens(th)} auto-compact line)`
                : "";
            showToast(
              pickRef.current(
                `上下文占用已达 ${pct}%${hintZh}，可在底栏上下文面板压缩或输入 /compact`,
                `Context reached ${pct}%${hintEn} — compact from the footer bar or run /compact`
              ),
              "info"
            );
          }
          if (msg.event.kind === "hook_blocked") {
            const name = String(msg.event.payload?.hook_name || msg.event.payload?.hook_id || "Hook");
            showToast(`确定性 Hook 已拦截：${name}`, "info");
          }
          if (msg.event.kind === "turn_end") {
            const payload = msg.event.payload || {};
            if (Array.isArray(payload.queued_prompts) || typeof payload.queue_rev === "number") {
              setDetail((d) =>
                applyQueuedStateUpdate(d, queueRevRef, {
                  queueRev: typeof payload.queue_rev === "number" ? payload.queue_rev : undefined,
                  queuedPrompts: Array.isArray(payload.queued_prompts) ? payload.queued_prompts : undefined,
                  queuedCount: typeof payload.queued_count === "number" ? payload.queued_count : undefined,
                })
              );
            }
            setTurning(false);
            setStopping(false);
            finalizeSpeed();
            void refreshProjectContextRef.current();
            if (typeof document !== "undefined" && document.hidden) {
              void notifyDesktop("Orlo · 回复已完成", "Agent 已完成当前任务，点击返回查看结果。", {
                eventKind: "replyDone",
                navigateTo: activeThreadId
                  ? { kind: "thread", sessionId: activeThreadId }
                  : undefined,
              });
            }
          }
          if (
            parsed &&
            (parsed.kind === "turn_cancelled" ||
              parsed.content ||
              (parsed.attachments && parsed.attachments.length > 0))
          ) {
            setMessages((prev) => mergeSupervisorMessage(prev, parsed));
          }
          return;
        }
        if (msg.type === "permission_request" && msg.permission && !msg.permission.auto_approved) {
          const perm = msg.permission as SupervisorPermission;
          setPermissions((prev) => {
            const next = [...prev.filter((p) => p.request_id !== perm.request_id), perm];
            threadPermissionsCache.set(activeThreadId, next);
            return next;
          });
          void notifyDesktop(
            "Orlo · 需要授权审批",
            `Agent 请求执行：${formatPermissionNotificationLabel(perm)}（点击回到审批界面）`,
            {
              eventKind: "gateWait",
              dedupeKey: `perm:${perm.request_id}`,
              navigateTo: activeThreadId
                ? {
                    kind: "thread_permission",
                    sessionId: activeThreadId,
                    requestId: perm.request_id,
                  }
                : { kind: "inbox", filter: "pending_permission" },
            }
          );
          return;
        }
        if (msg.type === "config_options" && Array.isArray(msg.config_options)) {
          setConfigOptions(msg.config_options);
          return;
        }
        if (msg.type === "usage" && msg.usage) {
          setDetail((d) => (d ? { ...d, usage: msg.usage } : d));
          return;
        }
        if (msg.type === "session_capabilities") {
          setDetail((d) =>
            d
              ? {
                  ...d,
                  native_compact_supported: Boolean(msg.native_compact_supported),
                }
              : d
          );
          return;
        }
        if (msg.type === "compaction_state") {
          const st = String(msg.status || "");
          const stage = typeof msg.stage === "string" ? (msg.stage as any) : null;
          const mode = typeof msg.mode === "string" ? (msg.mode as any) : null;
          const isRunning = st === "in_progress" || st === "started";
          setDetail((d) =>
            d
              ? {
                  ...d,
                  compacting: isRunning,
                  compaction_stage: isRunning ? stage : null,
                  compaction_mode: isRunning ? mode : null,
                }
              : d
          );
          if (isRunning) {
            if (stage === "summarizing") {
              showToast(
                pickRef.current(
                  "正在提炼上下文摘要…",
                  "Summarizing context…"
                ),
                "info"
              );
            } else if (stage !== "rebuilding") {
              showToast(
                pickRef.current(
                  "正在压缩上下文…",
                  "Compacting context…"
                ),
                "info"
              );
            }
          } else if (st === "failed") {
            showToast(
              pickRef.current("上下文压缩未完成", "Context compaction did not complete"),
              "error"
            );
          }
          return;
        }
        if (msg.type === "bg_task_update" && msg.task) {
          onBgTaskUpdate?.(msg.task as BackgroundTaskItem);
          return;
        }
        if (msg.type === "policy" && msg.permission_policy) {
          setDetail((d) => (d ? { ...d, permission_policy: msg.permission_policy } : d));
          return;
        }
        if (msg.type === "title" && msg.title) {
          setDetail((d) => (d ? { ...d, title: msg.title } : d));
          if (activeThreadId) {
            patchThreadTitle(activeThreadId, String(msg.title));
          }
          return;
        }
        if (msg.type === "cancel_requested") {
          setStopping(true);
          return;
        }
        if (msg.type === "cancel_slow") {
          setStopping(true);
          showToast(
            msg.message || "引擎仍在执行中，再点一次红色停止按钮可强制中断",
            "info"
          );
          return;
        }
        if (msg.type === "status") {
          const nextRunning = msg.status === "RUNNING";
          setTurning(nextRunning);
          if (nextRunning) {
            speedMeter.reset();
            lastSpeedEmitAt = 0;
          } else {
            setStopping(false);
            if (speedMeter.getTps() !== null) finalizeSpeed();
          }
          setDetail((d) =>
            d
              ? {
                  ...d,
                  status: msg.status,
                  ...(typeof msg.live === "boolean" ? { live: msg.live } : {}),
                }
              : d
          );
          if (msg.status === "WAITING_PERMISSION") {
            void refreshThreadsRef.current();
          }
          if (msg.status === "READY") {
            setStreamBuf("");
            setThoughtBuf("");
            void refreshThreadsRef.current();
            const queued = pendingRejectGuidanceRef.current;
            if (queued && queued.sessionId === activeThreadId) {
              pendingRejectGuidanceRef.current = null;
              setTurning(true);
              void api
                .sendPrompt(activeThreadId, queued.text, null, false)
                .catch((err: any) => {
                  setTurning(false);
                  showToast(err?.message || "发送补充指令失败", "error");
                });
            }
          }
          if (msg.status === "CLOSED" || msg.status === "ERROR") {
            setDetail((d) =>
              d ? { ...d, live: false, status: msg.status, error: msg.error || d.error } : d
            );
            void refreshThreadsRef.current();
          }
          return;
        }
        if (msg.type === "closed") {
          setTurning(false);
          setStopping(false);
          setStreamBuf("");
          setThoughtBuf("");
          setDetail((d) => (d ? { ...d, live: false, status: "CLOSED" } : d));
          void refreshThreadsRef.current();
          es.close();
        }
      } catch {
        // ignore keepalive
      }
    };
    return () => {
      disposed = true;
      if (streamRafRef.current !== null) {
        window.clearTimeout(streamRafRef.current);
        streamRafRef.current = null;
      }
      es.close();
    };
  }, [activeThreadId, streamNonce]);
}
