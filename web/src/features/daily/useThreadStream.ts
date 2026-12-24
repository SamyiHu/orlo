import { useEffect } from "react";
import { api, appendAuthToken } from "../../api/client";
import { notifyDesktop } from "../../utils/desktopNotify";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import {
  eventsToMessages,
  mergeSupervisorMessage,
  rawEventToMessage,
} from "../../utils/supervisorEvents";
import { estimateStreamTokens } from "../../utils/usageBarLayout";
import type { ConfigOptionItem } from "../../components/AgentComposer";
import type {
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../../types";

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
  patchThreadTitle: (sessionId: string, title: string) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export function useThreadStream(opts: UseThreadStreamOpts) {
  const {
    activeThreadId,
    streamNonce,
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
    patchThreadTitle,
    showToast,
  } = opts;

  useEffect(() => {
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
    let firstDeltaAt = 0;
    let streamedTokens = 0;
    let lastSpeedEmitAt = 0;
    onLiveSpeedUpdate?.(null, false);
    const finalizeSpeed = () => {
      if (firstDeltaAt > 0 && streamedTokens > 0) {
        const elapsedSec = Math.max(0.15, (performance.now() - firstDeltaAt) / 1000);
        const tps = Math.round(Math.min(2000, Math.max(0.1, streamedTokens / elapsedSec)) * 10) / 10;
        onLiveSpeedUpdate?.(tps, false);
      } else {
        onLiveSpeedUpdate?.(null, false);
      }
      firstDeltaAt = 0;
      streamedTokens = 0;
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
          if (firstDeltaAt === 0) {
            firstDeltaAt = nowPerf;
            streamedTokens = 0;
            lastSpeedEmitAt = 0;
          }
          streamedTokens += estimateStreamTokens(deltaText);
          const elapsedSec = (nowPerf - firstDeltaAt) / 1000;
          if (elapsedSec >= 0.2 && nowPerf - lastSpeedEmitAt >= 180) {
            lastSpeedEmitAt = nowPerf;
            const liveTps =
              Math.round(Math.min(2000, Math.max(0.1, streamedTokens / elapsedSec)) * 10) / 10;
            onLiveSpeedUpdate?.(liveTps, true);
          }
          if (msg.channel === "thought") {
            thoughtPendingRef.current += deltaText;
          } else {
            streamPendingRef.current += deltaText;
          }
          if (streamRafRef.current === null) {
            streamRafRef.current = requestAnimationFrame(flushPendingDeltas);
          }
          return;
        }
        if (msg.type === "event" && msg.event) {
          const parsed = rawEventToMessage(msg.event);
          if (msg.event.kind === "assistant_message") {
            streamPendingRef.current = "";
            setStreamBuf("");
          }
          if (msg.event.kind === "assistant_thought") {
            thoughtPendingRef.current = "";
            setThoughtBuf("");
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
              `Agent 请求执行：${perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作"}`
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
          if (msg.event.kind === "turn_end") {
            setTurning(false);
            setStopping(false);
            finalizeSpeed();
            void refreshProjectContextRef.current();
            if (typeof document !== "undefined" && document.hidden) {
              void notifyDesktop("Orlo · 回复已完成", "Agent 已完成当前任务，点击返回查看结果。");
            }
          }
          if (parsed && (parsed.content || (parsed.attachments && parsed.attachments.length > 0))) {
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
            `Agent 请求执行：${perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作"}`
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
          if (!nextRunning) {
            setStopping(false);
            if (firstDeltaAt > 0) finalizeSpeed();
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
      es.close();
    };
  }, [activeThreadId, streamNonce]);
}
