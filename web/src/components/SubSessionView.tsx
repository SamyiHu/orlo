import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  GitBranch,
  Loader2,
  MessageSquare,
  Pencil,
  Square,
  Trash2,
  XCircle,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { EMPTY_THREAD_DRAFT, useWorkbenchStore } from "../stores/workbenchStore";
import type {
  AcpProviderInfo,
  DelegationItem,
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../types";
import { eventsToMessages, mergeSupervisorMessage, rawEventToMessage } from "../utils/supervisorEvents";
import { groupMessagesForRender } from "../utils/messageGrouping";
import {
  cacheHitScopeLabel,
  cacheHitToneHint,
  extractCacheBreakdown,
} from "../utils/usageBarLayout";
import { parseUserMessageContent } from "../utils/userMessageContext";
import type { TraceDisplayMode } from "../utils/uiPrefs";
import { AgentComposer, type ContextChip } from "./AgentComposer";
import { AgentStepsFloatingOverlay } from "./AgentStepsCard";
import { AssistantMessageItem } from "./AssistantMessageItem";
import { MiniRing } from "./ContextUsagePopover";
import { HarnessAvatar } from "./HarnessAvatar";
import { CacheIndicator } from "./MiniCacheMeter";
import { PermissionApprovalCard, usePermissionDockFlash } from "./PermissionApprovalCard";
import { TurnTraceGroup } from "./TurnTraceGroup";
import { UserMessageContextChips } from "./UserMessageContextChips";
import { ChatOverlayScrollbar } from "../features/daily/ChatOverlayScrollbar";
import { resolveProviderDisplayName } from "../utils/providerIdentity";
import { useI18n } from "../i18n";

export interface SubSessionViewProps {
  parentSessionId: string | null;
  parentTitle: string;
  subSessionId: string;
  delegation: DelegationItem | null;
  siblings: DelegationItem[];
  traceDisplayMode: TraceDisplayMode;
  projectId?: string;
  worktreePath?: string;
  backLabel?: string;
  railTitle?: string;
  onBack: () => void;
  onSelectSibling: (subSessionId: string) => void;
  onStopDelegation: (dlg: DelegationItem) => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function splitRoleInstruction(rawText: string): { instruction: string; task: string } {
  const clean = String(rawText || "").trim();
  const match = clean.match(/^\[角色\/分组指令\]\s*([\s\S]*?)\s*\[任务\]\s*([\s\S]*)$/);
  if (!match) {
    return { instruction: "", task: clean };
  }
  return {
    instruction: match[1].trim(),
    task: match[2].trim(),
  };
}

function formatStatusLabel(status: string, pick: (zh: string, en: string) => string): string {
  const s = String(status || "").toLowerCase();
  if (s === "pending") return pick("待执行", "Pending");
  if (s === "running") return pick("运行中", "Running");
  if (s === "completed" || s === "ready" || s === "succeeded" || s === "done") return pick("已完成", "Done");
  if (s === "failed" || s === "error") return pick("已失败", "Failed");
  if (s === "stopped" || s === "cancelled" || s === "canceled") return pick("已停止", "Stopped");
  return status || pick("已完成", "Done");
}

function extractModelFromDetail(
  detail: SupervisorSessionDetail | null,
  delegation: DelegationItem | null
): string {
  if (delegation?.model && delegation.model.trim()) return delegation.model.trim();
  const sess = ((detail as any)?.session || detail) as any;
  const opts = Array.isArray(sess?.config_options) ? sess.config_options : [];
  const modelOpt = opts.find((o: any) => o?.id === "model" || o?.category === "model");
  if (modelOpt) {
    const cur = String(modelOpt.currentValue || modelOpt.value || "").trim();
    const list = Array.isArray(modelOpt.options) ? modelOpt.options : [];
    const hit = list.find((c: any) => String(c?.value || "") === cur);
    if (hit?.name) return String(hit.name).trim();
    if (cur) return cur;
  }
  const pid = delegation?.provider_id || sess?.provider_id || "subagent";
  return String(pid).replace(/-acp$/i, "");
}

function formatElapsed(delegation: DelegationItem | null, nowMs: number): string {
  if (!delegation) return "";
  if (typeof delegation.duration_ms === "number" && delegation.duration_ms > 0 && delegation.status !== "running") {
    const sec = Math.max(1, Math.round(delegation.duration_ms / 1000));
    if (sec < 60) return `${sec}s`;
    return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  }
  const startMs =
    delegation.started_at_ms > 0 ? delegation.started_at_ms : Date.parse(delegation.started_at || "");
  if (!startMs || !Number.isFinite(startMs)) return "";
  const endMs = delegation.finished_at ? Date.parse(delegation.finished_at) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${rem}s`;
}

function cleanRailPreview(raw: string): string {
  const parsed = splitRoleInstruction(raw);
  const src = parsed.task || raw;
  return String(src || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#+\s*/g, "")
    .trim();
}

function formatProviderAndModel(
  providerId: string,
  modelLabel: string,
  providers?: ReadonlyArray<AcpProviderInfo> | null,
  isEn = false
): {
  acp: string;
  model: string;
  combined: string;
} {
  const rawPid = String(providerId || "subagent").trim() || "subagent";
  const acp =
    rawPid === "subagent"
      ? isEn
        ? "Subagent"
        : "子代理"
      : resolveProviderDisplayName(rawPid, providers, isEn);
  const model = String(modelLabel || "").trim();
  const acpShort = rawPid.replace(/-acp$/i, "").toLowerCase();
  const sameAsAcp =
    !model ||
    model.toLowerCase() === rawPid.toLowerCase() ||
    model.toLowerCase() === acp.toLowerCase() ||
    model.toLowerCase() === acpShort;
  return {
    acp,
    model: sameAsAcp ? "" : model,
    combined: sameAsAcp ? acp : `${acp} · ${model}`,
  };
}

function formatTokCompact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "--";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) {
    const k = n / 1_000;
    return k >= 100 ? `${Math.round(k)}K` : `${k.toFixed(1)}K`;
  }
  return `${Math.round(n)}`;
}

export const SubSessionView: React.FC<SubSessionViewProps> = ({
  parentSessionId,
  parentTitle,
  subSessionId,
  delegation,
  siblings,
  traceDisplayMode,
  projectId,
  worktreePath,
  backLabel,
  railTitle,
  onBack,
  onSelectSibling,
  onStopDelegation,
  showToast,
}) => {
  const { isEn, pick } = useI18n();
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);
  const [detail, setDetail] = useState<SupervisorSessionDetail | null>(null);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [permissions, setPermissions] = useState<SupervisorPermission[]>([]);
  const subPermDockRef = useRef<HTMLDivElement | null>(null);
  const flashingPermId = usePermissionDockFlash(subSessionId, permissions, subPermDockRef);
  const [liveThought, setLiveThought] = useState("");
  const [liveMessage, setLiveMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [viewMode, setViewMode] = useState<"chat" | "raw">("chat");
  const [instructionOpen, setInstructionOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [copiedRaw, setCopiedRaw] = useState(false);
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [steeringQueueId, setSteeringQueueId] = useState<string | null>(null);
  const [removingQueueId, setRemovingQueueId] = useState<string | null>(null);
  const subDraftKey = `sub:${subSessionId}`;
  const subDraft =
    useWorkbenchStore((s) => s.composerDrafts[subDraftKey]) || EMPTY_THREAD_DRAFT;
  const setThreadDraftText = useWorkbenchStore((s) => s.setThreadDraftText);
  const setThreadDraftChips = useWorkbenchStore((s) => s.setThreadDraftChips);
  const draft = subDraft.text;
  const draftChips = subDraft.chips;
  const setDraft = useCallback(
    (next: string | ((prev: string) => string)) => setThreadDraftText(subDraftKey, next),
    [subDraftKey, setThreadDraftText]
  );
  const setDraftChips = useCallback(
    (next: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])) =>
      setThreadDraftChips(subDraftKey, next),
    [subDraftKey, setThreadDraftChips]
  );
  const [sendingSteer, setSendingSteer] = useState(false);
  const [localSteerLive, setLocalSteerLive] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cachePopoverOpen, setCachePopoverOpen] = useState(false);
  const [cacheCoords, setCacheCoords] = useState<{ bottom: number; left: number }>({ bottom: 48, left: 16 });

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cacheTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cachePopoverRef = useRef<HTMLDivElement | null>(null);
  const sessionObj = ((detail as any)?.session || detail) as Partial<SupervisorSessionDetail> | null;
  const isLive = Boolean((sessionObj as any)?.is_live ?? sessionObj?.live);
  const sessionStatus = String(sessionObj?.status || "").toUpperCase();
  const isRunning =
    localSteerLive ||
    delegation?.status === "running" ||
    sessionStatus === "RUNNING" ||
    sessionStatus === "WAITING_PERMISSION";
  const resolvedStatus = isRunning
    ? "running"
    : sessionStatus === "ERROR"
      ? "failed"
      : delegation?.status || "completed";
  const providerId = String(delegation?.provider_id || sessionObj?.provider_id || "subagent").trim() || "subagent";
  const modelLabel = useMemo(() => extractModelFromDetail(detail, delegation), [detail, delegation]);
  const identity = useMemo(
    () => formatProviderAndModel(providerId, modelLabel, acpProviders, isEn),
    [acpProviders, isEn, providerId, modelLabel]
  );
  const roleLabel = delegation?.role || pick("子委派", "Subagent");
  const elapsed = formatElapsed(delegation, nowMs);

  // Initial snapshot load
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadErr("");
    setDetail(null);
    setMessages([]);
    setPermissions([]);
    setQueueCollapsed(false);
    setLiveThought("");
    setLiveMessage("");
    setLocalSteerLive(false);
    setInstructionOpen(false);
    setAutoFollow(delegation?.status === "running");
    setShowJumpBottom(false);
    const sc = scrollRef.current;
    if (sc) sc.scrollTop = 0;
    void api
      .getSession(subSessionId)
      .then((res) => {
        if (cancelled) return;
        const sess = (res as any)?.session || res;
        setDetail({ ...res, ...sess, live: Boolean(sess?.is_live ?? sess?.live) });
        const initPerms = Array.isArray((res as any)?.pending_permissions)
          ? (res as any).pending_permissions
          : Array.isArray(sess?.pending_permissions)
            ? sess.pending_permissions
            : [];
        setPermissions(initPerms.filter((p: any) => p && !p.auto_approved));
        const initialMsgs = Array.isArray(res?.events)
          ? eventsToMessages(res.events)
          : Array.isArray(res?.messages)
            ? res.messages
            : [];
        setMessages(initialMsgs);
        setLiveThought(typeof (res as any)?.live_thought === "string" ? (res as any).live_thought : "");
        setLiveMessage(typeof (res as any)?.live_message === "string" ? (res as any).live_message : "");
        setLoadErr("");
      })
      .catch((err: any) => {
        if (cancelled) return;
        setLoadErr(err?.message || "读取子会话失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subSessionId]);

  // Open SSE stream strictly while live, running, or actively steering (avoids 404 console errors on closed history)
  const shouldStream = Boolean(subSessionId && (isRunning || isLive || localSteerLive));
  useEffect(() => {
    if (!shouldStream) return;
    let disposed = false;
    const es = new EventSource(
      appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(subSessionId)}/stream`)
    );
    es.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          const s = msg.session || msg;
          setDetail((prev) => ({ ...(prev || {}), ...s, live: Boolean(s.is_live ?? s.live) }));
          const snapPerms = Array.isArray(msg.pending_permissions)
            ? msg.pending_permissions
            : Array.isArray(s?.pending_permissions)
              ? s.pending_permissions
              : null;
          if (snapPerms) {
            setPermissions(snapPerms.filter((p: any) => p && !p.auto_approved));
          }
          const initMsgs = Array.isArray(msg.events)
            ? eventsToMessages(msg.events)
            : Array.isArray(msg.messages)
              ? msg.messages
              : [];
          setMessages(initMsgs);
          setLiveThought(typeof msg.live_thought === "string" ? msg.live_thought : "");
          setLiveMessage(typeof msg.live_message === "string" ? msg.live_message : "");
          return;
        }
        if (msg.type === "delta" && msg.text) {
          const chunk = String(msg.text);
          if (msg.channel === "thought") {
            setLiveThought((p) => p + chunk);
          } else {
            setLiveMessage((p) => p + chunk);
          }
          return;
        }
        if (msg.type === "status" && msg.status) {
          const nextSt = String(msg.status);
          setDetail((prev) => (prev ? { ...prev, status: nextSt, live: nextSt !== "CLOSED" } : prev));
          if (nextSt !== "RUNNING") {
            setLiveThought("");
            setLiveMessage("");
            setLocalSteerLive(false);
          }
          return;
        }
        if (msg.type === "usage" && msg.usage) {
          setDetail((prev) => (prev ? { ...prev, usage: msg.usage } : prev));
          return;
        }
        if (msg.type === "permission_request" && msg.permission && !msg.permission.auto_approved) {
          const perm = msg.permission as SupervisorPermission;
          setPermissions((prev) => [...prev.filter((p) => p.request_id !== perm.request_id), perm]);
          return;
        }
        if (msg.type === "event" && msg.event) {
          const kind = String(msg.event.kind || "");
          const payload = msg.event.payload || {};
          if (kind === "permission_request" && payload.request_id && !payload.auto_approved) {
            const perm = payload as SupervisorPermission;
            setPermissions((prev) => [...prev.filter((p) => p.request_id !== perm.request_id), perm]);
          }
          if (kind === "permission_resolved" && payload.request_id) {
            setPermissions((prev) => prev.filter((p) => p.request_id !== String(payload.request_id)));
          }
          if (
            kind === "prompt_queued" ||
            kind === "prompt_dequeued" ||
            kind === "prompt_queue_removed" ||
            (kind === "turn_end" && Array.isArray(payload.queued_prompts))
          ) {
            setDetail((prev) => {
              if (!prev) return prev;
              if (Array.isArray(payload.queued_prompts)) {
                return {
                  ...prev,
                  queued_prompts: payload.queued_prompts,
                  queued_count: payload.queued_prompts.length,
                };
              }
              if ((kind === "prompt_dequeued" || kind === "prompt_queue_removed") && payload.queue_id) {
                const filtered = (prev.queued_prompts || []).filter(
                  (x) => x.id !== String(payload.queue_id)
                );
                return { ...prev, queued_prompts: filtered, queued_count: filtered.length };
              }
              return prev;
            });
          }
          const parsed = rawEventToMessage(msg.event);
          if (kind === "assistant_message") setLiveMessage("");
          if (kind === "thought") setLiveThought("");
          if (parsed && (parsed.kind === "turn_cancelled" || parsed.content || parsed.toolCall)) {
            setMessages((prev) => mergeSupervisorMessage(prev, parsed));
          }
        }
      } catch {
        // ignore malformed frame
      }
    };
    es.onerror = () => {
      if (!disposed) {
        es.close();
      }
    };
    return () => {
      disposed = true;
      es.close();
    };
  }, [subSessionId, shouldStream]);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const groupedBlocks = useMemo(
    () =>
      groupMessagesForRender(
        messages,
        delegation?.provider_id || sessionObj?.provider_id || "subagent",
        traceDisplayMode
      ),
    [messages, delegation?.provider_id, sessionObj?.provider_id, traceDisplayMode]
  );

  const rawLines = useMemo(() => {
    const out: string[] = [];
    for (const m of messages) {
      if (m.role === "user") {
        const txt = String(m.content || "").trim();
        if (txt) {
          for (const ln of txt.split(/\r?\n/)) out.push(`[任务] ${ln}`);
        }
      } else if (m.role === "thought" || m.kind === "thought") {
        const txt = String(m.content || "").trim();
        if (txt) out.push(`[思考] ${txt.replace(/\r?\n/g, " ")}`);
      } else if (m.role === "tool" || m.kind === "tool_call") {
        const title = String(m.toolCall?.title || m.content || "tool");
        const st = String(m.toolCall?.status || "");
        out.push(st ? `[工具] ${title} (${st})` : `[工具] ${title}`);
      } else if (m.role === "assistant") {
        const txt = String(m.content || "").trim();
        if (txt) {
          for (const ln of txt.split(/\r?\n/)) out.push(`[输出] ${ln}`);
        }
      }
    }
    return out;
  }, [messages]);

  useEffect(() => {
    if (!autoFollow || !isRunning) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [groupedBlocks.length, liveThought, liveMessage, rawLines.length, autoFollow, isRunning, viewMode]);

  const handleStop = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    try {
      if (delegation) {
        await onStopDelegation(delegation);
      } else {
        await api.stopDelegation(subSessionId, subSessionId);
      }
      showToast(pick("已发送停止指令到子会话", "Sent stop signal to sub-session"), "info");
    } catch (err: any) {
      showToast(err?.message || pick("停止子会话失败", "Failed to stop sub-session"), "error");
    } finally {
      setStopping(false);
    }
  }, [stopping, delegation, onStopDelegation, pick, subSessionId, showToast]);

  const handleCopyRaw = useCallback(() => {
    if (rawLines.length === 0) return;
    void navigator.clipboard?.writeText(rawLines.join("\n")).then(() => {
      setCopiedRaw(true);
      window.setTimeout(() => setCopiedRaw(false), 1200);
    });
  }, [rawLines]);

  const handleCopyAssistant = useCallback(
    (text: string) => {
      const clean = String(text || "").trim();
      if (!clean) return;
      void navigator.clipboard?.writeText(clean).then(() => {
        showToast(pick("已复制到剪贴板", "Copied to clipboard"), "ok");
      });
    },
    [pick, showToast]
  );

  const handleCopyUser = useCallback(
    (text: string) => {
      const clean = String(text || "").trim();
      if (!clean) return;
      void navigator.clipboard?.writeText(clean).then(() => {
        showToast(pick("已复制消息", "Message copied"), "ok");
      });
    },
    [pick, showToast]
  );

  const handleSendSteer = useCallback(
    async (composedText: string, rawText?: string, sentChips?: ContextChip[]) => {
      const text = composedText.trim();
      if (!text || sendingSteer || !subSessionId) return;
      const originSubKey = `sub:${subSessionId}`;
      const deliveryMode: "queue" | "steer" = isRunning ? "queue" : "steer";
      setSendingSteer(true);
      if (!isRunning) {
        setLocalSteerLive(true);
        setAutoFollow(true);
      }
      try {
        const res = await api.steerSubagent(subSessionId, text, deliveryMode);
        const nextSess = res?.session || null;
        setDetail((prev) => ({
          ...(prev || {}),
          ...(nextSess || {}),
          ...(Array.isArray(res?.queued_prompts)
            ? { queued_prompts: res.queued_prompts, queued_count: res.queued_prompts.length }
            : {}),
          status: deliveryMode === "steer" ? "RUNNING" : prev?.status || "RUNNING",
          live: true,
        }));
        try {
          const snap = await api.getSession(subSessionId);
          const sess = (snap as any)?.session || snap;
          setDetail({ ...snap, ...sess, live: Boolean(sess?.is_live ?? sess?.live ?? true) });
          const freshMsgs = Array.isArray(snap?.events)
            ? eventsToMessages(snap.events)
            : Array.isArray(snap?.messages)
              ? snap.messages
              : [];
          if (freshMsgs.length > 0) setMessages(freshMsgs);
        } catch {
          // SSE stream will continue hydrating live events
        }
      } catch (err: any) {
        const store = useWorkbenchStore.getState();
        const cur = store.composerDrafts[originSubKey];
        if (!cur || (!cur.text.trim() && cur.chips.length === 0)) {
          if (rawText !== undefined && rawText) store.setThreadDraftText(originSubKey, rawText);
          if (sentChips && sentChips.length > 0) store.setThreadDraftChips(originSubKey, sentChips);
        }
        if (!isRunning) setLocalSteerLive(false);
        showToast(err?.message || pick("发送子会话指令失败", "Failed to send message"), "error");
      } finally {
        setSendingSteer(false);
      }
    },
    [isRunning, pick, sendingSteer, subSessionId, showToast]
  );

  const handleSteerQueued = useCallback(
    async (queueId: string) => {
      if (!subSessionId || steeringQueueId) return;
      setSteeringQueueId(queueId);
      setLocalSteerLive(true);
      setAutoFollow(true);
      try {
        const res: any = await api.steerQueuedPrompt(subSessionId, queueId);
        setDetail((prev) => {
          if (!prev) return prev;
          const nextList = Array.isArray(res?.queued_prompts)
            ? res.queued_prompts
            : (prev.queued_prompts || []).filter((q) => q.id !== queueId);
          return { ...prev, queued_prompts: nextList, queued_count: nextList.length };
        });
      } catch (err: any) {
        showToast(err?.message || pick("插队发送失败", "Failed to steer message"), "error");
      } finally {
        setSteeringQueueId(null);
      }
    },
    [pick, showToast, steeringQueueId, subSessionId]
  );

  const handleRemoveQueued = useCallback(
    async (queueId: string) => {
      if (!subSessionId || removingQueueId === queueId) return;
      setRemovingQueueId(queueId);
      try {
        const res: any = await api.removeQueuedPrompt(subSessionId, queueId);
        setDetail((prev) => {
          if (!prev) return prev;
          const nextList = Array.isArray(res?.queued_prompts)
            ? res.queued_prompts
            : (prev.queued_prompts || []).filter((q) => q.id !== queueId);
          return { ...prev, queued_prompts: nextList, queued_count: nextList.length };
        });
      } catch (err: any) {
        showToast(err?.message || pick("移除排队消息失败", "Failed to remove queued message"), "error");
      } finally {
        setRemovingQueueId(null);
      }
    },
    [pick, removingQueueId, showToast, subSessionId]
  );

  const handleEditQueued = useCallback(
    async (item: { id: string; text: string }) => {
      if (!subSessionId || removingQueueId === item.id || steeringQueueId === item.id) return;
      setRemovingQueueId(item.id);
      try {
        const res: any = await api.removeQueuedPrompt(subSessionId, item.id);
        setDetail((prev) => {
          if (!prev) return prev;
          const nextList = Array.isArray(res?.queued_prompts)
            ? res.queued_prompts
            : (prev.queued_prompts || []).filter((q) => q.id !== item.id);
          return { ...prev, queued_prompts: nextList, queued_count: nextList.length };
        });
        setDraft((cur) => (cur.trim() ? `${cur.trim()}\n${item.text}` : item.text));
      } catch (err: any) {
        showToast(err?.message || pick("撤回编辑失败", "Failed to recall message"), "error");
      } finally {
        setRemovingQueueId(null);
      }
    },
    [pick, removingQueueId, setDraft, showToast, steeringQueueId, subSessionId]
  );

  const handleResolvePermission = useCallback(
    (perm: SupervisorPermission, optionId: string, guidance?: string) => {
      if (!subSessionId) return;
      const isReject = optionId === "__cancel__" || optionId.toLowerCase().includes("reject");
      setPermissions((prev) => prev.filter((p) => p.request_id !== perm.request_id));
      void api
        .resolvePermission(
          subSessionId,
          perm.request_id,
          optionId === "__cancel__" ? undefined : optionId,
          optionId === "__cancel__"
        )
        .then(() => {
          if (isReject && guidance?.trim()) {
            void api.steerSubagent(subSessionId, guidance.trim(), "steer").catch(() => {});
          }
        })
        .catch((err: any) => {
          showToast(err?.message || pick("权限响应失败", "Permission action failed"), "error");
        });
    },
    [pick, showToast, subSessionId]
  );

  const activeUsage = sessionObj?.usage ?? delegation?.usage ?? null;
  const usageUsedNum =
    typeof activeUsage?.used === "number" && activeUsage.used > 0 ? activeUsage.used : null;
  const usageSizeNum =
    typeof activeUsage?.size === "number" && activeUsage.size > 0 ? activeUsage.size : null;
  const usageUsed = usageUsedNum !== null ? formatTokCompact(usageUsedNum) : null;
  const usagePct =
    usageUsedNum !== null && usageSizeNum !== null
      ? Math.min(100, Math.round((usageUsedNum / usageSizeNum) * 100))
      : null;
  const usageTone: "default" | "good" | "warn" | "danger" =
    usagePct !== null ? (usagePct >= 85 ? "danger" : usagePct >= 65 ? "warn" : "default") : "default";
  const cacheBreakdown = useMemo(
    () => extractCacheBreakdown(sessionObj?.usage) ?? extractCacheBreakdown(delegation?.usage),
    [sessionObj?.usage, delegation?.usage]
  );
  const cachePct = cacheBreakdown
    ? cacheBreakdown.isWarmup
      ? pick("预热", "Warm")
      : `${Math.round(cacheBreakdown.pct)}%`
    : null;
  const queuedList = detail?.queued_prompts || [];

  useEffect(() => {
    setCachePopoverOpen(false);
  }, [subSessionId]);

  const updateCachePopoverPos = useCallback(() => {
    const el = cacheTriggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const popW = Math.min(292, window.innerWidth - 24);
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    setCacheCoords({ bottom, left });
  }, []);

  useLayoutEffect(() => {
    if (!cachePopoverOpen) return;
    updateCachePopoverPos();
    const pop = cachePopoverRef.current;
    if (pop && typeof (pop as any).showPopover === "function") {
      try {
        (pop as any).showPopover();
      } catch {
        // already open
      }
    }
    const onResize = () => updateCachePopoverPos();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
      if (pop && typeof (pop as any).hidePopover === "function") {
        try {
          (pop as any).hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [cachePopoverOpen, updateCachePopoverPos]);

  useEffect(() => {
    if (!cachePopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (
        cachePopoverRef.current &&
        !cachePopoverRef.current.contains(t) &&
        cacheTriggerRef.current &&
        !cacheTriggerRef.current.contains(t)
      ) {
        setCachePopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setCachePopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [cachePopoverOpen]);

  const navigableSiblings = useMemo(
    () => siblings.filter((s) => Boolean(s.sub_session_id)),
    [siblings]
  );
  const showSiblingRail = siblings.length > 1;
  const activeSiblingIdx = useMemo(
    () => navigableSiblings.findIndex((s) => s.sub_session_id === subSessionId),
    [navigableSiblings, subSessionId]
  );
  const railSummary = useMemo(() => {
    let running = 0;
    let done = 0;
    let failed = 0;
    let pending = 0;
    for (const s of siblings) {
      const st = String(s.status || "").toLowerCase();
      if (st === "pending" || !s.sub_session_id) pending += 1;
      else if (st === "running") running += 1;
      else if (st === "failed" || st === "error" || st === "stopped" || st === "cancelled" || st === "canceled") failed += 1;
      else done += 1;
    }
    return { running, done, failed, pending, total: siblings.length };
  }, [siblings]);

  // Promote first user delegation prompt (or delegation.prompt_preview fallback) into the top Mission Brief card
  const briefData = useMemo(() => {
    const fallbackPrompt = String(delegation?.prompt_preview || "").trim();
    const fallbackParsed = fallbackPrompt ? splitRoleInstruction(fallbackPrompt) : { instruction: "", task: "" };
    const firstBlock = groupedBlocks[0];
    if (firstBlock && firstBlock.type === "user") {
      const parsed = splitRoleInstruction(firstBlock.msg.content || "");
      return {
        promotedFirstUser: true,
        instruction: parsed.instruction || fallbackParsed.instruction,
        task: parsed.task || firstBlock.msg.content || fallbackPrompt,
      };
    }
    if (fallbackPrompt) {
      return {
        promotedFirstUser: false,
        instruction: fallbackParsed.instruction,
        task: fallbackParsed.task || fallbackPrompt,
      };
    }
    return {
      promotedFirstUser: false,
      instruction: "",
      task: "",
    };
  }, [groupedBlocks, delegation?.prompt_preview]);

  // Identify final assistant block to frame cleanly as the Handover Deliverable card
  const lastAssistantBlockIdx = useMemo(() => {
    for (let i = groupedBlocks.length - 1; i >= 0; i--) {
      if (groupedBlocks[i].type === "assistant") return i;
    }
    return -1;
  }, [groupedBlocks]);

  const fallbackDeliverableText = useMemo(() => {
    if (lastAssistantBlockIdx >= 0 || liveMessage) return "";
    return String(delegation?.result_preview || "").trim();
  }, [lastAssistantBlockIdx, liveMessage, delegation?.result_preview]);

  const prevSibling = activeSiblingIdx > 0 ? navigableSiblings[activeSiblingIdx - 1] : null;
  const nextSibling =
    activeSiblingIdx >= 0 && activeSiblingIdx < navigableSiblings.length - 1
      ? navigableSiblings[activeSiblingIdx + 1]
      : null;

  return (
    <div
      className={`ade-subsession-view${showSiblingRail ? " has-rail" : ""}`}
      data-testid="subsession-view"
    >
      <header className="ade-header ade-subsession-header">
        <div className="ade-header-left ade-subsession-header-left">
          <button
            type="button"
            className="btn btn-xs btn-ghost ade-subsession-back"
            data-testid="subsession-back-btn"
            title={
              backLabel
                ? `${backLabel}${parentTitle ? ` · ${parentTitle}` : ""} (Esc)`
                : pick(
                    `返回主会话「${parentTitle || parentSessionId || "主会话"}」(Esc)`,
                    `Back to "${parentTitle || parentSessionId || "Main Thread"}" (Esc)`
                  )
            }
            onClick={onBack}
          >
            <ArrowLeft size={13.5} aria-hidden="true" />
            <span>{backLabel || pick("返回主会话", "Back to Thread")}</span>
          </button>
          <span className="ade-subsession-slash" aria-hidden="true">/</span>
          <span className="ade-subsession-role" title={roleLabel}>{roleLabel}</span>
          <span
            className={`ade-subsession-meta-inline${
              isRunning ? " is-running" : resolvedStatus === "failed" || resolvedStatus === "stopped" ? " is-fail" : ""
            }`}
            title={`${identity.combined} · ${formatStatusLabel(resolvedStatus, pick)}${elapsed ? ` · ${elapsed}` : ""}`}
          >
            <span className="ade-subsession-meta-dot" aria-hidden="true">·</span>
            <HarnessAvatar providerId={providerId} size={13.5} className="ade-subsession-header-avatar" />
            <span className="ade-subsession-acp-text mono">{identity.acp}</span>
            {identity.model && (
              <>
                <span className="ade-subsession-meta-dot" aria-hidden="true">/</span>
                <span className="ade-subsession-model-text">{identity.model}</span>
              </>
            )}
            <span className="ade-subsession-meta-dot" aria-hidden="true">·</span>
            {isRunning && <Loader2 size={10.5} className="spin" aria-hidden="true" />}
            {(resolvedStatus === "failed" || resolvedStatus === "stopped") && (
              <XCircle size={10.5} aria-hidden="true" />
            )}
            <span className="ade-subsession-status-text mono">
              {formatStatusLabel(resolvedStatus, pick)}
              {elapsed ? ` ${elapsed}` : ""}
            </span>
          </span>
        </div>

        <div className="ade-header-right ade-subsession-header-right">
          <button
            type="button"
            className={`btn btn-xs btn-ghost ade-subsession-mode-btn ${viewMode === "raw" ? "ade-header-toggle-active" : ""}`}
            data-testid="subsession-view-mode-btn"
            title={viewMode === "chat" ? pick("切换到原始日志视图", "Switch to raw log view") : pick("返回对话消息视图", "Back to chat view")}
            onClick={() => setViewMode((m) => (m === "chat" ? "raw" : "chat"))}
          >
            {viewMode === "chat" ? <FileText size={12.5} /> : <MessageSquare size={12.5} />}
            <span>{viewMode === "chat" ? pick("日志", "Logs") : pick("对话", "Chat")}</span>
          </button>

          {isRunning && (
            <button
              type="button"
              className="btn btn-xs btn-danger-tinted ade-subsession-stop-btn"
              data-testid="subsession-stop-btn"
              disabled={stopping}
              onClick={() => void handleStop()}
            >
              {stopping ? (
                <Loader2 size={11} className="spin" />
              ) : (
                <Square size={9} fill="currentColor" />
              )}
              <span>{pick("停止", "Stop")}</span>
            </button>
          )}
        </div>
      </header>

      <div className="ade-subsession-workspace">
        {showSiblingRail && (
          <aside
            className="ade-subsession-rail"
            data-testid="subsession-rail"
            aria-label={pick("同批委派子智能体列表", "Sibling delegations")}
          >
            <div className="ade-subsession-rail-head">
              <span className="ade-subsession-rail-title">
                <GitBranch size={12} aria-hidden="true" />
                <span>{railTitle || pick("同批委派", "Delegations")}</span>
                <span className="ade-subsession-rail-count mono">{railSummary.total}</span>
              </span>
              <span className="ade-subsession-rail-summary mono">
                {railSummary.running > 0
                  ? pick(`${railSummary.running} 运行`, `${railSummary.running} running`)
                  : pick(`${railSummary.done}/${railSummary.total} 完成`, `${railSummary.done}/${railSummary.total} done`)}
              </span>
            </div>

            <div className="ade-subsession-rail-list" role="listbox" aria-label={pick("切换同批子智能体", "Switch sibling subagent")}>
              {siblings.map((sib) => {
                const sid = sib.sub_session_id;
                const isActive = Boolean(sid && sid === subSessionId);
                const sibStatus = String(sib.status || "").toLowerCase();
                const sibPending = !sid || sibStatus === "pending";
                const sibRunning = !sibPending && sibStatus === "running";
                const sibFailed =
                  !sibPending &&
                  (sibStatus === "failed" ||
                    sibStatus === "error" ||
                    sibStatus === "stopped" ||
                    sibStatus === "cancelled" ||
                    sibStatus === "canceled");
                const sibIdInfo = formatProviderAndModel(sib.provider_id, sib.model || "", acpProviders, isEn);
                const sibElapsed = sibPending ? pick("待执行", "Pending") : formatElapsed(sib, nowMs);
                const sibCache = sibPending ? null : extractCacheBreakdown(sib.usage);
                const sibPreview = cleanRailPreview(
                  (sibRunning ? sib.current_activity : sib.result_preview) ||
                    sib.current_activity ||
                    (sibPending ? "" : sib.prompt_preview) ||
                    ""
                );

                return (
                  <button
                    key={sid || sib.delegation_id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    disabled={sibPending}
                    className={`ade-subsession-rail-item${isActive ? " is-active" : ""}${sibRunning ? " is-running" : ""}${sibPending ? " is-pending" : ""}`}
                    data-testid={`subsession-rail-item-${sib.role || sid || sib.delegation_id}`}
                    title={`${sib.role || "specialist"} · ${sibIdInfo.combined} · ${formatStatusLabel(sibPending ? "pending" : sib.status, pick)}`}
                    onClick={() => {
                      if (sid && !isActive) onSelectSibling(sid);
                    }}
                  >
                    <div className="ade-subsession-rail-row1">
                      <span className="ade-subsession-rail-identity">
                        {sibPending ? (
                          <span className="ade-subsession-rail-pending-dot" aria-hidden="true" />
                        ) : sibRunning ? (
                          <Loader2 size={11} className="spin ade-dlg-ico-run" aria-hidden="true" />
                        ) : sibFailed ? (
                          <XCircle size={11} className="ade-dlg-ico-fail" aria-hidden="true" />
                        ) : (
                          <Check size={11} className="ade-subsession-rail-ok-ico" aria-hidden="true" />
                        )}
                        <span className="ade-subsession-rail-role" title={sib.role || "specialist"}>
                          {sib.role || "specialist"}
                        </span>
                      </span>
                      {sibElapsed && (
                        <span className="ade-subsession-rail-time mono">{sibElapsed}</span>
                      )}
                    </div>

                    <div className="ade-subsession-rail-row2">
                      <span className="ade-subsession-rail-engine" title={sibIdInfo.combined}>
                        <HarnessAvatar providerId={sib.provider_id} size={12} className="ade-subsession-rail-avatar" />
                        <span className="ade-subsession-rail-acp mono">{sibIdInfo.acp}</span>
                        {sibIdInfo.model && (
                          <>
                            <span className="ade-subsession-meta-dot" aria-hidden="true">·</span>
                            <span className="ade-subsession-rail-model">{sibIdInfo.model}</span>
                          </>
                        )}
                      </span>
                      {sibCache && (
                        <span className={`ade-subsession-rail-cache mono tone-${sibCache.tone}`}>
                          <span>{Math.round(sibCache.pct)}%</span>
                        </span>
                      )}
                    </div>

                    {sibPreview && (
                      <div className="ade-subsession-rail-preview" title={sibPreview}>
                        {sibPreview}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </aside>
        )}

        <div className="ade-subsession-main">
          <div className="ade-chat-stage-wrap ade-subsession-stage">
            <AgentStepsFloatingOverlay blocks={groupedBlocks} turnActive={isRunning} />
            <div
              ref={scrollRef}
              className="ade-chat-scroll has-overlay-sb ade-subsession-scroll"
              onScroll={(e) => {
                const el = e.currentTarget;
                const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
                const nearBottom = distFromBottom <= 64;
                if (!nearBottom && autoFollow) setAutoFollow(false);
                else if (nearBottom && !autoFollow && isRunning) setAutoFollow(true);
                const shouldShowJump = distFromBottom > 140;
                if (shouldShowJump !== showJumpBottom) setShowJumpBottom(shouldShowJump);
              }}
            >
              {viewMode === "raw" ? (
                <div className="ade-chat-column ade-subsession-raw-wrap">
                  <div className="ade-subsession-raw-toolbar">
                    <span className="ade-subsession-raw-title mono">
                      {pick(`子会话原始日志 · ${rawLines.length} 行`, `Sub-Session Raw Log · ${rawLines.length} lines`)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      onClick={handleCopyRaw}
                      disabled={rawLines.length === 0}
                    >
                      {copiedRaw ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedRaw ? pick("已复制", "Copied") : pick("复制", "Copy")}</span>
                    </button>
                  </div>
                  <pre className="ade-subsession-raw mono" tabIndex={0} role="region" aria-label={pick("子会话原始日志", "Sub-session raw log")}>
                    {rawLines.length > 0
                      ? rawLines.join("\n")
                      : loading
                        ? pick("正在读取子会话日志…", "Loading sub-session log…")
                        : pick("（暂无日志记录）", "(No log records)")}
                  </pre>
                </div>
              ) : (
                <div className="ade-chat-column ade-subsession-column">
                  {briefData.task && !briefData.promotedFirstUser && (() => {
                    const parsedBrief = parseUserMessageContent(briefData.task);
                    const briefBody = parsedBrief.body.trim();
                    return (
                      <div
                        className="ade-msg-row user ade-subsession-user-row"
                        data-testid="subsession-brief-card"
                      >
                        {briefData.instruction && (
                          <div className="ade-subsession-inst-wrap">
                            <button
                              type="button"
                              className="ade-subsession-inst-toggle"
                              aria-expanded={instructionOpen}
                              onClick={() => setInstructionOpen((v) => !v)}
                            >
                              <ChevronRight
                                size={11}
                                className={instructionOpen ? "is-open" : ""}
                                aria-hidden="true"
                              />
                              <span>{pick("角色指令", "Role Instruction")}</span>
                            </button>
                            {instructionOpen && (
                              <pre className="ade-subsession-inst-body mono" tabIndex={0} role="region" aria-label={pick("角色指令", "Role Instruction")}>
                                {briefData.instruction}
                              </pre>
                            )}
                          </div>
                        )}
                        <div className="ade-msg-user">
                          <div className="ade-msg-user-wrap">
                            <UserMessageContextChips items={parsedBrief.items} onShowToast={showToast} />
                            <div className="ade-msg-user-bubble-row">
                              <div className="ade-msg-user-actions">
                                <button
                                  type="button"
                                  className="ade-msg-action-btn"
                                  title="复制消息"
                                  aria-label="复制消息"
                                  onClick={() => handleCopyUser(parsedBrief.body || briefData.task)}
                                >
                                  <Copy size={13} />
                                </button>
                              </div>
                              {briefBody && (
                                <div className="ade-msg-user-bubble">{parsedBrief.body}</div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {loading && groupedBlocks.length === 0 && !fallbackDeliverableText ? (
                    <div className="ade-chat-empty">
                      <Loader2 size={16} className="spin" style={{ color: "var(--accent)" }} />
                      <div>正在加载子会话消息…</div>
                    </div>
                  ) : loadErr ? (
                    <div className="agent-error-card">
                      <div style={{ fontWeight: 600, color: "var(--danger)" }}>读取子会话失败</div>
                      <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>{loadErr}</div>
                    </div>
                  ) : groupedBlocks.length === 0 && !fallbackDeliverableText && !isRunning ? (
                    <div className="ade-chat-empty">
                      <div>该委派子会话暂无执行输出记录。</div>
                    </div>
                  ) : (
                    groupedBlocks.map((block, bIdx) => {
                      if (block.type === "user") {
                        const parsed = splitRoleInstruction(block.msg.content || "");
                        const instText = parsed.instruction || (bIdx === 0 ? briefData.instruction : "");
                        const rawTask = parsed.task || block.msg.content || "";
                        const parsedUser = parseUserMessageContent(rawTask);
                        const userBody = parsedUser.body.trim();
                        return (
                          <div
                            key={`sub-u-${block.origIdx}`}
                            className="ade-msg-row user ade-subsession-user-row"
                            data-testid={bIdx === 0 ? "subsession-brief-card" : undefined}
                          >
                            {instText && (
                              <div className="ade-subsession-inst-wrap">
                                <button
                                  type="button"
                                  className="ade-subsession-inst-toggle"
                                  aria-expanded={instructionOpen}
                                  onClick={() => setInstructionOpen((v) => !v)}
                                >
                                  <ChevronRight
                                    size={11}
                                    className={instructionOpen ? "is-open" : ""}
                                    aria-hidden="true"
                                  />
                                  <span>{pick("角色指令", "Role Instruction")}</span>
                                </button>
                                {instructionOpen && (
                                  <pre className="ade-subsession-inst-body mono" tabIndex={0} role="region" aria-label={pick("角色指令", "Role Instruction")}>
                                    {instText}
                                  </pre>
                                )}
                              </div>
                            )}
                            <div className="ade-msg-user">
                              <div className="ade-msg-user-wrap">
                                <UserMessageContextChips items={parsedUser.items} onShowToast={showToast} />
                                <div className="ade-msg-user-bubble-row">
                                  <div className="ade-msg-user-actions">
                                    <button
                                      type="button"
                                      className="ade-msg-action-btn"
                                      title="复制消息"
                                      aria-label="复制消息"
                                      onClick={() => handleCopyUser(parsedUser.body || rawTask)}
                                    >
                                      <Copy size={13} />
                                    </button>
                                  </div>
                                  {userBody && (
                                    <div className="ade-msg-user-bubble">{parsedUser.body}</div>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      }
                      if (block.type === "trace") {
                        const isTail = isRunning && bIdx === groupedBlocks.length - 1;
                        return (
                          <React.Fragment key={block.id}>
                            {block.isTurnStart && (
                              <div className="ade-turn-provider-eyebrow">
                                <span className="ade-ai-avatar">
                                  <HarnessAvatar providerId={block.providerId || providerId} size={14} />
                                </span>
                                <span className="ade-msg-ai-name">
                                  {resolveProviderDisplayName(block.providerId || providerId, acpProviders, isEn)}
                                </span>
                                {identity.model && (
                                  <span className="ade-subsession-eyebrow-model">· {identity.model}</span>
                                )}
                              </div>
                            )}
                            <TurnTraceGroup
                              items={block.items}
                              startTs={block.startTs}
                              endTs={block.endTs}
                              isLive={isTail}
                              isContinuation={Boolean(block.isTurnContinuation)}
                              unified={block.unified}
                              segments={block.segments}
                              hasFinalReply={block.hasFinalReply}
                              wasCancelled={block.wasCancelled}
                              turnPlan={block.turnPlan}
                              liveThought={isTail ? liveThought : ""}
                              providerLabel={block.providerId || providerId}
                            />
                          </React.Fragment>
                        );
                      }
                      if (block.type === "assistant") {
                        const isDeliverable = bIdx === lastAssistantBlockIdx && !liveMessage;
                        const effHideHeader = Boolean(block.isTurnContinuation || block.isIntermediate);
                        return (
                          <div
                            key={`sub-a-${block.origIdx}`}
                            data-testid={isDeliverable ? "subsession-deliverable-card" : undefined}
                          >
                            <AssistantMessageItem
                              msgKey={`${subSessionId}-${block.msg.id ?? block.origIdx}`}
                              providerId={block.providerId || providerId}
                              content={block.msg.content}
                              isIntermediate={Boolean(block.isIntermediate)}
                              hideHeader={effHideHeader}
                              onCopy={handleCopyAssistant}
                            />
                          </div>
                        );
                      }
                      if (block.type === "error") {
                        return (
                          <div key={`sub-e-${block.origIdx}`} className="agent-error-card">
                            <div className="mono" style={{ fontSize: 12, color: "var(--danger)" }}>
                              {block.msg.content}
                            </div>
                          </div>
                        );
                      }
                      return null;
                    })
                  )}

                  {fallbackDeliverableText && (
                    <div data-testid="subsession-deliverable-card">
                      <AssistantMessageItem
                        msgKey={`${subSessionId}-fallback`}
                        providerId={providerId}
                        content={fallbackDeliverableText}
                        onCopy={handleCopyAssistant}
                      />
                    </div>
                  )}

                  {isRunning && liveThought && groupedBlocks[groupedBlocks.length - 1]?.type !== "trace" && (
                    <div className="ade-live-turn">
                      <div className="ade-turn-provider-eyebrow">
                        <span className="ade-ai-avatar">
                          <HarnessAvatar providerId={providerId} size={14} />
                        </span>
                        <span className="mono">{providerId}</span>
                        {identity.model && (
                          <span className="ade-subsession-eyebrow-model">· {identity.model}</span>
                        )}
                      </div>
                      <TurnTraceGroup
                        items={[]}
                        isLive
                        unified={traceDisplayMode === "unified"}
                        liveThought={liveThought}
                        providerLabel={providerId}
                      />
                    </div>
                  )}

                  {isRunning && liveMessage && (
                    <div data-testid="subsession-deliverable-card">
                      <AssistantMessageItem
                        msgKey={`${subSessionId}-live`}
                        providerId={providerId}
                        content={liveMessage}
                        isLive
                        hideHeader={Boolean(liveThought || groupedBlocks[groupedBlocks.length - 1]?.type === "trace")}
                        onCopy={handleCopyAssistant}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
            <ChatOverlayScrollbar scrollRef={scrollRef} />

            {showJumpBottom && (
              <button
                type="button"
                className="ade-bg-jump-bottom ade-subsession-jump-btn"
                onClick={() => {
                  if (isRunning) setAutoFollow(true);
                  setShowJumpBottom(false);
                  const el = scrollRef.current;
                  if (el) el.scrollTop = el.scrollHeight;
                }}
              >
                <ArrowDown size={11} aria-hidden="true" />
                <span>回到底部</span>
              </button>
            )}
          </div>

          {/* Unified Main-Chat Concentric Composer Dock with Modern Queued Messages & Permission Tray */}
          <div className="ade-composer-dock ade-subsession-composer-dock">
            <div className="ade-composer-dock-inner">
              {permissions.length > 0 && (
                <div
                  ref={subPermDockRef}
                  className={`ade-perm-dock ${permissions.length > 1 ? "is-multi" : ""}`.trim()}
                >
                  {permissions.map((perm, idx) => (
                    <PermissionApprovalCard
                      key={perm.request_id}
                      perm={perm}
                      enableHotkeys={idx === 0}
                      highlighted={flashingPermId === perm.request_id}
                      onSelectPermOption={handleResolvePermission}
                    />
                  ))}
                </div>
              )}

              {queuedList.length > 0 && (
                <div
                  className={`ade-queue-dock${queueCollapsed ? " is-collapsed" : ""}`}
                  data-testid="subsession-queue-dock"
                  role="region"
                  aria-label={pick("排队消息", "Queued Messages")}
                >
                  <div className="ade-queue-header">
                    <div
                      className="ade-queue-header-meta"
                      onClick={() => setQueueCollapsed((v) => !v)}
                    >
                      <span className="ade-queue-title">{pick("排队消息", "Queued")}</span>
                      <span className="ade-queue-count mono">{queuedList.length}</span>
                      {isRunning && (
                        <span className="ade-queue-status">
                          {pick("正在等待当前轮执行完成（点右侧箭头可立即插队）", "Waiting for current turn (click arrow to steer now)")}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="ade-queue-collapse-btn"
                      aria-expanded={!queueCollapsed}
                      aria-label={queueCollapsed ? pick("展开排队消息", "Expand queued messages") : pick("收起排队消息", "Collapse queued messages")}
                      onClick={() => setQueueCollapsed((v) => !v)}
                    >
                      <ChevronDown size={15} strokeWidth={1.9} />
                    </button>
                  </div>
                  {!queueCollapsed && (
                    <div className="ade-queue-list">
                      {queuedList.map((q) => {
                        const isSteering = steeringQueueId === q.id;
                        const isRemoving = removingQueueId === q.id;
                        const busyItem = isSteering || isRemoving;
                        return (
                          <div
                            key={q.id}
                            className="ade-queue-item"
                            data-testid={`subsession-queued-row-${q.id}`}
                          >
                            <span className="ade-queue-text" title={q.text}>
                              {q.preview || q.text}
                            </span>
                            <div className="ade-queue-actions">
                              <button
                                type="button"
                                className="ade-queue-icon-btn is-steer"
                                title={pick("立即发送（插队）", "Send now (steer)")}
                                aria-label={pick("立即发送（插队）", "Send now (steer)")}
                                disabled={busyItem}
                                onClick={() => void handleSteerQueued(q.id)}
                              >
                                {isSteering ? (
                                  <Loader2 size={14} className="spin" />
                                ) : (
                                  <ArrowRight size={15} strokeWidth={1.85} />
                                )}
                              </button>
                              <button
                                type="button"
                                className="ade-queue-icon-btn is-edit"
                                title={pick("编辑（移回输入框）", "Edit (move back to composer)")}
                                aria-label={pick("编辑（移回输入框）", "Edit (move back to composer)")}
                                disabled={busyItem}
                                onClick={() => void handleEditQueued(q)}
                              >
                                <Pencil size={14} strokeWidth={1.85} />
                              </button>
                              <button
                                type="button"
                                className="ade-queue-icon-btn is-remove"
                                title={pick("删除排队消息", "Delete queued message")}
                                aria-label={pick("删除排队消息", "Delete queued message")}
                                disabled={busyItem}
                                onClick={() => void handleRemoveQueued(q.id)}
                              >
                                <Trash2 size={14} strokeWidth={1.85} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <div className="ade-home-console is-active-chat">
                <div className="ade-home-console-composer">
                  <AgentComposer
                    variant="main"
                    contextMode="thread"
                    projectId={projectId}
                    worktreePath={worktreePath || (sessionObj as any)?.cwd || undefined}
                    autoAttachSelectedNode={false}
                    allowImages={false}
                    slashCommands={[]}
                    providerId={providerId}
                    onChangeProvider={() => {}}
                    turning={isRunning}
                    disabled={sendingSteer}
                    stopping={stopping}
                    allowQueueWhileTurning
                    queuedCount={queuedList.length}
                    draftKey={subDraftKey}
                    draftText={draft}
                    onDraftTextChange={setDraft}
                    draftChips={draftChips}
                    onDraftChipsChange={setDraftChips}
                    inputTestId="subsession-composer-input"
                    sendTestId="subsession-composer-send-btn"
                    stopTestId="subsession-composer-stop-btn"
                    sendTitle={pick("发送补充指令到子智能体 (Enter)", "Send follow-up prompt (Enter)")}
                    queueSendTitle={pick(
                      "加入排队（本轮结束后自动执行；可在上方排队浮条点箭头立即插队）",
                      "Queue message (runs when turn finishes; click arrow in queue tray to steer immediately)"
                    )}
                    stopTitle={pick("停止当前子智能体任务", "Stop active subagent task")}
                    placeholder=""
                    providerSlot={
                      <span
                        className="ade-subsession-engine-pill"
                        data-testid="subsession-composer-engine"
                        title={pick(`子智能体引擎：${identity.combined} (${providerId})`, `Subagent Engine: ${identity.combined} (${providerId})`)}
                      >
                        <HarnessAvatar providerId={providerId} size={13.5} />
                        <span className="ade-subsession-engine-acp">{identity.acp}</span>
                        {identity.model && (
                          <>
                            <span className="ade-subsession-meta-dot" aria-hidden="true">·</span>
                            <span className="ade-subsession-composer-model">{identity.model}</span>
                          </>
                        )}
                      </span>
                    }
                    onSend={(composed, raw, chips) => void handleSendSteer(composed, raw, chips)}
                    onStop={() => void handleStop()}
                  />
                </div>
              </div>

              {/* Bottom Telemetry & Sibling Navigation Strip (mirrors main chat .ade-usage-bar) */}
              <div className="ade-usage-bar ade-subsession-usage-bar">
                <div className="ade-usage-bar-left">
                  {usageUsed && (
                    <span
                      className="ade-subsession-ctx-metric mono"
                      title={
                        usageSizeNum !== null && usagePct !== null
                          ? pick(
                              `上下文窗口已用 ${formatTokCompact(usageUsedNum)} / ${formatTokCompact(usageSizeNum)} (${usagePct}%)`,
                              `Context window ${formatTokCompact(usageUsedNum)} / ${formatTokCompact(usageSizeNum)} (${usagePct}%)`
                            )
                          : pick(`上下文窗口已用 ${usageUsed}`, `Context used ${usageUsed}`)
                      }
                    >
                      {usagePct !== null && (
                        <MiniRing percent={usagePct} size={14} strokeWidth={2.1} tone={usageTone} />
                      )}
                      <span>{pick("上下文", "Ctx")} {usageUsed}</span>
                    </span>
                  )}
                  {cachePct && cacheBreakdown && (
                    <button
                      ref={cacheTriggerRef}
                      type="button"
                      className={`ade-usage-cache-pill tone-${cacheBreakdown.tone}${cachePopoverOpen ? " is-open" : ""}`}
                      data-testid="subsession-cache-btn"
                      aria-haspopup="dialog"
                      aria-expanded={cachePopoverOpen}
                      title={
                        cacheBreakdown.isWarmup
                          ? pick(
                              `首轮前缀缓存预热 · ${cacheHitToneHint(cacheBreakdown.tone, isEn)} · 点击展开四桶缓存明细`,
                              `Prefix cache warmup · ${cacheHitToneHint(cacheBreakdown.tone, isEn)} · Click for breakdown`
                            )
                          : pick(
                              `${cacheHitScopeLabel(cacheBreakdown.scope, isEn)}缓存命中率 ${cacheBreakdown.pct}% · ${cacheHitToneHint(cacheBreakdown.tone, isEn)} · 点击展开四桶缓存明细`,
                              `${cacheHitScopeLabel(cacheBreakdown.scope, isEn)} cache hit ${cacheBreakdown.pct}% · ${cacheHitToneHint(cacheBreakdown.tone, isEn)} · Click for breakdown`
                            )
                      }
                      onClick={() => setCachePopoverOpen((v) => !v)}
                    >
                      <CacheIndicator
                        tone={cacheBreakdown.tone}
                        percent={cacheBreakdown.pct}
                        variant="lattice"
                        size={14}
                      />
                      <span className="ade-usage-pill-text">
                        <span className="ade-usage-unit">{pick("缓存 ", "Cache ")}</span>
                        <span className="ade-usage-cache-val">{cachePct}</span>
                      </span>
                    </button>
                  )}
                  {!usageUsed && !cachePct && (
                    <span className="ade-usage-metric">
                      {formatStatusLabel(resolvedStatus, pick)}
                      {elapsed ? ` · ${elapsed}` : ""}
                    </span>
                  )}
                </div>

                <div className="ade-usage-bar-right">
                  {showSiblingRail && (
                    <div className="ade-subsession-pager mono" role="group" aria-label={pick("切换上下委派", "Navigate delegations")}>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost ade-subsession-pager-btn"
                        disabled={!prevSibling}
                        title={prevSibling ? pick(`上一个：${prevSibling.role}`, `Prev: ${prevSibling.role}`) : pick("已是第一个", "First item")}
                        onClick={() => prevSibling?.sub_session_id && onSelectSibling(prevSibling.sub_session_id)}
                      >
                        <ChevronLeft size={12} aria-hidden="true" />
                        <span>{pick("上一个", "Prev")}</span>
                      </button>
                      <span className="ade-subsession-pager-idx">
                        {activeSiblingIdx >= 0 ? activeSiblingIdx + 1 : 1} / {navigableSiblings.length}
                      </span>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost ade-subsession-pager-btn"
                        disabled={!nextSibling}
                        title={nextSibling ? pick(`下一个：${nextSibling.role}`, `Next: ${nextSibling.role}`) : pick("已是最后一个", "Last item")}
                        onClick={() => nextSibling?.sub_session_id && onSelectSibling(nextSibling.sub_session_id)}
                      >
                        <span>{pick("下一个", "Next")}</span>
                        <ChevronRight size={12} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {cachePopoverOpen && cacheBreakdown && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={cachePopoverRef}
              popover="manual"
              role="dialog"
              aria-label={pick("子会话提示词缓存明细", "Sub-session prompt cache details")}
              data-testid="subsession-cache-popover"
              className="ade-subsession-cache-popover is-above"
              style={{ bottom: cacheCoords.bottom, left: cacheCoords.left }}
            >
              <div className="ade-usage-sec">
                <div className="ade-usage-sec-head">
                  <span>{pick("提示词缓存明细", "Prompt Cache Breakdown")}</span>
                  <span className="ade-usage-est-tag">
                    {cacheHitScopeLabel(cacheBreakdown.scope, isEn)}
                  </span>
                </div>

                <div className="ade-ctx-summary">
                  <strong className={`ade-ctx-pct cache-tone-${cacheBreakdown.tone}`}>
                    {pick(`命中率 ${cacheBreakdown.pct}%`, `${cacheBreakdown.pct}% hit`)}
                  </strong>
                  <span className="ade-ctx-ratio mono">
                    {cacheBreakdown.used !== null && cacheBreakdown.size !== null && cacheBreakdown.size > 0
                      ? `${formatTokCompact(cacheBreakdown.used)} / ${formatTokCompact(cacheBreakdown.size)}`
                      : cacheBreakdown.totalTokens !== null
                        ? pick(`总消耗 ${formatTokCompact(cacheBreakdown.totalTokens)}`, `Total ${formatTokCompact(cacheBreakdown.totalTokens)}`)
                        : roleLabel}
                  </span>
                </div>

                {(() => {
                  const cr = cacheBreakdown.cacheRead ?? 0;
                  const cw = cacheBreakdown.cacheWrite ?? 0;
                  const fr = cacheBreakdown.freshInput ?? 0;
                  const sum = cr + cw + fr;
                  const readPct = sum > 0 ? (cr / sum) * 100 : cacheBreakdown.pct;
                  const writePct = sum > 0 ? (cw / sum) * 100 : 0;
                  const freshPct = sum > 0 ? (fr / sum) * 100 : Math.max(0, 100 - cacheBreakdown.pct);
                  return (
                    <div className="ade-ctx-bar" aria-hidden="true">
                      {readPct > 0 && (
                        <div
                          className={`ade-ctx-seg cache tone-${cacheBreakdown.tone}`}
                          style={{ width: `${Math.max(readPct, 2)}%` }}
                        />
                      )}
                      {writePct > 0 && (
                        <div
                          className="ade-ctx-seg instr"
                          style={{ width: `${Math.max(writePct, 2)}%` }}
                        />
                      )}
                      {freshPct > 0 && (
                        <div
                          className="ade-ctx-seg conv"
                          style={{ width: `${Math.max(freshPct, 2)}%` }}
                        />
                      )}
                    </div>
                  );
                })()}

                <div className="ade-ctx-legend">
                  <div className="ade-ctx-legend-row">
                    <span className={`ade-ctx-dot cache tone-${cacheBreakdown.tone}`} />
                    <span className="ade-ctx-legend-label">{pick("缓存命中读取", "Cache Read")}</span>
                    <span className="ade-ctx-legend-val mono">
                      {formatTokCompact(cacheBreakdown.cacheRead)}
                    </span>
                  </div>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot instr" />
                    <span className="ade-ctx-legend-label">{pick("缓存写入", "Cache Write")}</span>
                    <span className="ade-ctx-legend-val mono">
                      {formatTokCompact(cacheBreakdown.cacheWrite)}
                    </span>
                  </div>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot conv" />
                    <span className="ade-ctx-legend-label">{pick("新增未缓存输入", "Uncached Input")}</span>
                    <span className="ade-ctx-legend-val mono">
                      {formatTokCompact(cacheBreakdown.freshInput)}
                    </span>
                  </div>
                  <div className="ade-ctx-legend-row">
                    <span className="ade-ctx-dot free" />
                    <span className="ade-ctx-legend-label">{pick("模型输出", "Output")}</span>
                    <span className="ade-ctx-legend-val mono">
                      {formatTokCompact(cacheBreakdown.output)}
                    </span>
                  </div>
                </div>

                {cacheBreakdown.scope !== "session" && cacheBreakdown.sessionPct !== null && (
                  <div className="ade-subsession-cache-note mono">
                    {pick(`会话累计命中率：${cacheBreakdown.sessionPct}%`, `Session hit rate: ${cacheBreakdown.sessionPct}%`)}
                  </div>
                )}

                <div className="ade-subsession-cache-diag">{cacheBreakdown.diagnostic}</div>
              </div>
            </div>,
            document.body
          )
        : null}
    </div>
  );
};
