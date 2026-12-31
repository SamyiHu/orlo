import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectPopover } from "./SelectPopover";
import { WorktreeMergeModal } from "./WorktreeMergeModal";
import type { SplitMarkdownDoc } from "./MarkdownSplitPane";
import { SubSessionView } from "./SubSessionView";
import { groupMessagesForRender } from "./TurnTraceGroup";
import type { CodePreviewTarget } from "./CodePreviewSplitPane";
import type { ArtifactPayload } from "./ArtifactPreviewPane";

const TerminalDrawer = lazy(() =>
  import("./TerminalDrawer").then((m) => ({ default: m.TerminalDrawer }))
);
import { Shield } from "lucide-react";
import { api } from "../api/client";
import {
  applyProviderConfigSelections,
  cacheProviderConfigOptions,
  loadProviderConfigCacheForModel,
  loadProviderConfigSelections,
  saveProviderConfigSelection,
} from "../utils/providerConfigPrefs";
import { loadUiPrefs, type TraceDisplayMode } from "../utils/uiPrefs";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import {
  EMPTY_THREAD_DRAFT,
  NO_PROJECT_ID,
  resolveDraftKey,
  useWorkbenchStore,
} from "../stores/workbenchStore";
import type {
  ChatAttachment,
  PluginInfo,
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../types";
import type { LiveProgressSnapshot } from "../utils/markdownStream";
import type { ConfigOptionItem, ContextChip } from "./AgentComposer";
import {
  isPluginUiCapable,
  resolveSplitPaneEnabled,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { useWindowStore } from "../stores/windowStore";
import { useI18n } from "../i18n";

import { getPolicyOptions } from "../features/daily/constants";
import { DailyComposerDock } from "../features/daily/DailyComposerDock";
import { DailyConversationStream } from "../features/daily/DailyConversationStream";
import { DailyHomeStage } from "../features/daily/DailyHomeStage";
import { DailySplitPaneHost } from "../features/daily/DailySplitPaneHost";
import type { SideQuestionQuote } from "../features/daily/SideQuestionPane";
import { GitContextDrawer } from "../features/daily/GitContextDrawer";
import { WorkbenchHeader } from "../features/daily/WorkbenchHeader";
import { useBackgroundTasksAndSwarm } from "../features/daily/useBackgroundTasksAndSwarm";
import { useGitDiffContext } from "../features/daily/useGitDiffContext";
import { usePaneGeometry } from "../features/daily/usePaneGeometry";
import { useSlashCommands } from "../features/daily/useSlashCommands";
import { useThreadActions } from "../features/daily/useThreadActions";
import { useThreadStream } from "../features/daily/useThreadStream";
import { useTurnNavigation } from "../features/daily/useTurnNavigation";
import { useWorkbenchPrefsAndCatalog } from "../features/daily/useWorkbenchPrefsAndCatalog";
import { useWorkbenchShellSync } from "../features/daily/useWorkbenchShellSync";

/** Minimum chat column width while a right split pane is open (single-row folded composer fits cleanly). */
const SPLIT_CHAT_MIN_PX = 300;

interface DailyWorkbenchProps {
  framelessTitlebar?: boolean;
}

export const DailyWorkbench: React.FC<DailyWorkbenchProps> = ({ framelessTitlebar = false }) => {
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const selectRun = useRunStore((s) => s.selectRun);

  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const setMode = useGraphStore((s) => s.setMode);

  const projects = useWorkbenchStore((s) => s.projects);
  const threads = useWorkbenchStore((s) => s.threads);
  const delegations = useWorkbenchStore((s) => s.delegations);
  const activeSubSessionId = useWorkbenchStore((s) => s.activeSubSessionId);
  const refreshDelegations = useWorkbenchStore((s) => s.refreshDelegations);
  const openSubSession = useWorkbenchStore((s) => s.openSubSession);
  const closeSubSession = useWorkbenchStore((s) => s.closeSubSession);
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const setSelectedProjectId = useWorkbenchStore((s) => s.setSelectedProjectId);
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const pendingMessageJump = useWorkbenchStore((s) => s.pendingMessageJump);
  const clearPendingMessageJump = useWorkbenchStore((s) => s.clearPendingMessageJump);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const refreshAll = useWorkbenchStore((s) => s.refreshAll);
  const refreshThreads = useWorkbenchStore((s) => s.refreshThreads);
  const renameThread = useWorkbenchStore((s) => s.renameThread);
  const patchThreadTitle = useWorkbenchStore((s) => s.patchThreadTitle);
  const drawerOpen = useWorkbenchStore((s) => s.drawerOpen);
  const setDrawerOpen = useWorkbenchStore((s) => s.setDrawerOpen);
  const drawerTab = useWorkbenchStore((s) => s.drawerTab);
  const setDrawerTab = useWorkbenchStore((s) => s.setDrawerTab);
  const preferredProviderId = useWorkbenchStore((s) => s.preferredProviderId);
  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const preferredPermissionPolicy = useWorkbenchStore((s) => s.preferredPermissionPolicy);
  const setPreferredPermissionPolicy = useWorkbenchStore((s) => s.setPreferredPermissionPolicy);
  const useWorktreeForNew = useWorkbenchStore((s) => s.useWorktreeForNew);
  const setUseWorktreeForNew = useWorkbenchStore((s) => s.setUseWorktreeForNew);

  const providers = overview?.acp_providers || [];
  const preferredAvail = providers.find(
    (p) => (p.provider_id || p.id) === preferredProviderId && p.available
  );
  const overviewDefaultAvail = providers.find(
    (p) => (p.provider_id || p.id) === overview?.default_provider_id && p.available
  );
  const defaultPid =
    preferredAvail?.provider_id ||
    preferredAvail?.id ||
    overviewDefaultAvail?.provider_id ||
    overviewDefaultAvail?.id ||
    providers.find((p) => p.available)?.provider_id ||
    overview?.default_provider_id ||
    "agy-acp";

  // Active thread live state
  const [detail, setDetail] = useState<SupervisorSessionDetail | null>(null);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [visibleBlockCount, setVisibleBlockCount] = useState(40);
  const [hasMoreEarlier, setHasMoreEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [streamNonce, setStreamNonce] = useState(0);
  const [streamBuf, setStreamBuf] = useState("");
  const [thoughtBuf, setThoughtBuf] = useState("");
  const streamPendingRef = useRef("");
  const thoughtPendingRef = useRef("");
  const streamRafRef = useRef<number | null>(null);
  const [permissions, setPermissions] = useState<SupervisorPermission[]>([]);

  const flushPendingDeltas = useCallback(() => {
    streamRafRef.current = null;
    if (streamPendingRef.current) {
      const chunk = streamPendingRef.current;
      streamPendingRef.current = "";
      setStreamBuf((prev) => prev + chunk);
    }
    if (thoughtPendingRef.current) {
      const chunk = thoughtPendingRef.current;
      thoughtPendingRef.current = "";
      setThoughtBuf((prev) => prev + chunk);
    }
  }, []);

  const resetLiveBuffers = useCallback(() => {
    if (streamRafRef.current !== null) {
      window.clearTimeout(streamRafRef.current);
      streamRafRef.current = null;
    }
    streamPendingRef.current = "";
    thoughtPendingRef.current = "";
  }, []);

  const [traceDisplayMode, setTraceDisplayMode] = useState<TraceDisplayMode>(
    () => loadUiPrefs().traceDisplayMode || "segmented"
  );
  const groupedBlocks = useMemo(
    () => groupMessagesForRender(messages, detail?.provider_id || defaultPid, traceDisplayMode),
    [messages, detail?.provider_id, defaultPid, traceDisplayMode]
  );
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [turning, setTurning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const lastCancelAtRef = useRef<number>(0);
  const [connectError, setConnectError] = useState("");
  const [liveSpeedState, setLiveSpeedState] = useState<{
    tps: number | null;
    streaming: boolean;
  }>({ tps: null, streaming: false });
  const handleLiveSpeedUpdate = useCallback((tps: number | null, streaming: boolean) => {
    setLiveSpeedState((prev) =>
      prev.tps === tps && prev.streaming === streaming ? prev : { tps, streaming }
    );
  }, []);

  // Seamless live-to-finalized assistant output handoff:
  // historical messages loaded via snapshot/pagination render immediately, while live replies
  // stream character-by-character and hand off seamlessly at the exact revealed offset without flash.
  const historicalAssistantKeysRef = useRef<Set<string>>(new Set());
  const lastLiveMsgProgressRef = useRef<LiveProgressSnapshot>({ text: "", revealedLen: 0 });
  const msgHandoffMapRef = useRef<Map<string, { seedLen: number; fromLive: boolean }>>(new Map());

  const handleSnapshotMessages = useCallback((initialMsgs: SupervisorMessage[]) => {
    const nextSet = new Set<string>();
    for (let i = 0; i < initialMsgs.length; i += 1) {
      const m = initialMsgs[i];
      if (m.role === "assistant" && m.id !== undefined && m.id !== null) {
        nextSet.add(String(m.id));
      }
    }
    historicalAssistantKeysRef.current = nextSet;
    lastLiveMsgProgressRef.current = { text: "", revealedLen: 0 };
    msgHandoffMapRef.current.clear();
  }, []);

  const handleLiveMsgRevealProgress = useCallback((text: string, revealedLen: number) => {
    lastLiveMsgProgressRef.current = { text, revealedLen };
  }, []);

  const handleCopyAssistantContent = useCallback(
    (content: string) => {
      void navigator.clipboard?.writeText(content);
      showToast("已复制回复内容", "ok");
    },
    [showToast]
  );

  // Split pane & terminal layout state
  const [pluginSplitLayoutMode, setPluginSplitLayoutMode] = useState<"split" | "full">("split");
  const activeSplitPluginId = usePluginUiStore((s) => s.activeSplitPluginId);
  const splitPluginLaunchParams = usePluginUiStore((s) => s.splitPluginLaunchParams);
  const openPluginSplitPane = usePluginUiStore((s) => s.openPluginSplitPane);
  const closePluginSplitPane = usePluginUiStore((s) => s.closePluginSplitPane);
  const [terminalOpen, setTerminalOpen] = useState<boolean>(false);
  const [terminalHeight, setTerminalHeight] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem("wf_terminal_height");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 150 && n <= 540 ? n : 230;
    } catch {
      return 230;
    }
  });
  const [selectedCanvasWfId, setSelectedCanvasWfId] = useState<string | null>(null);
  const [canvasLayoutMode, setCanvasLayoutMode] = useState<"split" | "full">("split");
  const [splitDocs, setSplitDocs] = useState<SplitMarkdownDoc[]>([]);
  const [activeSplitDocId, setActiveSplitDocId] = useState<string | null>(null);
  const [mdLayoutMode, setMdLayoutMode] = useState<"split" | "full">("split");
  const [previewFileTarget, setPreviewFileTarget] = useState<CodePreviewTarget | null>(null);
  const [codePreviewLayoutMode, setCodePreviewLayoutMode] = useState<"split" | "full">("split");
  const [sideQuestionOpen, setSideQuestionOpen] = useState<boolean>(false);
  const [sideQuestionLayoutMode, setSideQuestionLayoutMode] = useState<"split" | "full">("split");
  const [sideQuestionPendingQuote, setSideQuestionPendingQuote] = useState<SideQuestionQuote | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);

  const activeDraftKey = resolveDraftKey(activeThreadId, selectedProjectId);
  const activeDraft =
    useWorkbenchStore((s) => s.composerDrafts[activeDraftKey]) || EMPTY_THREAD_DRAFT;
  const setThreadDraftText = useWorkbenchStore((s) => s.setThreadDraftText);
  const setThreadDraftChips = useWorkbenchStore((s) => s.setThreadDraftChips);
  const setThreadDraftAttachments = useWorkbenchStore((s) => s.setThreadDraftAttachments);
  const composerDraft = activeDraft.text;
  const composerDraftChips = activeDraft.chips;
  const composerDraftAttachments = activeDraft.attachments;
  const setComposerDraft: React.Dispatch<React.SetStateAction<string>> = useCallback(
    (next) => setThreadDraftText(activeDraftKey, next),
    [activeDraftKey, setThreadDraftText]
  );
  const setComposerDraftChips: React.Dispatch<React.SetStateAction<ContextChip[]>> = useCallback(
    (next) => setThreadDraftChips(activeDraftKey, next),
    [activeDraftKey, setThreadDraftChips]
  );
  const setComposerDraftAttachments: React.Dispatch<React.SetStateAction<ChatAttachment[]>> =
    useCallback(
      (next) => setThreadDraftAttachments(activeDraftKey, next),
      [activeDraftKey, setThreadDraftAttachments]
    );
  const loadEarlierRef = useRef<() => Promise<void>>(async () => {});

  const {
    orchProfiles,
    orchProfileId,
    setOrchProfileId,
    mcpServers,
    mcpPopoverOpen,
    setMcpPopoverOpen,
    mcpPopoverRef,
    mcpHoverPill,
    setMcpHoverPill,
    handleQuickToggleMcp,
    extractingMemory,
    extractStatus,
    handleExtractMemory,
    homeLayout,
    sendShortcut,
    holidayTheme,
    pendingThemeApplyRef,
  } = useWorkbenchPrefsAndCatalog({
    activeThreadId,
    detailProjectId: detail?.project_id,
    overviewTestMode: overview?.test_mode,
    messages,
    turning,
    setTraceDisplayMode,
    showToast,
  });

  const {
    scrollRef,
    stickyRef,
    turnElMapRef,
    activeTurnKey,
    highlightedTurnKey,
    highlightedMsgSeq,
    userTurns,
    syncActiveTurnFromScroll,
    handleJumpToTurn,
    handleLiveRevealScrollTick,
    resetTurnNavigation,
  } = useTurnNavigation({
    activeThreadId,
    detailSessionId: detail?.session_id,
    messages,
    groupedBlocks,
    visibleBlockCount,
    setVisibleBlockCount,
    hasMoreEarlier,
    loadingEarlier,
    loadEarlierRef,
    pendingMessageJump,
    clearPendingMessageJump,
    streamBuf,
    thoughtBuf,
    permissions,
    turning,
    connecting,
    terminalOpen,
    terminalHeight,
  });

  const activeProject = useMemo(() => {
    if (activeThreadId) {
      if (detail && detail.session_id === activeThreadId) {
        if (!detail.project_id) return null;
        return projects.find((p) => p.id === detail.project_id) || null;
      }
      const threadSummary = threads.find((t) => t.session_id === activeThreadId);
      if (threadSummary) {
        if (!threadSummary.project_id) return null;
        return projects.find((p) => p.id === threadSummary.project_id) || null;
      }
    }
    if (selectedProjectId === NO_PROJECT_ID) return null;
    return projects.find((p) => p.id === selectedProjectId) || projects[0] || null;
  }, [activeThreadId, detail, projects, selectedProjectId, threads]);

  const handlePickNewProjectFolder = useCallback(() => {
    setAddProjectOpen(true);
  }, [setAddProjectOpen]);

  const effectiveWorktreePath = detail?.worktree_path || undefined;
  const activeWorkspaceDir = effectiveWorktreePath || activeProject?.path || undefined;
  const activeWorkspaceDirRef = useRef<string | undefined>(activeWorkspaceDir);
  activeWorkspaceDirRef.current = activeWorkspaceDir;
  useEffect(() => {
    (window as unknown as { __WF_ACTIVE_WORKSPACE_CWD__?: string }).__WF_ACTIVE_WORKSPACE_CWD__ =
      activeWorkspaceDir;
    return () => {
      delete (window as unknown as { __WF_ACTIVE_WORKSPACE_CWD__?: string })
        .__WF_ACTIVE_WORKSPACE_CWD__;
    };
  }, [activeWorkspaceDir]);

  const closeBgTaskSplitRef = useRef<() => void>(() => {});
  const onBeforeOpenDiff = useCallback(() => {
    setSelectedCanvasWfId(null);
    setActiveSplitDocId(null);
    setPreviewFileTarget(null);
    closeBgTaskSplitRef.current();
    closePluginSplitPane();
  }, [closePluginSplitPane]);

  const {
    worktrees,
    diffFiles,
    diffCurrentBranch,
    loadingDiff,
    selectedDiffPath,
    setSelectedDiffPath,
    activeDiffDetail,
    setActiveDiffDetail,
    loadingFileDiff,
    diffLayoutMode,
    diffComments,
    diffCommentCountsByPath,
    stagedFilesCount,
    stagingBusy,
    commitMsg,
    setCommitMsg,
    committing,
    suggestingCommit,
    commitFlashSeq,
    mergeTargetWtPath,
    setMergeTargetWtPath,
    newWtTask,
    setNewWtTask,
    creatingWt,
    qaOutput,
    setQaOutput,
    runningQa,
    refreshProjectContext,
    handleAddDiffComment,
    handleRemoveDiffComment,
    handleClearDiffComments,
    handleSendDiffCommentsToChat,
    handleToggleStageFile,
    handleToggleStageAll,
    handleSuggestCommitMsg,
    handleGitCommit,
    handleQuoteDiffToChat,
    handleToggleDiffLayout,
    handleRefreshActiveDiff,
    handleSelectDiffNav,
    handleRevertDiffNav,
    handleRunQuickAction,
    handleCreateWorktree,
  } = useGitDiffContext({
    activeProject,
    effectiveWorktreePath,
    providerId: detail?.provider_id || defaultPid || undefined,
    drawerOpen,
    drawerTab,
    setDrawerOpen,
    setDrawerTab,
    setComposerDraft,
    setComposerDraftChips,
    onBeforeOpenDiff,
    showToast,
  });

  const onCloseOtherSplitPanesForBg = useCallback(() => {
    setSelectedDiffPath(null);
    setActiveDiffDetail(null);
    setSelectedCanvasWfId(null);
    setActiveSplitDocId(null);
    setPreviewFileTarget(null);
    setSideQuestionOpen(false);
    closePluginSplitPane();
  }, [setSelectedDiffPath, setActiveDiffDetail, closePluginSplitPane]);

  const {
    overviewOpen,
    setOverviewOpen,
    selectedBgTaskId,
    setSelectedBgTaskId,
    bgTaskSplitOpen,
    setBgTaskSplitOpen,
    bgSplitTab,
    setBgSplitTab,
    bgTaskLayoutMode,
    setBgTaskLayoutMode,
    swarmBoards,
    activeSwarmScopeId,
    setActiveSwarmScopeId,
    replayHistoricalBoard,
    setReplayHistoricalBoard,
    activeOrchProfile,
    isSwarmBoardProfile,
    hasSwarmBoardContext,
    commandBgTasks,
    sessionBgTasks,
    activeDelegation,
    activeSubParentId,
    activeSubParentTitle,
    activeSubSiblings,
    activeRunningSubagents,
    activeThreadDelegations,
    refreshBgTasks,
    handleBgTaskUpdate,
    handleStopBgTask,
    handleRemoveBgTask,
    handleClearFinishedBgTasks,
    handleOpenBgTasks,
    refreshSwarmBoards,
    handleOpenSwarmBoard,
    handleOpenSubSession,
    handleStopDelegation,
  } = useBackgroundTasksAndSwarm({
    activeThreadId,
    turning,
    detailTitle: detail?.title,
    threads,
    delegations,
    activeSubSessionId,
    refreshDelegations,
    openSubSession,
    closeSubSession,
    orchProfiles,
    orchProfileId,
    onCloseOtherSplitPanes: onCloseOtherSplitPanesForBg,
    showToast,
  });
  closeBgTaskSplitRef.current = () => setBgTaskSplitOpen(false);

  const openMarkdownInSplit = useCallback((id: string, content: string, subtitle?: string) => {
    const headingMatch = content.match(/^#{1,3}\s+(.+)$/m);
    const firstLine = (headingMatch?.[1] || content.split(/\r?\n/).find((l) => l.trim()) || "回复预览")
      .replace(/[*`#]/g, "")
      .trim();
    const title = firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine || "回复预览";
    setSelectedDiffPath(null);
    setActiveDiffDetail(null);
    setSelectedCanvasWfId(null);
    setPreviewFileTarget(null);
    setBgTaskSplitOpen(false);
    closePluginSplitPane();
    setSplitDocs((prev) => {
      const exists = prev.some((d) => d.id === id);
      return exists
        ? prev.map((d) => (d.id === id ? { ...d, title, subtitle, content } : d))
        : [...prev, { id, title, subtitle, content }];
    });
    setActiveSplitDocId(id);
    setMdLayoutMode("split");
  }, [closePluginSplitPane, setActiveDiffDetail, setBgTaskSplitOpen, setSelectedDiffPath]);

  // E5 + Global Ctrl+`: toggle or open the lazy on-demand ConPTY terminal drawer
  useEffect(() => {
    const onToggleTerm = (e: Event) => {
      const detail = (e as CustomEvent<{ forceOpen?: boolean }>).detail;
      setTerminalOpen((v) => (detail?.forceOpen ? true : !v));
    };
    window.addEventListener("wf:toggle-terminal", onToggleTerm);
    return () => window.removeEventListener("wf:toggle-terminal", onToggleTerm);
  }, []);

  // P2: Intercept clickable file:// chips in AgentMarkdown to preview inline with line highlighting
  useEffect(() => {
    const onPreviewFile = (e: Event) => {
      const ce = e as CustomEvent<CodePreviewTarget>;
      if (!ce.detail?.path) return;
      ce.preventDefault();
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
      setSelectedCanvasWfId(null);
      setActiveSplitDocId(null);
      setBgTaskSplitOpen(false);
      closePluginSplitPane();
      setPreviewFileTarget({
        path: ce.detail.path,
        label: ce.detail.label || ce.detail.path,
        lineTag: ce.detail.lineTag,
        href: ce.detail.href,
        cwd: ce.detail.cwd || activeWorkspaceDirRef.current,
      });
      setCodePreviewLayoutMode("split");
    };
    window.addEventListener("wf:preview-local-file", onPreviewFile);
    return () => window.removeEventListener("wf:preview-local-file", onPreviewFile);
  }, [closePluginSplitPane, setActiveDiffDetail, setBgTaskSplitOpen, setSelectedDiffPath]);

  const handleChangeTerminalHeight = useCallback((nextH: number) => {
    setTerminalHeight(nextH);
    try {
      window.localStorage.setItem("wf_terminal_height", String(nextH));
    } catch {
      // ignore
    }
  }, []);

  const handleQuoteTerminalOutput = useCallback(
    (snippet: string, cwd: string) => {
      const shortSnippet = snippet.slice(0, 1600).trim();
      const lineCount = shortSnippet ? shortSnippet.split(/\r?\n/).length : 0;
      const newChip: ContextChip = {
        id: `code:terminal:${Date.now()}`,
        kind: "code",
        label: `终端输出 · ${lineCount} 行`,
        value: "terminal",
        language: "text",
        snippet: shortSnippet,
      };
      setComposerDraftChips((prev) => [...prev, newChip]);
      showToast(`已添加终端输出引用片段（${cwd}）`, "ok");
    },
    [showToast]
  );

  const refreshProjectContextRef = useRef(refreshProjectContext);
  refreshProjectContextRef.current = refreshProjectContext;
  const refreshThreadsRef = useRef(refreshThreads);
  refreshThreadsRef.current = refreshThreads;
  const queueRevRef = useRef<number>(0);

  const {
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
  } = useThreadActions({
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
  });
  loadEarlierRef.current = handleLoadEarlierFromServer;

  // Reset local view scroll/buffers and subscribe to thread SSE stream
  useEffect(() => {
    setConnectError("");
    resetLiveBuffers();
    setVisibleBlockCount(40);
    resetTurnNavigation();
    setStreamBuf("");
    setThoughtBuf("");
    setBgTaskSplitOpen(false);
    resetQueueActionState();
    if (!activeThreadId) {
      setHasMoreEarlier(false);
    }
  }, [
    activeThreadId,
    streamNonce,
    resetLiveBuffers,
    resetTurnNavigation,
    setBgTaskSplitOpen,
    resetQueueActionState,
  ]);

  useThreadStream({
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
    onSnapshotMessages: handleSnapshotMessages,
    onLiveSpeedUpdate: handleLiveSpeedUpdate,
    onBgTaskUpdate: handleBgTaskUpdate,
    patchThreadTitle,
    showToast,
  });

  const currentProviderId = detail?.provider_id || defaultPid;
  const fallbackProviders = providers
    .filter((p) => (p.provider_id || p.id) !== currentProviderId && p.available)
    .map((p) => p.provider_id || p.id || "");
  const isLive = Boolean(detail?.live);
  const workflows = overview?.workflows || [];
  const { locale, t, pick } = useI18n();

  // Issue #20: Hydrate & probe per-provider config_options (model / reasoning_effort / mode)
  // on the New Chat Home stage so users can pre-select before Turn 1.
  const [homeConfigState, setHomeConfigState] = useState<{
    pid: string;
    selections: Record<string, string>;
  }>(() => ({
    pid: defaultPid,
    selections: loadProviderConfigSelections()[defaultPid] || {},
  }));
  const homeConfigSelections = useMemo(
    () =>
      homeConfigState.pid === defaultPid
        ? homeConfigState.selections
        : loadProviderConfigSelections()[defaultPid] || {},
    [homeConfigState, defaultPid]
  );
  const [homeRawConfigOptions, setHomeRawConfigOptions] = useState<ConfigOptionItem[]>(() => {
    const sel = loadProviderConfigSelections()[defaultPid] || {};
    return loadProviderConfigCacheForModel(defaultPid, sel.model || undefined);
  });
  const [homeLoadingModels, setHomeLoadingModels] = useState(false);

  const selectedHomeModel = useMemo(() => {
    const direct = (homeConfigSelections.model || "").trim();
    if (direct) return direct;
    const modelOpt = homeRawConfigOptions.find(
      (o) =>
        String(o.category || "").toLowerCase() === "model" ||
        String(o.id || "").toLowerCase() === "model"
    );
    if (modelOpt && typeof homeConfigSelections[modelOpt.id] === "string") {
      return homeConfigSelections[modelOpt.id].trim();
    }
    return "";
  }, [homeConfigSelections, homeRawConfigOptions]);

  useEffect(() => {
    if (activeThreadId || !defaultPid) return;
    setHomeConfigState({
      pid: defaultPid,
      selections: loadProviderConfigSelections()[defaultPid] || {},
    });
  }, [activeThreadId, defaultPid]);

  useEffect(() => {
    if (activeThreadId || !defaultPid) return;
    const targetModel = selectedHomeModel || undefined;
    const cached = loadProviderConfigCacheForModel(defaultPid, targetModel);
    if (cached.length > 0) {
      setHomeRawConfigOptions(cached);
    }

    const ac = new AbortController();
    if (cached.length === 0) {
      setHomeLoadingModels(true);
    }
    void api
      .getProviderConfigOptions(defaultPid, {
        probe: true,
        cwd: activeProject?.path || undefined,
        model: targetModel,
        signal: ac.signal,
      })
      .then((res) => {
        if (ac.signal.aborted) return;
        const opts = Array.isArray(res?.config_options) ? res.config_options : [];
        if (opts.length > 0) {
          cacheProviderConfigOptions(defaultPid, opts);
          setHomeRawConfigOptions(opts);
        } else if (cached.length === 0) {
          setHomeRawConfigOptions([]);
        }
      })
      .catch(() => {
        // Graceful degradation: never block New Chat Home when provider probe fails
      })
      .finally(() => {
        if (!ac.signal.aborted) setHomeLoadingModels(false);
      });
    return () => ac.abort();
  }, [activeThreadId, defaultPid, activeProject?.path, selectedHomeModel]);

  const homeConfigOptions = useMemo(
    () => applyProviderConfigSelections(homeRawConfigOptions, homeConfigSelections),
    [homeRawConfigOptions, homeConfigSelections]
  );

  const handleChangeHomeConfig = useCallback(
    (cid: string, val: string, label?: string) => {
      const nextSel = saveProviderConfigSelection(defaultPid, cid, val);
      setHomeConfigState({ pid: defaultPid, selections: nextSel });
      const cidLow = cid.toLowerCase();
      const friendlyName =
        cidLow === "model"
          ? pick("模型", "model")
          : cidLow === "mode"
            ? pick("模式", "mode")
            : cidLow.includes("effort") || cidLow.includes("thought")
              ? pick("思考深度", "effort")
              : cid;
      showToast(
        pick(`已预选${friendlyName}：${label || val}`, `Pre-selected ${friendlyName}: ${label || val}`),
        "ok"
      );
    },
    [defaultPid, pick, showToast]
  );

  const openWindow = useWindowStore((s) => s.openWindow);
  const openImageLightbox = useWindowStore((s) => s.openImageLightbox);

  const handleReviewChanges = useCallback(() => {
    setDrawerTab("diff");
    setDrawerOpen(true);
  }, [setDrawerTab, setDrawerOpen]);

  const handleExpandArtifact = useCallback(
    (art: ArtifactPayload, itemKey?: string) => {
      openWindow({
        id: `artifact-${itemKey || "msg"}-${art.id}`,
        kind: "artifact_preview",
        title: art.title,
        runId: activeThreadId || "",
        artifact: art,
        w: 880,
        h: 600,
      });
    },
    [activeThreadId, openWindow]
  );
  const pinnedInThread = usePluginUiStore((s) => s.pinnedInThread);
  const bubbleEnabledMap = usePluginUiStore((s) => s.bubbleEnabled);
  const pinWidgetInThread = usePluginUiStore((s) => s.pinWidgetInThread);
  const unpinWidgetInThread = usePluginUiStore((s) => s.unpinWidgetInThread);
  const setBubbleEnabled = usePluginUiStore((s) => s.setBubbleEnabled);
  const setOpenDockPopoverId = usePluginUiStore((s) => s.setOpenDockPopoverId);
  const policyOptions = getPolicyOptions(locale);

  const currentPermissionPolicy = detail?.permission_policy || preferredPermissionPolicy;
  const currentPolicyMeta = policyOptions.find((p) => p.value === currentPermissionPolicy);
  const handlePermissionPolicyChange = useCallback(
    (val: string) => {
      const nextPol = val as
        | "auto_all"
        | "auto_workspace_edit"
        | "auto_safe_all"
        | "auto_wf_read"
        | "ask_all";
      setPreferredPermissionPolicy(nextPol);
      if (activeThreadId) {
        void api
          .setSessionPolicy(activeThreadId, nextPol)
          .then(() => {
            setDetail((d) => (d ? { ...d, permission_policy: nextPol } : d));
            showToast(
              nextPol === "auto_all"
                ? pick("已切换为完全放行（仍保留隐私模式与关键流程人工确认）", "Switched to Allow All (privacy & L2 gates remain active)")
                : pick("已更新操作审批策略", "Permission policy updated"),
              nextPol === "auto_all" ? "info" : "ok"
            );
          })
          .catch((err: any) => showToast(err?.message || t("common.opFailed"), "error"));
      }
    },
    [activeThreadId, pick, setPreferredPermissionPolicy, showToast, t]
  );
  const permissionControl = useMemo(
    () => (
      <SelectPopover
        size="pill"
        preferDirection="up"
        minMenuWidth={260}
        maxMenuWidth={296}
        leadingIcon={<Shield size={13} />}
        className="composer-perm-pill"
        title={`${currentPolicyMeta?.label || pick("权限闸门", "Permission Gate")} · ${pick("Workflow 工作台权限闸门（兜底拦截所有 ACP 引擎的敏感路径与越界操作）", "Orlo permission guard for all ACP tool calls")}`}
        value={currentPermissionPolicy}
        options={policyOptions.map((p) => ({
          value: p.value,
          label: p.label,
          subtitle: p.description,
          badge: p.badge,
        }))}
        onChange={handlePermissionPolicyChange}
      />
    ),
    [currentPermissionPolicy, currentPolicyMeta?.label, handlePermissionPolicyChange, pick, policyOptions]
  );

  const activeSplitPlugin = useMemo<PluginInfo | null>(() => {
    if (!activeSplitPluginId) return null;
    const list = (overview?.plugins || []) as PluginInfo[];
    const found = list.find((p) => (p.tool_id || p.id) === activeSplitPluginId) || null;
    if (!found || !found.enabled || !resolveSplitPaneEnabled(found)) return null;
    return found;
  }, [activeSplitPluginId, overview?.plugins]);

  // Auto-close active plugin split pane if the plugin becomes disabled or removed
  useEffect(() => {
    if (!activeSplitPluginId || !overview?.plugins) return;
    if (!activeSplitPlugin) {
      closePluginSplitPane();
    }
  }, [activeSplitPluginId, activeSplitPlugin, overview?.plugins, closePluginSplitPane]);

  // Whenever any plugin opens in the right split pane (from header, dock, or ctx.get("splitPane").open()),
  // close mutually exclusive built-in split panes so the plugin panel takes clean focus.
  useEffect(() => {
    if (!activeSplitPlugin) return;
    setSelectedDiffPath(null);
    setActiveDiffDetail(null);
    setSelectedCanvasWfId(null);
    setSplitDocs([]);
    setActiveSplitDocId(null);
    setPreviewFileTarget(null);
    setBgTaskSplitOpen(false);
    setSideQuestionOpen(false);
  }, [activeSplitPlugin]);

  const openSideQuestion = useCallback(
    (selectedText?: string, messageExcerpt?: string) => {
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
      setSelectedCanvasWfId(null);
      setSplitDocs([]);
      setActiveSplitDocId(null);
      setPreviewFileTarget(null);
      setBgTaskSplitOpen(false);
      closePluginSplitPane();
      setSideQuestionLayoutMode("split");
      setSideQuestionOpen(true);
      if (selectedText && selectedText.trim()) {
        setSideQuestionPendingQuote({
          text: selectedText.trim(),
          excerpt: messageExcerpt,
          nonce: Date.now(),
        });
      }
    },
    [closePluginSplitPane, setActiveDiffDetail, setBgTaskSplitOpen, setSelectedDiffPath]
  );

  const handleQuoteTextToMainComposer = useCallback(
    (snippetText: string, customLabel?: string) => {
      const clean = snippetText.trim();
      if (!clean) return;
      const preview = clean.replace(/\s+/g, " ").slice(0, 28);
      const label = customLabel || `“${preview}${clean.length > 28 ? "…" : ""}”`;
      const chipId = `code:quote:${Date.now()}`;
      const chip: ContextChip = {
        id: chipId,
        kind: "code",
        label,
        value: "quote",
        snippet: clean.slice(0, 3200),
      };
      setComposerDraftChips((prev) => [...prev, chip]);
      showToast(
        pick("已引用到主输入框", "Quoted into main composer"),
        "ok"
      );
    },
    [pick, setComposerDraftChips, showToast]
  );

  const handleForkFromHere = useCallback(
    (seq: number) => {
      void handleForkSession(seq);
    },
    [handleForkSession]
  );

  const handleQuoteSelectionToMain = useCallback(
    (sel: string) => {
      handleQuoteTextToMainComposer(sel);
    },
    [handleQuoteTextToMainComposer]
  );

  const handleOpenSideQuestionFromSelection = useCallback(
    (sel: string, excerpt?: string) => {
      openSideQuestion(sel, excerpt);
    },
    [openSideQuestion]
  );

  const activeSplitKey = selectedDiffPath
    ? `diff:${selectedDiffPath}`
    : selectedCanvasWfId
    ? `canvas:${selectedCanvasWfId}`
    : activeSplitDocId && splitDocs.length > 0
    ? `md:${activeSplitDocId}`
    : previewFileTarget
    ? `code:${previewFileTarget.path}:${previewFileTarget.lineTag || ""}`
    : activeSplitPlugin
    ? `plugin:${activeSplitPlugin.tool_id || activeSplitPlugin.id}`
    : sideQuestionOpen
    ? "side-question"
    : bgTaskSplitOpen
    ? "bg-tasks"
    : "";

  const activeSplitIsFull =
    (Boolean(selectedDiffPath) && diffLayoutMode === "full") ||
    (Boolean(selectedCanvasWfId) && canvasLayoutMode === "full") ||
    (Boolean(activeSplitDocId) && splitDocs.length > 0 && mdLayoutMode === "full") ||
    (Boolean(previewFileTarget) && codePreviewLayoutMode === "full") ||
    (Boolean(activeSplitPlugin) && pluginSplitLayoutMode === "full") ||
    (sideQuestionOpen && sideQuestionLayoutMode === "full") ||
    (bgTaskSplitOpen && bgTaskLayoutMode === "full");

  const {
    splitHostRef,
    splitAnimPhase,
    frozenSplitCloseGeom,
    setSplitPaneWidth,
    setDrawerWidth,
    resizingTarget,
    requestCloseSplitPane,
    startPaneResize,
    handleRequestPluginSplitMinWidth,
    splitPaneStyle,
    drawerStyle,
  } = usePaneGeometry({
    workspaceRef,
    drawerRef,
    drawerOpen,
    setDrawerOpen,
    activeSplitKey,
    activeSplitIsFull,
    activeSplitPlugin,
    activeSplitPluginId,
    splitPluginLaunchParams,
    pluginSplitLayoutMode,
    setPluginSplitLayoutMode,
    minChatPx: SPLIT_CHAT_MIN_PX,
  });

  const handleCloseDiffPane = useCallback(() => {
    requestCloseSplitPane(() => {
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
    }, diffLayoutMode === "full");
  }, [requestCloseSplitPane, diffLayoutMode]);

  const handleCloseSideQuestion = useCallback(() => {
    requestCloseSplitPane(() => {
      setSideQuestionOpen(false);
      setSideQuestionPendingQuote(null);
    }, sideQuestionLayoutMode === "full");
  }, [requestCloseSplitPane, sideQuestionLayoutMode]);

  // Global Ctrl+E toggle for Side Question when no chat text selection already handled it
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector("dialog[open]")) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "e") return;
      e.preventDefault();
      if (sideQuestionOpen) {
        handleCloseSideQuestion();
      } else {
        openSideQuestion();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCloseSideQuestion, openSideQuestion, sideQuestionOpen]);

  const sideQuestionProviderOptions = useMemo(
    () =>
      providers
        .map((p) => ({
          id: String(p.provider_id || p.id || ""),
          label: p.label || p.name || p.provider_id || p.id,
          enabled: p.available !== false,
          available: p.available,
        }))
        .filter((p) => Boolean(p.id)),
    [providers]
  );

  const hasAnySplitMounted = Boolean(activeSplitKey);
  const hasSplitPane = hasAnySplitMounted && !activeSplitIsFull && splitAnimPhase !== "closing";

  const isSwarmPanelOpen =
    bgTaskSplitOpen &&
    splitAnimPhase !== "closing" &&
    !selectedDiffPath &&
    !selectedCanvasWfId &&
    !(activeSplitDocId && splitDocs.length > 0) &&
    !previewFileTarget;

  const hasSwarmOrCollab =
    Boolean(activeThreadId) &&
    (orchProfileId !== "single" ||
      isSwarmBoardProfile ||
      swarmBoards.length > 0 ||
      isSwarmPanelOpen ||
      commandBgTasks.length > 0 ||
      delegations.length > 0);

  useWorkbenchShellSync({
    workspaceRef,
    setComposerDraftChips,
    activeProjectIsGit: Boolean(activeProject?.is_git),
    activeThreadId,
    connecting,
    turning,
    messages,
    diffFilesCount: diffFiles.length,
    hasQaOutput: Boolean(qaOutput),
    drawerOpen,
    drawerTab,
    setDrawerOpen,
    setDrawerTab,
    onRewindToUserMessage: handleRewindToUserMessage,
    onStop: handleStop,
    isSwarmPanelOpen,
    hasSwarmOrCollab,
    isSwarmBoardProfile,
    swarmBoards,
    activeSwarmScopeId,
    commandBgTasks,
    bgTaskLayoutMode,
    setBgTaskSplitOpen,
    activeSplitPluginId,
    pluginSplitLayoutMode,
    setPluginSplitLayoutMode,
    openPluginSplitPane,
    closePluginSplitPane,
    requestCloseSplitPane,
    onOpenSwarmBoard: handleOpenSwarmBoard,
    showToast,
  });

  const threadKey = activeThreadId || "__draft__";
  const uiPlugins = useMemo(
    () => (overview?.plugins || []).filter((p) => isPluginUiCapable(p)),
    [overview?.plugins]
  );
  const pinnedPlugins = useMemo(() => {
    const ids = pinnedInThread[threadKey] || [];
    return ids
      .map((id) => uiPlugins.find((p) => p.enabled && (p.tool_id || p.id) === id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
  }, [pinnedInThread, threadKey, uiPlugins]);

  const { enrichedSlashCommands, handleSlashCommand } = useSlashCommands({
    activeThreadId,
    threadKey,
    messagesCount: messages.length,
    orchProfiles,
    orchProfileId,
    workflows,
    uiPlugins,
    overview,
    pendingThemeApplyRef,
    startNewThreadDraft,
    setDrawerTab,
    setDrawerOpen,
    setActiveTab,
    pinWidgetInThread,
    setOpenDockPopoverId,
    setComposerDraft,
    handleExtractMemory,
    handleCompactSession,
    handleEvolveThread,
    handleSendInThread,
    runExplicitMultiAgentDispatch,
    handleResume,
    openLaunchModal,
    showToast,
  });

  const hasSplitDiffOrCanvas =
    (Boolean(selectedDiffPath) && diffLayoutMode === "split") ||
    (Boolean(selectedCanvasWfId) && canvasLayoutMode === "split") ||
    (bgTaskSplitOpen && bgTaskLayoutMode === "split");

  return (
    <div
      ref={workspaceRef}
      className={`ade-workspace${hasSplitPane ? " has-split-pane" : ""}${
        drawerOpen ? " has-drawer-open" : ""
      }${hasSplitDiffOrCanvas ? " has-split-diff-or-canvas" : ""}`}
    >
      <div className="ade-main-column">
        {activeSubSessionId ? (
          <SubSessionView
            parentSessionId={activeSubParentId}
            parentTitle={activeSubParentTitle}
            subSessionId={activeSubSessionId}
            delegation={activeDelegation}
            siblings={activeSubSiblings}
            traceDisplayMode={traceDisplayMode}
            projectId={activeProject?.id}
            worktreePath={effectiveWorktreePath}
            onBack={closeSubSession}
            onSelectSibling={(nextSubId) => openSubSession(activeSubParentId, nextSubId)}
            onStopDelegation={handleStopDelegation}
            showToast={showToast}
          />
        ) : (
        <>
        {(!framelessTitlebar || Boolean(activeThreadId)) && (
        <WorkbenchHeader
          framelessTitlebar={framelessTitlebar}
          activeThreadId={activeThreadId}
          detail={detail}
          setDetail={setDetail}
          turning={turning}
          isLive={isLive}
          connecting={connecting}
          projects={projects}
          activeProject={activeProject}
          currentBranch={diffCurrentBranch}
          useWorktreeForNew={useWorktreeForNew}
          setUseWorktreeForNew={setUseWorktreeForNew}
          onBranchChanged={() => void refreshProjectContext()}
          onSwitchWorktree={handleSwitchWorktree}
          setSelectedProjectId={setSelectedProjectId}
          onPickNewProjectFolder={handlePickNewProjectFolder}
          onRenameThread={renameThread}
          onResume={() => void handleResume()}
          runningQa={runningQa}
          onRunQuickAction={(id, label) => void handleRunQuickAction(id, label)}
          orchProfiles={orchProfiles}
          orchProfileId={orchProfileId}
          setOrchProfileId={setOrchProfileId}
          messagesCount={messages.length}
          extractStatus={extractStatus}
          extractingMemory={extractingMemory}
          onExtractMemory={() => void handleExtractMemory()}
          forking={forking}
          onForkThread={() => void handleForkSession()}
          sideQuestionOpen={sideQuestionOpen && splitAnimPhase !== "closing"}
          onToggleSideQuestion={() => {
            if (sideQuestionOpen) {
              handleCloseSideQuestion();
            } else {
              openSideQuestion();
            }
          }}
          diffFilesCount={diffFiles.length}
          hasQaOutput={Boolean(qaOutput)}
          drawerOpen={drawerOpen}
          drawerTab={drawerTab}
          setDrawerOpen={setDrawerOpen}
          setDrawerTab={setDrawerTab}
          terminalOpen={terminalOpen}
          onToggleTerminal={() => setTerminalOpen((v) => !v)}
          overviewOpen={overviewOpen}
          onOverviewOpenChange={(nextOpen) => {
            setOverviewOpen(nextOpen);
            if (nextOpen) {
              void refreshBgTasks();
              void refreshDelegations();
            }
          }}
          bgTasks={commandBgTasks}
          onSelectBgTask={(taskId) => handleOpenBgTasks(taskId)}
          onStopBgTask={handleStopBgTask}
          onRemoveBgTask={handleRemoveBgTask}
          onClearFinishedBgTasks={handleClearFinishedBgTasks}
          delegations={delegations}
          activeSubSessionId={activeSubSessionId}
          onOpenSubSession={handleOpenSubSession}
          onStopDelegation={handleStopDelegation}
          swarmBoardsCount={swarmBoards.length}
          swarmBoardActiveCount={
            swarmBoards.find((b) => b.scope_id === activeSwarmScopeId)?.member_count ||
            swarmBoards[0]?.member_count ||
            0
          }
          isSwarmProfile={isSwarmBoardProfile}
          swarmBoardOpen={isSwarmPanelOpen}
          onOpenSwarmBoard={(tab) => handleOpenSwarmBoard(tab)}
          onCloseSwarmBoard={() =>
            requestCloseSplitPane(() => setBgTaskSplitOpen(false), bgTaskLayoutMode === "full")
          }
          activePluginSplitId={
            activeSplitPlugin &&
            splitAnimPhase !== "closing" &&
            !selectedDiffPath &&
            !selectedCanvasWfId &&
            !(activeSplitDocId && splitDocs.length > 0) &&
            !previewFileTarget
              ? activeSplitPlugin.tool_id || activeSplitPlugin.id || null
              : null
          }
          onTogglePluginSplit={(plugin) => {
            const pid = plugin.tool_id || plugin.id || "";
            if (!pid) return;
            if (activeSplitPluginId === pid) {
              requestCloseSplitPane(
                () => closePluginSplitPane(true),
                pluginSplitLayoutMode === "full"
              );
            } else {
              setPluginSplitLayoutMode("split");
              openPluginSplitPane(pid);
            }
          }}
          showToast={showToast}
        />
        )}

        {/* Main Center: Hero New-Thread (4 Selectable Layouts) OR Active Editorial Conversation */}
        {!activeThreadId ? (
          <DailyHomeStage
            homeLayout={homeLayout}
            holidayTheme={holidayTheme}
            sendShortcut={sendShortcut}
            activeProject={activeProject}
            projects={projects}
            setSelectedProjectId={setSelectedProjectId}
            onPickNewProjectFolder={handlePickNewProjectFolder}
            useWorktreeForNew={useWorktreeForNew}
            setUseWorktreeForNew={setUseWorktreeForNew}
            orchProfiles={orchProfiles}
            orchProfileId={orchProfileId}
            setOrchProfileId={setOrchProfileId}
            mcpServers={mcpServers}
            mcpPopoverOpen={mcpPopoverOpen}
            setMcpPopoverOpen={setMcpPopoverOpen}
            mcpPopoverRef={mcpPopoverRef}
            mcpHoverPill={mcpHoverPill}
            setMcpHoverPill={setMcpHoverPill}
            onQuickToggleMcp={handleQuickToggleMcp}
            connectError={connectError}
            setConnectError={setConnectError}
            defaultPid={defaultPid}
            setPreferredProviderId={setPreferredProviderId}
            configOptions={homeConfigOptions}
            loadingModels={homeLoadingModels}
            onChangeConfig={handleChangeHomeConfig}
            fallbackProviders={fallbackProviders}
            isAuthErrorText={isAuthErrorText}
            onQuickAuthLogin={handleQuickAuthLogin}
            setActiveTab={setActiveTab}
            effectiveWorktreePath={effectiveWorktreePath}
            permissionControl={permissionControl}
            connecting={connecting}
            draftKey={activeDraftKey}
            composerDraft={composerDraft}
            setComposerDraft={setComposerDraft}
            composerDraftChips={composerDraftChips}
            setComposerDraftChips={setComposerDraftChips}
            composerDraftAttachments={composerDraftAttachments}
            setComposerDraftAttachments={setComposerDraftAttachments}
            enrichedSlashCommands={enrichedSlashCommands}
            onSlashCommand={handleSlashCommand}
            onCreateAndSend={handleCreateAndSend}
            onStop={handleStop}
            uiPlugins={uiPlugins}
            threadKey={threadKey}
            pinnedPlugins={pinnedPlugins}
            bubbleEnabledMap={bubbleEnabledMap}
            unpinWidgetInThread={unpinWidgetInThread}
            setBubbleEnabled={setBubbleEnabled}
            showToast={showToast}
            threads={threads}
            workflows={workflows}
            selectThread={selectThread}
            openLaunchModal={openLaunchModal}
            diffFilesCount={diffFiles.length}
            diffCurrentBranch={diffCurrentBranch}
            onOpenDiffDrawer={() => {
              setDrawerTab("diff");
              setDrawerOpen(true);
            }}
            onToggleTerminal={() => setTerminalOpen((v) => !v)}
          />
        ) : (
          <>
            {/* Active Conversation Stream + Left Turn Minimap */}
            <DailyConversationStream
              activeThreadId={activeThreadId}
              threadTitle={detail?.title}
              currentProviderId={currentProviderId}
              fallbackProviders={fallbackProviders}
              connectError={connectError}
              messagesCount={messages.length}
              groupedBlocks={groupedBlocks}
              visibleBlockCount={visibleBlockCount}
              setVisibleBlockCount={setVisibleBlockCount}
              hasMoreEarlier={hasMoreEarlier}
              loadingEarlier={loadingEarlier}
              turning={turning}
              connecting={connecting}
              stopping={stopping}
              permissions={permissions}
              streamBuf={streamBuf}
              thoughtBuf={thoughtBuf}
              traceDisplayMode={traceDisplayMode}
              lastUserPrompt={lastUserPrompt}
              userTurns={userTurns}
              activeTurnKey={activeTurnKey}
              highlightedTurnKey={highlightedTurnKey}
              highlightedMsgSeq={highlightedMsgSeq}
              scrollRef={scrollRef}
              stickyRef={stickyRef}
              turnElMapRef={turnElMapRef}
              historicalAssistantKeysRef={historicalAssistantKeysRef}
              lastLiveMsgProgressRef={lastLiveMsgProgressRef}
              msgHandoffMapRef={msgHandoffMapRef}
              workflows={workflows}
              activeProject={activeProject}
              diffFiles={diffFiles}
              sessionBgTasks={sessionBgTasks}
              isAuthErrorText={isAuthErrorText}
              onSyncActiveTurnFromScroll={syncActiveTurnFromScroll}
              onJumpToTurn={handleJumpToTurn}
              onResume={handleResume}
              onSwitchProviderAndRetry={handleSwitchProviderAndRetry}
              onQuickAuthLogin={handleQuickAuthLogin}
              onSendInThread={handleSendInThread}
              onLoadEarlierFromServer={handleLoadEarlierFromServer}
              onRewindToUserMessage={handleRewindToUserMessage}
              onOpenImageLightbox={openImageLightbox}
              onSelectRun={selectRun}
              onLoadGraph={loadGraph}
              onSetStudioMode={setMode}
              onSetActiveTab={setActiveTab}
              onLiveRevealScrollTick={handleLiveRevealScrollTick}
              onLiveMsgRevealProgress={handleLiveMsgRevealProgress}
              onCopyAssistantContent={handleCopyAssistantContent}
              onOpenMarkdownInSplit={openMarkdownInSplit}
              onOpenBgTasks={handleOpenBgTasks}
              onStopBgTask={handleStopBgTask}
              onReviewChanges={handleReviewChanges}
              onSelectChangedFile={handleSelectDiffNav}
              onExpandArtifact={handleExpandArtifact}
              compacting={compacting || Boolean(detail?.compacting)}
              onCompactSession={handleCompactSession}
              onForkFromHere={handleForkFromHere}
              onQuoteSelectionToMain={handleQuoteSelectionToMain}
              onOpenSideQuestionWithSelection={handleOpenSideQuestionFromSelection}
              showToast={showToast}
            />

            {/* Bottom Unified ADE Composer + Docked Quick Permission Approval */}
            <DailyComposerDock
              activeThreadId={activeThreadId}
              threadKey={threadKey}
              detail={detail}
              messages={messages}
              activeProject={activeProject}
              effectiveWorktreePath={effectiveWorktreePath}
              currentProviderId={currentProviderId}
              isLive={isLive}
              turning={turning}
              connecting={connecting}
              stopping={stopping}
              compacting={compacting}
              holidayTheme={holidayTheme}
              permissions={permissions}
              setPermissions={setPermissions}
              onSelectPermissionOption={handleSelectPermissionOption}
              refreshThreads={refreshThreads}
              pinnedPlugins={pinnedPlugins}
              bubbleEnabledMap={bubbleEnabledMap}
              unpinWidgetInThread={unpinWidgetInThread}
              setBubbleEnabled={setBubbleEnabled}
              activeRunningSubagents={activeRunningSubagents}
              queueCollapsed={queueCollapsed}
              setQueueCollapsed={setQueueCollapsed}
              steeringQueueId={steeringQueueId}
              removingQueueId={removingQueueId}
              onSteerQueuedPrompt={handleSteerQueuedPrompt}
              onEditQueuedPrompt={handleEditQueuedPrompt}
              onRemoveQueuedPrompt={handleRemoveQueuedPrompt}
              configOptions={configOptions}
              setConfigOptions={setConfigOptions}
              permissionControl={permissionControl}
              draftKey={activeDraftKey}
              composerDraft={composerDraft}
              setComposerDraft={setComposerDraft}
              composerDraftChips={composerDraftChips}
              setComposerDraftChips={setComposerDraftChips}
              composerDraftAttachments={composerDraftAttachments}
              setComposerDraftAttachments={setComposerDraftAttachments}
              enrichedSlashCommands={enrichedSlashCommands}
              onSlashCommand={handleSlashCommand}
              onSwitchProvider={handleSwitchProvider}
              onSendInThread={handleSendInThread}
              onStop={handleStop}
              activeThreadDelegations={activeThreadDelegations}
              liveSpeedState={liveSpeedState}
              onCompactSession={handleCompactSession}
              showToast={showToast}
            />
          </>
        )}

        {terminalOpen && (
          <Suspense
            fallback={
              <section
                className="ade-term-drawer"
                style={{ height: terminalHeight, alignItems: "center", justifyContent: "center" }}
              >
                <span className="wf-muted">正在按需加载本地终端模块...</span>
              </section>
            }
          >
            <TerminalDrawer
              projectId={activeProject?.id}
              projectName={activeProject?.name}
              worktreePath={effectiveWorktreePath}
              height={terminalHeight}
              onChangeHeight={handleChangeTerminalHeight}
              onQuoteOutputToChat={handleQuoteTerminalOutput}
              onClose={() => setTerminalOpen(false)}
            />
          </Suspense>
        )}
        </>
        )}
      </div>

      <DailySplitPaneHost
        hasSplitPane={hasSplitPane}
        hasAnySplitMounted={hasAnySplitMounted}
        activeSplitIsFull={activeSplitIsFull}
        splitAnimPhase={splitAnimPhase}
        frozenSplitCloseGeom={frozenSplitCloseGeom}
        resizingTarget={resizingTarget}
        splitHostRef={splitHostRef}
        splitPaneStyle={splitPaneStyle}
        startPaneResize={startPaneResize}
        setSplitPaneWidth={setSplitPaneWidth}
        requestCloseSplitPane={requestCloseSplitPane}
        selectedDiffPath={selectedDiffPath}
        activeDiffDetail={activeDiffDetail}
        loadingFileDiff={loadingFileDiff}
        diffLayoutMode={diffLayoutMode}
        diffComments={diffComments}
        onAddDiffComment={handleAddDiffComment}
        onRemoveDiffComment={handleRemoveDiffComment}
        onClearDiffComments={handleClearDiffComments}
        onSendDiffCommentsToChat={handleSendDiffCommentsToChat}
        onToggleDiffLayout={handleToggleDiffLayout}
        onRefreshActiveDiff={handleRefreshActiveDiff}
        onRevertDiffNav={handleRevertDiffNav}
        onQuoteDiffToChat={handleQuoteDiffToChat}
        onCloseDiffPane={handleCloseDiffPane}
        selectedCanvasWfId={selectedCanvasWfId}
        setSelectedCanvasWfId={setSelectedCanvasWfId}
        canvasLayoutMode={canvasLayoutMode}
        setCanvasLayoutMode={setCanvasLayoutMode}
        workflows={workflows}
        loadGraph={loadGraph}
        setActiveTab={setActiveTab}
        openLaunchModal={openLaunchModal}
        splitDocs={splitDocs}
        setSplitDocs={setSplitDocs}
        activeSplitDocId={activeSplitDocId}
        setActiveSplitDocId={setActiveSplitDocId}
        mdLayoutMode={mdLayoutMode}
        setMdLayoutMode={setMdLayoutMode}
        previewFileTarget={previewFileTarget}
        setPreviewFileTarget={setPreviewFileTarget}
        codePreviewLayoutMode={codePreviewLayoutMode}
        setCodePreviewLayoutMode={setCodePreviewLayoutMode}
        setComposerDraftChips={setComposerDraftChips}
        activeSplitPlugin={activeSplitPlugin}
        pluginSplitLayoutMode={pluginSplitLayoutMode}
        setPluginSplitLayoutMode={setPluginSplitLayoutMode}
        turning={turning}
        closePluginSplitPane={closePluginSplitPane}
        onRequestPluginSplitMinWidth={handleRequestPluginSplitMinWidth}
        bgTaskSplitOpen={bgTaskSplitOpen}
        setBgTaskSplitOpen={setBgTaskSplitOpen}
        commandBgTasks={commandBgTasks}
        selectedBgTaskId={selectedBgTaskId}
        setSelectedBgTaskId={setSelectedBgTaskId}
        bgTaskLayoutMode={bgTaskLayoutMode}
        setBgTaskLayoutMode={setBgTaskLayoutMode}
        bgSplitTab={bgSplitTab}
        setBgSplitTab={setBgSplitTab}
        hasSwarmBoardContext={hasSwarmBoardContext}
        isSwarmBoardProfile={isSwarmBoardProfile}
        replayHistoricalBoard={replayHistoricalBoard}
        setReplayHistoricalBoard={setReplayHistoricalBoard}
        activeSwarmScopeId={activeSwarmScopeId}
        setActiveSwarmScopeId={setActiveSwarmScopeId}
        swarmBoards={swarmBoards}
        activeThreadId={activeThreadId}
        orchProfileId={orchProfileId}
        activeOrchProfile={activeOrchProfile}
        activeThreadDelegations={activeThreadDelegations}
        activeProject={activeProject}
        effectiveWorktreePath={effectiveWorktreePath}
        refreshSwarmBoards={refreshSwarmBoards}
        openSubSession={openSubSession}
        onStopBgTask={handleStopBgTask}
        onRemoveBgTask={handleRemoveBgTask}
        onClearFinishedBgTasks={handleClearFinishedBgTasks}
        onBgTaskUpdate={handleBgTaskUpdate}
        sideQuestionOpen={sideQuestionOpen}
        sideQuestionLayoutMode={sideQuestionLayoutMode}
        setSideQuestionLayoutMode={setSideQuestionLayoutMode}
        sideQuestionPendingQuote={sideQuestionPendingQuote}
        onClearSideQuestionQuote={() => setSideQuestionPendingQuote(null)}
        onCloseSideQuestion={handleCloseSideQuestion}
        sideQuestionProviders={sideQuestionProviderOptions}
        sideQuestionDefaultProviderId={currentProviderId || defaultPid}
        parentThreadTitle={detail?.title}
        onQuoteSideQuestionToMain={(content, label) => handleQuoteTextToMainComposer(content, label)}
        showToast={showToast}
      />

      {drawerOpen && (
        <div
          className={`ade-resize-handle ${resizingTarget === "drawer" ? "active" : ""}`}
          title="左右拖动调整右侧面板宽度（双击恢复默认）"
          onPointerDown={(e) => startPaneResize("drawer", e)}
          onDoubleClick={() => {
            setDrawerWidth(null);
            try {
              window.localStorage.removeItem("wf_drawer_width");
            } catch {
              // ignore
            }
          }}
        />
      )}

      {drawerOpen && (
        <div
          className="ade-drawer-scrim"
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <GitContextDrawer
        drawerRef={drawerRef}
        drawerOpen={drawerOpen}
        resizing={resizingTarget === "drawer"}
        drawerStyle={drawerStyle}
        drawerTab={drawerTab}
        setDrawerTab={setDrawerTab}
        setDrawerOpen={setDrawerOpen}
        activeProject={activeProject}
        effectiveWorktreePath={effectiveWorktreePath}
        diffFiles={diffFiles}
        diffCurrentBranch={diffCurrentBranch}
        stagedFilesCount={stagedFilesCount}
        stagingBusy={stagingBusy}
        loadingDiff={loadingDiff}
        selectedDiffPath={selectedDiffPath}
        diffComments={diffComments}
        diffCommentCountsByPath={diffCommentCountsByPath}
        commitMsg={commitMsg}
        setCommitMsg={setCommitMsg}
        committing={committing}
        suggestingCommit={suggestingCommit}
        commitFlashSeq={commitFlashSeq}
        worktrees={worktrees}
        newWtTask={newWtTask}
        setNewWtTask={setNewWtTask}
        creatingWt={creatingWt}
        runningQa={runningQa}
        qaOutput={qaOutput}
        setQaOutput={setQaOutput}
        onRefreshProjectContext={() => void refreshProjectContext()}
        onRefreshAll={() => void refreshAll()}
        onToggleStageAll={(next) => void handleToggleStageAll(next)}
        onToggleStageFile={(relPath, next) => void handleToggleStageFile(relPath, next)}
        onSelectDiffFile={handleSelectDiffNav}
        onRevertDiffFile={handleRevertDiffNav}
        onSendDiffCommentsToChat={handleSendDiffCommentsToChat}
        onClearDiffComments={handleClearDiffComments}
        onSuggestCommitMsg={() => void handleSuggestCommitMsg()}
        onGitCommit={() => void handleGitCommit()}
        onOpenMergeWorktree={(wtPath) => setMergeTargetWtPath(wtPath)}
        onCreateWorktree={() => void handleCreateWorktree()}
        onRunQuickAction={(id, label) => void handleRunQuickAction(id, label)}
      />

      {activeProject?.id && mergeTargetWtPath && (
        <WorktreeMergeModal
          open={Boolean(mergeTargetWtPath)}
          projectId={activeProject.id}
          worktreePath={mergeTargetWtPath}
          defaultTargetBranch={activeProject.default_branch || "main"}
          onClose={() => setMergeTargetWtPath(null)}
          onMerged={(res) => {
            showToast(
              `已将 ${res.source_branch} 合入 ${res.target_branch}${res.commit_hash ? ` (${res.commit_hash})` : ""}${
                res.removed_worktree ? " · 已清理 Worktree" : ""
              }`,
              "ok"
            );
            if (res.cleanup_warning) {
              showToast(res.cleanup_warning, "info");
            }
            setSelectedDiffPath(null);
            setActiveDiffDetail(null);
            void refreshProjectContext();
          }}
        />
      )}
    </div>
  );
};
