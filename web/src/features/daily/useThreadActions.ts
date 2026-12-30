import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  buildConfigOverridesForCreate,
  cacheProviderConfigOptions,
  loadProviderConfigCache,
  loadProviderConfigSelections,
} from "../../utils/providerConfigPrefs";
import { api } from "../../api/client";
import { useI18n } from "../../i18n";
import type { ConfigOptionItem, ContextChip } from "../../components/AgentComposer";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import type {
  ChatAttachment,
  OrchestratorProfile,
  ProjectInfo,
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../../types";
import { eventsToMessages } from "../../utils/supervisorEvents";
import type { BusySendMode } from "../../utils/uiPrefs";
import { contextItemsToChips, parseUserMessageContent } from "../../utils/userMessageContext";
import { deriveTitle } from "./constants";
import {
  applyQueuedStateUpdate,
  samePermissionList,
  threadPermissionsCache,
} from "./useThreadStream";

export type PermissionPolicyMode =
  | "auto_all"
  | "auto_workspace_edit"
  | "auto_safe_all"
  | "auto_wf_read"
  | "ask_all";

export interface UseThreadActionsParams {
  activeThreadId: string | null;
  activeDraftKey: string;
  detail: SupervisorSessionDetail | null;
  setDetail: React.Dispatch<React.SetStateAction<SupervisorSessionDetail | null>>;
  messages: SupervisorMessage[];
  setMessages: React.Dispatch<React.SetStateAction<SupervisorMessage[]>>;
  hasMoreEarlier: boolean;
  setHasMoreEarlier: React.Dispatch<React.SetStateAction<boolean>>;
  loadingEarlier: boolean;
  setLoadingEarlier: React.Dispatch<React.SetStateAction<boolean>>;
  setVisibleBlockCount: React.Dispatch<React.SetStateAction<number>>;
  setPermissions: React.Dispatch<React.SetStateAction<SupervisorPermission[]>>;
  setConfigOptions: React.Dispatch<React.SetStateAction<ConfigOptionItem[]>>;
  setStreamBuf: React.Dispatch<React.SetStateAction<string>>;
  setThoughtBuf: React.Dispatch<React.SetStateAction<string>>;
  setConnecting: React.Dispatch<React.SetStateAction<boolean>>;
  turning: boolean;
  setTurning: React.Dispatch<React.SetStateAction<boolean>>;
  stopping: boolean;
  setStopping: React.Dispatch<React.SetStateAction<boolean>>;
  setConnectError: React.Dispatch<React.SetStateAction<string>>;
  setStreamNonce: React.Dispatch<React.SetStateAction<number>>;
  setComposerDraft: React.Dispatch<React.SetStateAction<string>>;
  setComposerDraftChips: React.Dispatch<React.SetStateAction<ContextChip[]>>;
  activeProject: ProjectInfo | null;
  defaultPid: string;
  preferredPermissionPolicy: PermissionPolicyMode;
  useWorktreeForNew: boolean;
  orchProfiles: OrchestratorProfile[];
  orchProfileId: string;
  queueRevRef: React.MutableRefObject<number>;
  lastCancelAtRef: React.MutableRefObject<number>;
  historicalAssistantKeysRef: React.MutableRefObject<Set<string>>;
  selectThread: (id: string | null) => void;
  refreshThreads: () => Promise<unknown>;
  refreshDelegations: () => Promise<unknown>;
  setPreferredProviderId: (pid: string) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export function isAuthErrorText(txt: string): boolean {
  return /unauthorized|not authenticated|unauthenticated|login|authmethods|401|token expired|请登录|未登录/i.test(
    txt || ""
  );
}

export function useThreadActions({
  activeThreadId,
  activeDraftKey,
  detail,
  setDetail,
  messages,
  setMessages,
  hasMoreEarlier,
  setHasMoreEarlier,
  loadingEarlier,
  setLoadingEarlier,
  setVisibleBlockCount,
  setPermissions,
  setConfigOptions,
  setStreamBuf,
  setThoughtBuf,
  setConnecting,
  turning,
  setTurning,
  stopping,
  setStopping,
  setConnectError,
  setStreamNonce,
  setComposerDraft,
  setComposerDraftChips,
  activeProject,
  defaultPid,
  preferredPermissionPolicy,
  useWorktreeForNew,
  orchProfiles,
  orchProfileId,
  queueRevRef,
  lastCancelAtRef,
  historicalAssistantKeysRef,
  selectThread,
  refreshThreads,
  refreshDelegations,
  setPreferredProviderId,
  showToast,
}: UseThreadActionsParams) {
  const { pick } = useI18n();
  const [compacting, setCompacting] = useState(false);
  const [forking, setForking] = useState(false);
  const [lastUserPrompt, setLastUserPrompt] = useState("");
  const [steeringQueueId, setSteeringQueueId] = useState<string | null>(null);
  const [removingQueueId, setRemovingQueueId] = useState<string | null>(null);
  const [queueCollapsed, setQueueCollapsed] = useState(false);

  const connectAbortRef = useRef<AbortController | null>(null);
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const refreshThreadsRef = useRef(refreshThreads);
  refreshThreadsRef.current = refreshThreads;
  const pendingRejectGuidanceRef = useRef<{ sessionId: string; text: string } | null>(null);

  const queuedPromptCount = detail?.queued_prompts?.length || 0;
  useEffect(() => {
    if (queuedPromptCount === 0) setQueueCollapsed(false);
  }, [queuedPromptCount, activeThreadId]);

  const resetQueueActionState = useCallback(() => {
    setSteeringQueueId(null);
    setRemovingQueueId(null);
  }, []);

  const handleQuickAuthLogin = useCallback(
    async (pid: string) => {
      try {
        const res = await api.launchAuthLogin(pid);
        showToast(res.message || `已拉起 ${pid} 登录命令：${res.command_preview}`, "ok");
      } catch (err: any) {
        showToast(err?.message || `无法拉起 ${pid} 登录，请前往「引擎与插件」检查`, "error");
      }
    },
    [showToast]
  );

  const handleSelectPermissionOption = useCallback(
    (perm: SupervisorPermission, optionId: string, guidance?: string) => {
      const sid = activeThreadIdRef.current;
      if (!sid) return;
      const cleanGuide = (guidance || "").trim();
      if (cleanGuide) {
        pendingRejectGuidanceRef.current = { sessionId: sid, text: cleanGuide };
      }
      setPermissions((prev) => {
        const next = prev.filter((p) => p.request_id !== perm.request_id);
        threadPermissionsCache.set(sid, next);
        return next;
      });
      void api
        .resolvePermission(sid, perm.request_id, optionId)
        .then(() => {
          void refreshThreadsRef.current();
          if (cleanGuide) {
            showToast("已拒绝操作，本轮结束后将自动发送你的补充指令", "info");
          }
        })
        .catch((err: any) => {
          if (pendingRejectGuidanceRef.current?.sessionId === sid) {
            pendingRejectGuidanceRef.current = null;
          }
          setPermissions((prev) => {
            const next = [...prev.filter((p) => p.request_id !== perm.request_id), perm];
            threadPermissionsCache.set(sid, next);
            return next;
          });
          showToast(err?.message || "授权失败", "error");
        });
    },
    [setPermissions, showToast]
  );

  const handleStop = () => {
    if (connectAbortRef.current) {
      connectAbortRef.current.abort();
      connectAbortRef.current = null;
      setConnecting(false);
      setTurning(false);
      setStopping(false);
      setConnectError("");
      showToast("已中止连接", "info");
      return;
    }
    if (!activeThreadId) {
      setTurning(false);
      setStopping(false);
      return;
    }
    const force = stopping;
    lastCancelAtRef.current = Date.now();
    setStopping(true);
    void api
      .cancelSession(activeThreadId, force)
      .then((res: any) => {
        if (res?.settled || res?.status === "READY" || res?.status === "CLOSED") {
          setTurning(false);
          setStopping(false);
          setStreamBuf("");
          setThoughtBuf("");
          if (res?.force_cancelled || res?.is_live === false) {
            setDetail((d) => (d ? { ...d, status: res.status || "READY", live: false } : d));
          } else if (res?.status) {
            setDetail((d) => (d ? { ...d, status: res.status } : d));
          }
          showToast(res?.force_cancelled ? "已强制中断当前生成" : "已停止生成", "info");
          void refreshThreads();
        } else {
          showToast("已发送中止指令，若无响应可再点一次强制中断", "info");
        }
      })
      .catch(() => {
        setTurning(false);
        setStopping(false);
      });
  };

  const restoreDraftIfEmpty = useCallback(
    (
      originDraftKey: string,
      rawText: string,
      chips: ContextChip[],
      attachments: ChatAttachment[]
    ) => {
      const store = useWorkbenchStore.getState();
      const cur = store.composerDrafts[originDraftKey];
      const hasAnything = Boolean(
        cur && (cur.text.trim() || cur.chips.length > 0 || cur.attachments.length > 0)
      );
      if (hasAnything) return;
      if (rawText) store.setThreadDraftText(originDraftKey, rawText);
      if (chips.length > 0) store.setThreadDraftChips(originDraftKey, chips);
      if (attachments.length > 0) store.setThreadDraftAttachments(originDraftKey, attachments);
    },
    []
  );

  const handleCreateAndSend = async (
    composed: string,
    rawText: string,
    chips: ContextChip[],
    overridePid?: string,
    attachments: ChatAttachment[] = []
  ) => {
    const originDraftKey = activeDraftKey;
    const pid = overridePid || defaultPid;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    setLastUserPrompt(rawText);
    try {
      const title = rawText.trim()
        ? deriveTitle(rawText)
        : chips.length > 0
          ? `文件对话 · ${chips[0].label}`.slice(0, 38)
          : attachments.length > 0
            ? `图片对话 · ${attachments[0].name}`.slice(0, 38)
            : "日常会话";
      const cachedOpts = loadProviderConfigCache()[pid] || [];
      const savedSel = loadProviderConfigSelections()[pid];
      const configOverrides = buildConfigOverridesForCreate(cachedOpts, savedSel);
      const res: any = await api.createThread(
        {
          provider_id: pid,
          title,
          project_id: activeProject?.id || undefined,
          create_worktree_task:
            activeProject?.is_git && useWorktreeForNew
              ? `task-${Date.now().toString(36).slice(-5)}`
              : undefined,
          permission_policy: preferredPermissionPolicy,
          supervision_mode: "dev",
          initial_prompt: composed,
          orchestrator_profile_id: orchProfileId,
          attachments: attachments.length > 0 ? attachments : undefined,
          auto_title: true,
          config_overrides: configOverrides,
        },
        { signal: ac.signal }
      );
      if (ac.signal.aborted) return;
      const sess = res.session || res;
      if (sess?.session_id) {
        queueRevRef.current = typeof sess.queue_rev === "number" ? sess.queue_rev : 0;
        setDetail({ ...sess, live: Boolean(sess.is_live ?? true) });
        const nextOpts = sess.config_options || [];
        setConfigOptions(nextOpts);
        cacheProviderConfigOptions(sess.provider_id || pid, nextOpts);
        setMessages(res.events ? eventsToMessages(res.events) : []);
        setTurning(true);
        selectThread(sess.session_id);
        void refreshThreads();
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      restoreDraftIfEmpty(originDraftKey, rawText, chips, attachments);
      const msg = err?.message || `启动 ${pid} 会话失败`;
      setConnectError(msg);
      showToast(msg, "error");
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const handleResume = async (): Promise<boolean> => {
    if (!activeThreadId) return false;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    try {
      const res: any = await api.resumeSession(activeThreadId, { signal: ac.signal });
      if (ac.signal.aborted) return false;
      const s = res.session || res;
      if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
        queueRevRef.current = s.queue_rev;
      }
      setDetail({ ...s, live: Boolean(s.is_live ?? true) });
      const resumedOpts = s.config_options || [];
      setConfigOptions(resumedOpts);
      cacheProviderConfigOptions(s.provider_id || defaultPid, resumedOpts);
      setMessages(res.events ? eventsToMessages(res.events) : messages);
      setHasMoreEarlier(Boolean(res.has_more_earlier));
      setStreamNonce((n) => n + 1);
      await refreshThreads();
      showToast("会话已恢复连接", "ok");
      return true;
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return false;
      const msg = err?.message || "恢复 ACP 会话失败";
      setConnectError(msg);
      showToast(msg, "error");
      return false;
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const runExplicitMultiAgentDispatch = async (
    rawUserText: string,
    tasks: Array<Record<string, any>>,
    maxConcurrency?: number
  ) => {
    let sid = activeThreadId;
    if (!sid) {
      setConnecting(true);
      try {
        const cachedOpts = loadProviderConfigCache()[defaultPid] || [];
        const savedSel = loadProviderConfigSelections()[defaultPid];
        const configOverrides = buildConfigOverridesForCreate(cachedOpts, savedSel);
        const created: any = await api.createThread({
          provider_id: defaultPid,
          title: deriveTitle(rawUserText),
          project_id: activeProject?.id || undefined,
          permission_policy: preferredPermissionPolicy,
          supervision_mode: "dev",
          orchestrator_profile_id: orchProfileId,
          auto_title: true,
          config_overrides: configOverrides,
        });
        const sess = created.session || created;
        if (!sess?.session_id) throw new Error("创建会话失败");
        sid = sess.session_id;
        queueRevRef.current = typeof sess.queue_rev === "number" ? sess.queue_rev : 0;
        setDetail({ ...sess, live: Boolean(sess.is_live ?? true) });
        const nextOpts = sess.config_options || [];
        setConfigOptions(nextOpts);
        cacheProviderConfigOptions(sess.provider_id || defaultPid, nextOpts);
        setMessages(created.events ? eventsToMessages(created.events) : []);
        selectThread(sess.session_id);
        void refreshThreads();
      } catch (err: any) {
        showToast(err?.message || "创建多 Agent 协作会话失败", "error");
        setConnecting(false);
        return;
      } finally {
        setConnecting(false);
      }
    }

    if (!sid) return;
    setTurning(true);
    setConnectError("");
    try {
      const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
      const res = await api.orchestratorDispatch({
        parent_session_id: sid,
        raw_user_text: rawUserText,
        tasks,
        max_concurrency: maxConcurrency ?? activeProf?.max_concurrency ?? 4,
      });
      const fresh: any = await api.getSession(sid).catch(() => null);
      if (fresh?.events) {
        setMessages(eventsToMessages(fresh.events));
      }
      void refreshDelegations();
      showToast(
        `多 Agent 协作完成：${res.succeeded}/${res.count} 成功${res.warm_reused ? `（Warm 复用 ${res.warm_reused}）` : ""}`,
        res.ok ? "ok" : "error"
      );
    } catch (err: any) {
      const msg = err?.message || "多 Agent 派发失败";
      setConnectError(msg);
      showToast(msg, "error");
    } finally {
      setTurning(false);
    }
  };

  const handleSendInThread = async (
    composed: string,
    rawText: string,
    chips: ContextChip[],
    attachments: ChatAttachment[] = [],
    busyMode?: BusySendMode
  ) => {
    // Explicit single-session `@role <task>` or `@group <task>` deterministic dispatch
    const mentionMatch = rawText.trim().match(/^@([a-zA-Z0-9_\-\u4e00-\u9fa5]+)\s+([\s\S]+)$/);
    if (mentionMatch) {
      const token = mentionMatch[1];
      const taskBody = mentionMatch[2].trim();
      const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
      const matchedGroup = activeProf?.groups?.find((g) => g.id === token || g.name === token);
      const matchedRole = activeProf?.roles?.[token] ? token : null;
      if (matchedGroup || matchedRole) {
        const slices = taskBody
          .split(/\s*[;；]\s*/)
          .map((s) => s.trim())
          .filter(Boolean);
        const taskList = (slices.length > 1 ? slices : [taskBody]).map((pText, idx) => ({
          label: slices.length > 1 ? `${token}#${idx + 1}` : token,
          role: matchedRole || matchedGroup?.role || undefined,
          group_id: matchedGroup?.id || undefined,
          prompt: pText,
        }));
        await runExplicitMultiAgentDispatch(rawText.trim(), taskList, matchedGroup?.max_concurrency);
        return;
      }
    }

    if (!activeThreadId) {
      await handleCreateAndSend(composed, rawText, chips, undefined, attachments);
      return;
    }
    const originDraftKey = activeThreadId;
    setLastUserPrompt(rawText);
    setConnectError("");
    if (!detail?.live) {
      const ok = await handleResume();
      if (!ok) {
        restoreDraftIfEmpty(originDraftKey, rawText, chips, attachments);
        return;
      }
    }
    try {
      lastCancelAtRef.current = 0;
      const isBusy = turning;
      const effectiveBusyMode: BusySendMode = busyMode || "queue";
      if (!isBusy || effectiveBusyMode === "steer") {
        setStopping(false);
        setTurning(true);
      }
      const res: any = await api.sendPrompt(
        activeThreadId,
        composed,
        null,
        false,
        attachments.length > 0 ? attachments : undefined,
        isBusy ? effectiveBusyMode : undefined
      );
      if (isBusy && effectiveBusyMode === "steer") {
        showToast("已中断当前回复并直接发送", "info");
      } else if (res?.queued) {
        const incoming = Array.isArray(res.queued_prompts) ? res.queued_prompts : undefined;
        const qlen = Number(
          incoming?.length ??
            res.queued_count ??
            res.queue_position ??
            res.queue_len ??
            (detail?.queued_count || 0) + 1
        );
        const qid = String(res.queue_id || `q_${Date.now()}`);
        setDetail((d) =>
          applyQueuedStateUpdate(d, queueRevRef, {
            queueRev: typeof res.queue_rev === "number" ? res.queue_rev : undefined,
            queuedPrompts: incoming,
            queuedCount: qlen,
            fallbackAdd: incoming
              ? undefined
              : {
                  id: qid,
                  text: rawText || composed,
                  preview: (rawText || composed).slice(0, 160),
                },
          })
        );
      }
    } catch (err: any) {
      if (!turning) setTurning(false);
      restoreDraftIfEmpty(originDraftKey, rawText, chips, attachments);
      const msg = err?.message || "发送失败";
      setConnectError(msg);
      showToast(msg, "error");
    }
  };

  const handleSteerQueuedPrompt = async (queueId: string) => {
    if (!activeThreadId || steeringQueueId === queueId) return;
    setSteeringQueueId(queueId);
    setStopping(false);
    setTurning(true);
    try {
      const res: any = await api.steerQueuedPrompt(activeThreadId, queueId);
      const incoming = Array.isArray(res?.queued_prompts) ? res.queued_prompts : undefined;
      setDetail((d) =>
        applyQueuedStateUpdate(d, queueRevRef, {
          queueRev: typeof res?.queue_rev === "number" ? res.queue_rev : undefined,
          queuedPrompts: incoming,
          queuedCount: typeof res?.queued_count === "number" ? res.queued_count : undefined,
          fallbackRemoveId: incoming ? undefined : queueId,
        })
      );
    } catch (err: any) {
      showToast(err?.message || "插队发送失败", "error");
    } finally {
      setSteeringQueueId(null);
    }
  };

  const handleRemoveQueuedPrompt = async (queueId: string) => {
    if (!activeThreadId || removingQueueId === queueId) return;
    setRemovingQueueId(queueId);
    try {
      const res: any = await api.removeQueuedPrompt(activeThreadId, queueId);
      const incoming = Array.isArray(res?.queued_prompts) ? res.queued_prompts : undefined;
      setDetail((d) =>
        applyQueuedStateUpdate(d, queueRevRef, {
          queueRev: typeof res?.queue_rev === "number" ? res.queue_rev : undefined,
          queuedPrompts: incoming,
          queuedCount: typeof res?.queued_count === "number" ? res.queued_count : undefined,
          fallbackRemoveId: incoming ? undefined : queueId,
        })
      );
    } catch (err: any) {
      showToast(err?.message || "移出队列失败", "error");
    } finally {
      setRemovingQueueId(null);
    }
  };

  const handleEditQueuedPrompt = async (item: { id: string; text: string }) => {
    if (!activeThreadId || removingQueueId === item.id || steeringQueueId === item.id) return;
    setRemovingQueueId(item.id);
    try {
      const res: any = await api.removeQueuedPrompt(activeThreadId, item.id);
      const incoming = Array.isArray(res?.queued_prompts) ? res.queued_prompts : undefined;
      setDetail((d) =>
        applyQueuedStateUpdate(d, queueRevRef, {
          queueRev: typeof res?.queue_rev === "number" ? res.queue_rev : undefined,
          queuedPrompts: incoming,
          queuedCount: typeof res?.queued_count === "number" ? res.queued_count : undefined,
          fallbackRemoveId: incoming ? undefined : item.id,
        })
      );
      setComposerDraft((prev) => (prev.trim() ? `${item.text}\n${prev}` : item.text));
      requestAnimationFrame(() => {
        const ta = document.querySelector(
          ".ade-home-console.is-active-chat .composer-textarea"
        ) as HTMLTextAreaElement | null;
        if (ta) {
          ta.focus();
          const len = ta.value.length;
          ta.setSelectionRange(len, len);
        }
      });
    } catch (err: any) {
      showToast(err?.message || "移回输入框失败", "error");
    } finally {
      setRemovingQueueId(null);
    }
  };

  const handleCompactSession = async (
    mode: "auto" | "native" | "handoff" | "rebuild" = "auto",
    note?: string,
    keepRecentTurns?: number
  ) => {
    if (!activeThreadId || compacting) return;
    setCompacting(true);
    try {
      const cleanNote = note?.trim();
      const res = await api.compactSession(activeThreadId, {
        mode,
        ...(typeof keepRecentTurns === "number" ? { keep_recent_turns: keepRecentTurns } : {}),
        ...(cleanNote ? { note: cleanNote } : {}),
      });
      if (res?.session) {
        const s = res.session;
        if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
          queueRevRef.current = s.queue_rev;
        }
        setDetail((d) => ({
          ...(d || {}),
          ...s,
          compacting: false,
          compaction_stage: null,
          compaction_mode: null,
          live: Boolean(s.is_live ?? true),
        }));
      }
      if (res?.compaction?.mode === "native_acp") {
        showToast(
          res.compaction.summary ||
            pick(
              "已向底层 ACP 引擎发送原生 /compact 指令（保留原生会话状态与工具缓存）",
              "Sent native /compact to the ACP engine (preserving session state and tool cache)"
            ),
          "ok"
        );
      } else {
        if (Array.isArray(res?.events)) {
          setMessages(eventsToMessages(res.events));
        }
        setStreamNonce((n) => n + 1);
        const kept = res?.compaction?.kept_recent_turns ?? 4;
        const isHandoff = Boolean(
          res?.compaction?.model_summarized || res?.compaction?.mode === "handoff"
        );
        const fallbackNote = res?.compaction?.fallback_reason
          ? `（${res.compaction.fallback_reason}）`
          : "";
        showToast(
          isHandoff
            ? pick(
                `高保真交接压缩完成：已由热缓存模型提炼摘要并重建干净会话（保留最近 ${kept} 轮）`,
                `High-fidelity handoff complete: model-distilled summary applied to a clean session (kept last ${kept} turns)`
              )
            : pick(
                `上下文已本地压实并重建会话（保留最近 ${kept} 轮）${fallbackNote}`,
                `Context compacted locally into a clean session (kept last ${kept} turns)`
              ),
          "ok"
        );
      }
    } catch (err: any) {
      showToast(err?.message || pick("压缩上下文失败", "Failed to compact context"), "error");
    } finally {
      setCompacting(false);
    }
  };

  const handleEvolveThread = async () => {
    if (!activeThreadId) return;
    try {
      const res = await api.evolveThread(activeThreadId);
      const title = res?.proposal?.title || res?.title || "会话演进提案";
      showToast(`已生成「${title}」，请在「待办审批」中审阅确认后生效`, "ok");
    } catch (err: any) {
      showToast(err?.message || "生成会话演进提案失败", "error");
    }
  };

  const handleSwitchProvider = async (nextPid: string, retryText?: string) => {
    setPreferredProviderId(nextPid);
    if (!activeThreadId) return;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    try {
      const res: any = await api.switchSessionProvider(activeThreadId, nextPid, {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      const s = res.session || res;
      if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
        queueRevRef.current = s.queue_rev;
      }
      setDetail({ ...s, live: Boolean(s.is_live ?? true) });
      setConfigOptions(s.config_options || []);
      const switchedPerms: SupervisorPermission[] = s.pending_permissions || [];
      threadPermissionsCache.set(activeThreadId, switchedPerms);
      setPermissions((prev) => (samePermissionList(prev, switchedPerms) ? prev : switchedPerms));
      if (Array.isArray(res.events)) {
        setMessages(eventsToMessages(res.events));
      }
      setHasMoreEarlier(Boolean(res.has_more_earlier));
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
      setStreamNonce((n) => n + 1);
      await refreshThreads();

      const switchEv = Array.isArray(res.events)
        ? [...res.events].reverse().find((e: any) => e?.kind === "provider_switched")
        : null;
      const handoffTurns = Number(switchEv?.payload?.handoff_turns || 0);
      showToast(
        handoffTurns > 0
          ? `已切换至 ${nextPid} · 已移交 ${handoffTurns} 轮脱敏上下文`
          : `当前会话已切换至 ${nextPid}`,
        "ok"
      );

      if (retryText && retryText.trim()) {
        setTurning(true);
        await api.sendPrompt(activeThreadId, retryText.trim(), null, false);
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      const msg = err?.message || `切换至 ${nextPid} 失败`;
      setConnectError(msg);
      showToast(msg, "error");
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const handleSwitchProviderAndRetry = async (nextPid: string, retryText?: string) => {
    await handleSwitchProvider(nextPid, retryText || lastUserPrompt || undefined);
  };

  const handleSwitchWorktree = async (opts: {
    worktree_path?: string | null;
    create_worktree_task?: string;
  }) => {
    if (!activeThreadId) return;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    try {
      const res: any = await api.switchSessionWorktree(activeThreadId, opts, {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      const s = res.session || res;
      const liveNow = Boolean(s.is_live ?? s.live ?? false);
      if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
        queueRevRef.current = s.queue_rev;
      }
      setDetail({ ...s, live: liveNow });
      if (Array.isArray(s.config_options)) {
        setConfigOptions(s.config_options);
      }
      if (Array.isArray(res.events)) {
        setMessages(eventsToMessages(res.events));
      }
      setHasMoreEarlier(Boolean(res.has_more_earlier));
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
      if (liveNow) {
        setStreamNonce((n) => n + 1);
      }
      await refreshThreads();
      const createdBr = res.created_branch || s.created_branch;
      if (createdBr) {
        showToast(`已切出并切换至 Worktree：${createdBr}`, "ok");
      } else if (s.worktree_path) {
        const tail = String(s.worktree_path).replace(/\\/g, "/").split("/").filter(Boolean).pop();
        showToast(`已切换工作区至 Worktree：${tail || s.worktree_path}`, "ok");
      } else {
        showToast("已切换工作区回项目主目录", "ok");
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      const msg = err?.message || "切换 Worktree 失败";
      showToast(msg, "error");
      throw err;
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const handleLoadEarlierFromServer = async () => {
    if (!activeThreadId || loadingEarlier || !hasMoreEarlier) return;
    const seqs = messages
      .map((m) => (typeof m.id === "number" ? m.id : Number.NaN))
      .filter((n) => Number.isFinite(n));
    const earliestSeq = seqs.length > 0 ? Math.min(...seqs) : Number.MAX_SAFE_INTEGER;
    setLoadingEarlier(true);
    try {
      const res = await api.listSessionEarlierEvents(activeThreadId, earliestSeq, 400);
      const earlierMsgs = eventsToMessages(res?.events || []);
      if (earlierMsgs.length > 0) {
        for (const em of earlierMsgs) {
          if (em.role === "assistant" && em.id !== undefined && em.id !== null) {
            historicalAssistantKeysRef.current.add(String(em.id));
          }
        }
        setMessages((prev) => [...earlierMsgs, ...prev]);
        setVisibleBlockCount((c) => c + earlierMsgs.length);
      }
      setHasMoreEarlier(Boolean(res?.has_more_earlier));
    } catch (err: any) {
      showToast(err?.message || "加载更早历史失败", "error");
    } finally {
      setLoadingEarlier(false);
    }
  };

  const handleRewindToUserMessage = async (msg: SupervisorMessage, idx: number) => {
    const parsed = parseUserMessageContent(msg.content || "");
    if (activeThreadId && typeof msg.id === "number") {
      try {
        const res: any = await api.rewindSession(activeThreadId, msg.id);
        setMessages(res?.events ? eventsToMessages(res.events) : messages.slice(0, idx));
        setStreamBuf("");
        setThoughtBuf("");
        setTurning(false);
      } catch (err: any) {
        showToast(err?.message || "回退会话失败", "error");
        return;
      }
    } else {
      setMessages((prev) => prev.slice(0, idx));
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
    }
    setComposerDraft(parsed.body);
    setComposerDraftChips(contextItemsToChips(parsed.items));
    showToast(
      pick("已回退到该消息，修改后按 Enter 重新发送", "Rewound to this message — edit and press Enter to resend"),
      "info"
    );
  };

  const handleForkSession = async (upToSeq?: number | null) => {
    if (!activeThreadId || forking) return;
    setForking(true);
    try {
      const res = await api.forkSession(activeThreadId, {
        ...(typeof upToSeq === "number" && Number.isFinite(upToSeq) ? { up_to_seq: upToSeq } : {}),
      });
      const nextSid = res?.session?.session_id;
      await refreshThreads();
      if (nextSid) {
        selectThread(nextSid);
      }
      const srcTitle = res?.fork?.source_title || detail?.title || "";
      showToast(
        pick(
          `已从「${srcTitle || "当前会话"}」分叉出新会话（原会话保持不变）`,
          `Forked a new thread from "${srcTitle || "current thread"}" (original untouched)`
        ),
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || pick("分叉会话失败", "Failed to fork thread"), "error");
    } finally {
      setForking(false);
    }
  };

  return {
    compacting,
    forking,
    lastUserPrompt,
    steeringQueueId,
    removingQueueId,
    queueCollapsed,
    setQueueCollapsed,
    pendingRejectGuidanceRef,
    resetQueueActionState,
    isAuthErrorText,
    handleQuickAuthLogin,
    handleSelectPermissionOption,
    handleStop,
    handleCreateAndSend,
    handleResume,
    runExplicitMultiAgentDispatch,
    handleSendInThread,
    handleSteerQueuedPrompt,
    handleRemoveQueuedPrompt,
    handleEditQueuedPrompt,
    handleCompactSession,
    handleEvolveThread,
    handleSwitchProvider,
    handleSwitchProviderAndRetry,
    handleSwitchWorktree,
    handleLoadEarlierFromServer,
    handleRewindToUserMessage,
    handleForkSession,
  };
}
