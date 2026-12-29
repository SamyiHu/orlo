import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api/client";
import type { SplitConsoleTab } from "../../components/BackgroundTaskSplitPane";
import type {
  BackgroundTaskItem,
  DelegationItem,
  OrchestratorProfile,
  SupervisorSessionSummary,
  SwarmBoardSummary,
} from "../../types";

export interface UseBackgroundTasksAndSwarmParams {
  activeThreadId: string | null;
  turning: boolean;
  detailTitle?: string;
  threads: SupervisorSessionSummary[];
  delegations: DelegationItem[];
  activeSubSessionId: string | null;
  refreshDelegations: () => Promise<unknown>;
  openSubSession: (parentId: string | null, subId: string) => void;
  closeSubSession: () => void;
  orchProfiles: OrchestratorProfile[];
  orchProfileId: string;
  onCloseOtherSplitPanes: () => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export function useBackgroundTasksAndSwarm({
  activeThreadId,
  turning,
  detailTitle,
  threads,
  delegations,
  activeSubSessionId,
  refreshDelegations,
  openSubSession,
  closeSubSession,
  orchProfiles,
  orchProfileId,
  onCloseOtherSplitPanes,
  showToast,
}: UseBackgroundTasksAndSwarmParams) {
  const [bgTasks, setBgTasks] = useState<BackgroundTaskItem[]>([]);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [selectedBgTaskId, setSelectedBgTaskId] = useState<string | null>(null);
  const [bgTaskSplitOpen, setBgTaskSplitOpen] = useState(false);
  const [bgSplitTab, setBgSplitTab] = useState<SplitConsoleTab>("tasks");
  const [bgTaskLayoutMode, setBgTaskLayoutMode] = useState<"split" | "full">("split");
  const [swarmBoards, setSwarmBoards] = useState<SwarmBoardSummary[]>([]);
  const [activeSwarmScopeId, setActiveSwarmScopeId] = useState<string | null>(null);
  const [replayHistoricalBoard, setReplayHistoricalBoard] = useState(false);

  const selectedBgTaskIdRef = useRef<string | null>(selectedBgTaskId);
  selectedBgTaskIdRef.current = selectedBgTaskId;

  const refreshBgTasks = useCallback(async () => {
    try {
      const res = await api.listBackgroundTasks();
      const incoming = Array.isArray(res?.tasks) ? res.tasks : [];
      const incomingIds = new Set(incoming.map((t) => t.task_id));
      setBgTasks((prev) => {
        const keepHistorical = prev.filter(
          (t) =>
            t.source === "delegation" &&
            t.task_id === selectedBgTaskIdRef.current &&
            !incomingIds.has(t.task_id)
        );
        return [...keepHistorical, ...incoming];
      });
    } catch {
      // keep existing state when offline
    }
  }, []);

  const handleBgTaskUpdate = useCallback((task: BackgroundTaskItem) => {
    setBgTasks((prev) => {
      const idx = prev.findIndex((t) => t.task_id === task.task_id);
      const next =
        idx >= 0
          ? prev.map((t, i) =>
              i === idx
                ? {
                    ...t,
                    ...task,
                    title: task.title || t.title,
                    command: task.command || t.command,
                    sub_session_id: task.sub_session_id ?? t.sub_session_id,
                    provider_id: task.provider_id ?? t.provider_id,
                    model: task.model ?? t.model,
                    role: task.role ?? t.role,
                  }
                : t
            )
          : [task, ...prev];
      return [...next].sort((a, b) => {
        const ra = a.status === "running" ? 0 : 1;
        const rb = b.status === "running" ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return (b.started_at_ms || 0) - (a.started_at_ms || 0);
      });
    });
  }, []);

  const handleStopBgTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await api.stopBackgroundTask(taskId);
        if (res?.task) handleBgTaskUpdate(res.task);
        showToast("已停止后台任务", "info");
      } catch (err: any) {
        showToast(err?.message || "停止后台任务失败", "error");
      }
    },
    [handleBgTaskUpdate, showToast]
  );

  const handleRemoveBgTask = useCallback(
    async (taskId: string) => {
      try {
        await api.deleteBackgroundTask(taskId);
        setBgTasks((prev) => prev.filter((t) => t.task_id !== taskId));
      } catch (err: any) {
        showToast(err?.message || "移除任务失败", "error");
      }
    },
    [showToast]
  );

  const handleClearFinishedBgTasks = useCallback(
    async (sessionId?: string) => {
      try {
        await api.clearFinishedBackgroundTasks(sessionId);
        await refreshBgTasks();
      } catch (err: any) {
        showToast(err?.message || "清理已结束任务失败", "error");
      }
    },
    [refreshBgTasks, showToast]
  );

  const commandBgTasks = useMemo(
    () => bgTasks.filter((t) => t.kind !== "delegation" && t.source !== "delegation"),
    [bgTasks]
  );

  const handleOpenBgTasks = useCallback(
    (taskId?: string) => {
      if (taskId) {
        setSelectedBgTaskId(taskId);
      } else if (commandBgTasks.length > 0 && !selectedBgTaskId) {
        setSelectedBgTaskId(commandBgTasks[0].task_id);
      }
      onCloseOtherSplitPanes();
      setOverviewOpen(false);
      setBgSplitTab("tasks");
      setBgTaskSplitOpen(true);
      void refreshBgTasks();
    },
    [commandBgTasks, selectedBgTaskId, onCloseOtherSplitPanes, refreshBgTasks]
  );

  const refreshSwarmBoards = useCallback(async () => {
    try {
      const res = await api.listSwarmBoards();
      const all = Array.isArray(res.boards) ? res.boards : [];
      const matching = all.filter((b) => {
        if (b.scope_id.startsWith("prog:") || b.scope_id.startsWith("prog_board:")) return false;
        if (activeThreadId && b.parent_session_id === activeThreadId) return true;
        if (!b.parent_session_id) return true;
        return false;
      });
      matching.sort((a, b) => {
        const aExact = activeThreadId && a.parent_session_id === activeThreadId ? 1 : 0;
        const bExact = activeThreadId && b.parent_session_id === activeThreadId ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
        return (b.board_started_ms || 0) - (a.board_started_ms || 0);
      });
      setSwarmBoards(matching);
      setActiveSwarmScopeId((prev) => {
        if (prev && matching.some((b) => b.scope_id === prev)) return prev;
        return matching[0]?.scope_id || null;
      });
    } catch {
      // ignore if backend does not support swarm boards yet
    }
  }, [activeThreadId]);

  useEffect(() => {
    void refreshSwarmBoards();
  }, [refreshSwarmBoards]);

  useEffect(() => {
    let debounceId: number | null = null;
    const onSwarmEvent = (ev: Event) => {
      const detail = (ev as CustomEvent).detail || {};
      const evScope = detail?.payload?.scope_id;
      const evParent = detail?.parent_session_id;
      if (
        typeof evScope === "string" &&
        (evScope.startsWith("prog:") || evScope.startsWith("prog_board:"))
      ) {
        return;
      }
      if (activeThreadId && evParent && evParent !== activeThreadId) return;
      if (debounceId !== null) window.clearTimeout(debounceId);
      debounceId = window.setTimeout(() => {
        debounceId = null;
        void refreshSwarmBoards();
        if (typeof evScope === "string" && evScope) {
          setActiveSwarmScopeId((prev) => prev || evScope);
        }
      }, 150);
    };
    window.addEventListener("wf:swarm_board_event", onSwarmEvent);
    return () => {
      window.removeEventListener("wf:swarm_board_event", onSwarmEvent);
      if (debounceId !== null) window.clearTimeout(debounceId);
    };
  }, [activeThreadId, refreshSwarmBoards]);

  const activeOrchProfile = useMemo(
    () => orchProfiles.find((p) => p.id === orchProfileId) || null,
    [orchProfiles, orchProfileId]
  );
  const isSwarmBoardProfile = activeOrchProfile?.mode === "swarm_board";

  // Switching thread or orchestration profile always exits historical board replay cleanly
  useEffect(() => {
    setReplayHistoricalBoard(false);
  }, [activeThreadId, orchProfileId]);

  // Invariant: non-swarm modes never show stale swarm-only tabs unless explicitly in historical replay
  useEffect(() => {
    if (
      !isSwarmBoardProfile &&
      !replayHistoricalBoard &&
      (bgSplitTab === "graph" || bgSplitTab === "board" || bgSplitTab === "roster")
    ) {
      setBgSplitTab("overview");
    }
  }, [isSwarmBoardProfile, replayHistoricalBoard, bgSplitTab]);

  const hasSwarmBoardContext =
    swarmBoards.length > 0 || orchProfileId !== "single" || bgSplitTab !== "tasks";

  const handleOpenSwarmBoard = useCallback(
    (tab?: "overview" | "graph" | "board" | "roster", scopeId?: string) => {
      if (scopeId) setActiveSwarmScopeId(scopeId);
      const requestedTab =
        tab || (isSwarmBoardProfile && swarmBoards.length > 0 ? "graph" : "overview");
      const safeTab =
        !isSwarmBoardProfile &&
        !replayHistoricalBoard &&
        (requestedTab === "graph" || requestedTab === "board" || requestedTab === "roster")
          ? "overview"
          : requestedTab;
      onCloseOtherSplitPanes();
      setOverviewOpen(false);
      setBgSplitTab(safeTab);
      setBgTaskSplitOpen(true);
      void refreshSwarmBoards();
    },
    [
      isSwarmBoardProfile,
      replayHistoricalBoard,
      swarmBoards.length,
      onCloseOtherSplitPanes,
      refreshSwarmBoards,
    ]
  );

  const handleOpenSubSession = useCallback(
    (dlg: DelegationItem) => {
      if (!dlg.sub_session_id) return;
      setOverviewOpen(false);
      setBgTaskSplitOpen(false);
      openSubSession(dlg.parent_session_id || activeThreadId, dlg.sub_session_id);
    },
    [activeThreadId, openSubSession]
  );

  const handleStopDelegation = useCallback(
    async (dlg: DelegationItem) => {
      try {
        await api.stopDelegation(dlg.delegation_id, dlg.sub_session_id || undefined);
        await refreshDelegations();
        showToast("已停止委派子会话", "info");
      } catch (err: any) {
        showToast(err?.message || "停止委派子会话失败", "error");
      }
    },
    [refreshDelegations, showToast]
  );

  const sessionBgTasks = useMemo(
    () =>
      activeThreadId
        ? commandBgTasks.filter((t) => !t.session_id || t.session_id === activeThreadId)
        : commandBgTasks,
    [commandBgTasks, activeThreadId]
  );

  const activeDelegation = useMemo(
    () =>
      activeSubSessionId
        ? delegations.find((d) => d.sub_session_id === activeSubSessionId) || null
        : null,
    [delegations, activeSubSessionId]
  );

  const activeSubParentId = activeDelegation?.parent_session_id || activeThreadId;
  const activeSubParentTitle = useMemo(() => {
    const t = activeSubParentId
      ? threads.find((item) => item.session_id === activeSubParentId)
      : null;
    return t?.title || detailTitle || "主会话";
  }, [activeSubParentId, threads, detailTitle]);

  const activeSubSiblings = useMemo(
    () =>
      activeSubParentId
        ? delegations.filter(
            (d) => d.parent_session_id === activeSubParentId && Boolean(d.sub_session_id)
          )
        : activeDelegation
          ? [activeDelegation]
          : [],
    [delegations, activeSubParentId, activeDelegation]
  );

  useEffect(() => {
    void refreshBgTasks();
    void refreshDelegations();
  }, [activeThreadId, turning, refreshBgTasks, refreshDelegations]);

  // Poll gently only while at least one background task is actively running (zero polling when idle)
  const hasRunningBgTask = useMemo(
    () => commandBgTasks.some((t) => t.status === "running"),
    [commandBgTasks]
  );
  useEffect(() => {
    if (!hasRunningBgTask) return;
    const timer = window.setInterval(() => {
      void refreshBgTasks();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasRunningBgTask, refreshBgTasks]);

  const hasRunningDelegation = useMemo(
    () => delegations.some((d) => d.status === "running"),
    [delegations]
  );
  const activeRunningSubagents = useMemo(
    () =>
      activeThreadId
        ? delegations.filter(
            (d) => d.parent_session_id === activeThreadId && d.status === "running"
          ).length
        : 0,
    [delegations, activeThreadId]
  );
  const activeThreadDelegations = useMemo(
    () =>
      activeThreadId
        ? delegations.filter((d) => d.parent_session_id === activeThreadId)
        : [],
    [delegations, activeThreadId]
  );

  useEffect(() => {
    if (!hasRunningDelegation) return;
    const timer = window.setInterval(() => {
      void refreshDelegations();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasRunningDelegation, refreshDelegations]);

  // Guarded Escape: return from child sub-session or exit maximized split pane
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        document.querySelector("dialog[open]") ||
        document.querySelector(".sp-popover") ||
        document.querySelector("[popover]:popover-open") ||
        document.querySelector(".composer-plus-menu.is-open") ||
        document.querySelector(".composer-popover") ||
        document.querySelector(".composer-ac-menu") ||
        document.querySelector(".model-picker-popover")
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (activeSubSessionId) {
        e.preventDefault();
        closeSubSession();
        return;
      }
      if (bgTaskSplitOpen && bgTaskLayoutMode === "full") {
        e.preventDefault();
        setBgTaskLayoutMode("split");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeSubSessionId, closeSubSession, bgTaskSplitOpen, bgTaskLayoutMode]);

  return {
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
  };
}
