import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  CheckSquare,
  ChevronsUpDown,
  Copy,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  PanelRight,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
  Unlock,
  X,
  XCircle,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import type {
  BackgroundTaskItem,
  DelegationItem,
  OrchestratorProfile,
  SupervisorSessionDetail,
  SwarmBoardSnapshot,
  SwarmBoardSummary,
} from "../types";
import { eventsToMessages } from "../utils/supervisorEvents";
import { groupMessagesForRender } from "../utils/messageGrouping";
import { AgentMarkdown } from "./AgentMarkdown";
import { SwarmBoardPane, formatDurationMMSS } from "./SwarmBoardPane";
import { TurnTraceGroup } from "./TurnTraceGroup";
import { useI18n } from "../i18n";

export type SplitConsoleTab = "overview" | "graph" | "board" | "roster" | "tasks";

export interface BackgroundTaskSplitPaneProps {
  tasks: BackgroundTaskItem[];
  activeTaskId: string | null;
  layoutMode: "split" | "full";
  style?: React.CSSProperties;
  onSelectTask: (taskId: string) => void;
  onStopTask: (taskId: string) => Promise<void>;
  onRemoveTask: (taskId: string) => Promise<void>;
  onClearFinished: () => Promise<void>;
  onTaskSnapshot?: (task: BackgroundTaskItem) => void;
  onToggleLayout: () => void;
  onClose: () => void;
  /** Optional SwarmBoard & Mode Overview integration inside the unified split console */
  activeConsoleTab?: SplitConsoleTab;
  onChangeConsoleTab?: (tab: SplitConsoleTab) => void;
  showSwarmTabs?: boolean;
  /** True only when the active orchestration profile is `swarm_board` */
  isSwarmMode?: boolean;
  /** True when user explicitly opted into viewing a historical SwarmBoard while in another mode */
  replayHistoricalBoard?: boolean;
  onOpenHistoricalReplay?: () => void;
  onExitHistoricalReplay?: () => void;
  swarmScopeId?: string | null;
  swarmBoards?: SwarmBoardSummary[];
  swarmParentSessionId?: string | null;
  swarmProfileId?: string | null;
  activeOrchProfile?: OrchestratorProfile | null;
  delegations?: DelegationItem[];
  swarmProjectId?: string | null;
  swarmCwd?: string | null;
  onSelectSwarmScope?: (scopeId: string) => void;
  onOpenSwarmSubSession?: (subSessionId: string) => void;
}

function formatElapsed(startedAtMs: number, finishedAt?: string | null, nowMs = Date.now()): string {
  if (!startedAtMs || !Number.isFinite(startedAtMs)) return "";
  const endMs = finishedAt ? Date.parse(finishedAt) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startedAtMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function kindLabel(task: BackgroundTaskItem, pick: (zh: string, en: string) => string): string {
  if (task.is_daemon || task.kind === "daemon") return pick("常驻", "Daemon");
  if (task.kind === "build") return pick("编译", "Build");
  if (task.kind === "delegation") return pick("子任务", "Subtask");
  return pick("后台", "Bg");
}

function statusLabel(status: string, pick: (zh: string, en: string) => string): string {
  const s = String(status || "").toLowerCase();
  if (s === "running") return pick("运行中", "Running");
  if (
    s === "completed" ||
    s === "ready" ||
    s === "closed" ||
    s === "succeeded" ||
    s === "done" ||
    s === "not_found"
  ) {
    return pick("已完成", "Done");
  }
  if (s === "failed" || s === "error") return pick("已失败", "Failed");
  if (s === "stopped" || s === "cancelled" || s === "canceled") return pick("已停止", "Stopped");
  return status;
}

function TaskStatusIcon({ status, size = 13 }: { status: string; size?: number }) {
  if (status === "running") {
    return <Terminal size={size} className="ade-bg-rail-ico is-running" aria-hidden="true" />;
  }
  if (status === "completed") {
    return <CheckSquare size={size} className="ade-bg-rail-ico" aria-hidden="true" />;
  }
  return <XCircle size={size} className="ade-bg-rail-ico" aria-hidden="true" />;
}

export const BackgroundTaskSplitPane: React.FC<BackgroundTaskSplitPaneProps> = React.memo(({
  tasks,
  activeTaskId,
  layoutMode,
  style,
  onSelectTask,
  onStopTask,
  onRemoveTask,
  onClearFinished,
  onTaskSnapshot,
  onToggleLayout,
  onClose,
  activeConsoleTab,
  onChangeConsoleTab,
  showSwarmTabs = false,
  isSwarmMode = false,
  replayHistoricalBoard = false,
  onOpenHistoricalReplay,
  onExitHistoricalReplay,
  swarmScopeId,
  swarmBoards = [],
  swarmParentSessionId,
  swarmProfileId,
  activeOrchProfile,
  delegations = [],
  swarmProjectId,
  swarmCwd,
  onSelectSwarmScope,
  onOpenSwarmSubSession,
}) => {
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const [internalConsoleTab, setInternalConsoleTab] = useState<SplitConsoleTab>("tasks");
  const consoleTab: SplitConsoleTab = activeConsoleTab ?? internalConsoleTab;
  const setConsoleTab = (next: SplitConsoleTab) => {
    setInternalConsoleTab(next);
    onChangeConsoleTab?.(next);
  };
  const [boardSnapshot, setBoardSnapshot] = useState<SwarmBoardSnapshot | null>(null);
  const [swarmRefreshNonce, setSwarmRefreshNonce] = useState(0);
  const [swarmToggleBusy, setSwarmToggleBusy] = useState(false);
  const [swarmElapsedTick, setSwarmElapsedTick] = useState(0);
  const [railOpen, setRailOpen] = useState(true);
  const [cmdExpanded, setCmdExpanded] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [rawText, setRawText] = useState("");
  const [logLoading, setLogLoading] = useState(false);
  const [logErr, setLogErr] = useState("");
  const [autoFollow, setAutoFollow] = useState(true);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedLog, setCopiedLog] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [viewMode, setViewMode] = useState<"chat" | "raw">("chat");
  const [subDetail, setSubDetail] = useState<SupervisorSessionDetail | null>(null);
  const [subLoading, setSubLoading] = useState(false);
  const [subErr, setSubErr] = useState("");

  const consoleRef = useRef<HTMLDivElement | null>(null);
  const onTaskSnapshotRef = useRef(onTaskSnapshot);
  onTaskSnapshotRef.current = onTaskSnapshot;

  const activeTask = useMemo(() => {
    if (tasks.length === 0) return null;
    return tasks.find((t) => t.task_id === activeTaskId) || tasks[0];
  }, [tasks, activeTaskId]);

  const activeSubSessionId = activeTask?.sub_session_id || null;
  const subSession = ((subDetail as any)?.session || subDetail) as
    | Partial<SupervisorSessionDetail>
    | null;
  const subLiveThought = String((subDetail as any)?.live_thought || "");
  const subLiveMessage = String((subDetail as any)?.live_message || "");
  const subMessages = useMemo(
    () =>
      subDetail?.events
        ? eventsToMessages(subDetail.events)
        : Array.isArray(subDetail?.messages)
          ? subDetail.messages
          : [],
    [subDetail?.events, subDetail?.messages]
  );
  const subBlocks = useMemo(
    () =>
      groupMessagesForRender(
        subMessages,
        activeTask?.provider_id || subSession?.provider_id || "subagent",
        "unified"
      ),
    [subMessages, activeTask?.provider_id, subSession?.provider_id]
  );

  const derivedSubRawLines = useMemo(() => {
    if (!activeSubSessionId || subMessages.length === 0) return [] as string[];
    const out: string[] = [];
    for (const m of subMessages) {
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
  }, [activeSubSessionId, subMessages]);

  const displayLines =
    activeSubSessionId && derivedSubRawLines.length > 0 ? derivedSubRawLines : lines;
  const displayRawText =
    activeSubSessionId && derivedSubRawLines.length > 0
      ? derivedSubRawLines.join("\n")
      : rawText;

  const hasFinishedTasks = useMemo(
    () => tasks.some((t) => t.status !== "running"),
    [tasks]
  );

  const runningCount = useMemo(
    () => tasks.filter((t) => t.status === "running").length,
    [tasks]
  );

  const cmdText = activeTask ? String(activeTask.command || activeTask.title || "") : "";
  const isLongCmd = cmdText.length > 140 || cmdText.includes("\n");

  const fetchLogs = useCallback(async (taskId: string, silent = false) => {
    if (!silent) {
      setLogLoading(true);
      setLogErr("");
    }
    try {
      const res = await api.getBackgroundTaskLogs(taskId, 500);
      const nextText = typeof res.text === "string" ? res.text : "";
      const nextLines = Array.isArray(res.lines)
        ? res.lines
        : nextText
          ? nextText.replace(/\r?\n$/, "").split(/\r?\n/)
          : [];
      setRawText(nextText || nextLines.join("\n"));
      setLines(nextLines);
      setLogErr("");
      if (res.task && res.task.task_id && (res.task.title || res.task.command) && onTaskSnapshotRef.current) {
        onTaskSnapshotRef.current(res.task);
      }
    } catch (err: any) {
      if (!silent) {
        setLogErr(err?.message || "读取日志失败");
      }
    } finally {
      if (!silent) {
        setLogLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!activeTask) {
      setLines([]);
      setRawText("");
      setLogErr("");
      setSubDetail(null);
      setSubErr("");
      return;
    }
    setCmdExpanded(false);
    setAutoFollow(true);
    setLines([]);
    setRawText("");
    if (activeTask.sub_session_id) {
      setViewMode("chat");
      const subSid = activeTask.sub_session_id;
      const loadSub = async (silent = false) => {
        if (!silent) {
          setSubLoading(true);
          setSubErr("");
        }
        try {
          const detail = await api.getSession(subSid);
          setSubDetail(detail);
          setSubErr("");
        } catch (err: any) {
          if (!silent) setSubErr(err?.message || "读取子 ACP 会话失败");
        } finally {
          if (!silent) setSubLoading(false);
        }
      };
      void loadSub(false);
      void fetchLogs(activeTask.task_id, true);
      if (activeTask.status !== "running") return;
      const pollId = window.setInterval(() => {
        void loadSub(true);
        void fetchLogs(activeTask.task_id, true);
      }, 1200);
      return () => window.clearInterval(pollId);
    }
    setViewMode("raw");
    setSubDetail(null);
    setSubErr("");
    void fetchLogs(activeTask.task_id, false);
    if (activeTask.status !== "running") return;
    const pollId = window.setInterval(() => {
      void fetchLogs(activeTask.task_id, true);
    }, 1200);
    return () => window.clearInterval(pollId);
  }, [activeTask?.task_id, activeTask?.sub_session_id, activeTask?.status, fetchLogs]);

  useEffect(() => {
    if (activeTask?.status !== "running") return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeTask?.status]);

  useEffect(() => {
    if (!autoFollow) return;
    const el = consoleRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines.length, rawText, subBlocks.length, viewMode, autoFollow, activeTask?.task_id]);

  const scrollToBottom = useCallback(() => {
    setAutoFollow(true);
    const el = consoleRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleCopyCmd = useCallback(() => {
    if (!cmdText) return;
    void navigator.clipboard?.writeText(cmdText).then(() => {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1200);
    });
  }, [cmdText]);

  const handleCopyLog = useCallback(() => {
    if (!displayRawText) return;
    void navigator.clipboard?.writeText(displayRawText).then(() => {
      setCopiedLog(true);
      window.setTimeout(() => setCopiedLog(false), 1200);
    });
  }, [displayRawText]);

  const handleStop = useCallback(
    (taskId: string) => {
      setBusyTaskId(taskId);
      void onStopTask(taskId).finally(() => setBusyTaskId(null));
    },
    [onStopTask]
  );

  const handleRemove = useCallback(
    (taskId: string) => {
      setBusyTaskId(taskId);
      void onRemoveTask(taskId).finally(() => setBusyTaskId(null));
    },
    [onRemoveTask]
  );

  useEffect(() => {
    setSwarmElapsedTick(0);
    if (!boardSnapshot || boardSnapshot.closed || boardSnapshot.exists === false) return;
    const id = window.setInterval(() => setSwarmElapsedTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [boardSnapshot?.scope_id, boardSnapshot?.elapsed_sec, boardSnapshot?.closed, boardSnapshot?.exists]);

  const handleToggleBoardClosed = useCallback(async () => {
    const sid = boardSnapshot?.scope_id || swarmScopeId;
    if (!sid || swarmToggleBusy) return;
    const nextAction = boardSnapshot?.closed ? "reopen_board" : "close_board";
    setSwarmToggleBusy(true);
    try {
      const res = await api.controlSwarmBoard(sid, { action: nextAction });
      if (res.board) setBoardSnapshot({ ...res.board, exists: true });
      setSwarmRefreshNonce((n) => n + 1);
      showToast(
        nextAction === "close_board"
          ? pick("已关闭蜂群留言板并收官", "Closed Swarm Board")
          : pick("已重开蜂群留言板", "Reopened Swarm Board"),
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || pick("切换留言板状态失败", "Failed to toggle board state"), "error");
    } finally {
      setSwarmToggleBusy(false);
    }
  }, [boardSnapshot?.scope_id, boardSnapshot?.closed, pick, swarmScopeId, swarmToggleBusy, showToast]);

  const activeElapsed = activeTask
    ? formatElapsed(activeTask.started_at_ms, activeTask.finished_at, nowMs)
    : "";

  const displayTabs = showSwarmTabs || consoleTab !== "tasks";
  const showSwarmDetailTabs = Boolean(isSwarmMode || replayHistoricalBoard);
  const activeBoardSummary = useMemo(
    () => swarmBoards.find((b) => b.scope_id === swarmScopeId) || swarmBoards[0] || null,
    [swarmBoards, swarmScopeId]
  );
  const boardMsgCount =
    boardSnapshot?.total_messages ??
    boardSnapshot?.messages?.length ??
    activeBoardSummary?.message_count ??
    0;
  const boardMemberCount =
    boardSnapshot?.members?.length ?? activeBoardSummary?.member_count ?? 0;
  const boardWakeupsUsed = boardSnapshot?.wakeups_used ?? activeBoardSummary?.wakeups_used ?? 0;
  const boardWakeupsMax =
    boardSnapshot?.policy?.max_wakeups_total ?? activeBoardSummary?.max_wakeups_total ?? 24;
  const boardClosed = Boolean(boardSnapshot?.closed ?? activeBoardSummary?.closed);
  const boardHasWorking = Boolean(
    boardSnapshot?.members?.some((m) => m.state === "working" || m.state === "spawning")
  );
  const boardElapsedStr = boardSnapshot
    ? formatDurationMMSS((boardSnapshot.elapsed_sec || 0) + (boardClosed ? 0 : swarmElapsedTick))
    : "";
  const hasActiveBoard = Boolean(
    (boardSnapshot && boardSnapshot.exists !== false) || activeBoardSummary
  );

  return (
    <section
      className={`ade-canvas-split ade-bg-split ${layoutMode}`}
      style={layoutMode === "split" ? style : undefined}
      data-testid="bg-task-split-pane"
      aria-label={displayTabs ? pick("分栏控制台", "Split Console") : pick("后台任务输出", "Background Task Output")}
    >
      <div className="ade-bg-split-bar">
        <div className="ade-bg-split-bar-left">
          {displayTabs ? (
            <div
              className="ade-split-console-tabs"
              role="tablist"
              aria-label={pick("分栏控制台视图", "Split console views")}
              data-testid="split-console-tablist"
            >
              <button
                type="button"
                role="tab"
                aria-selected={consoleTab === "overview"}
                data-testid="split-tab-overview"
                className={`ade-split-console-tab ${consoleTab === "overview" ? "active" : ""}`}
                onClick={() => setConsoleTab("overview")}
              >
                <span>{pick("总视图", "Overview")}</span>
              </button>
              {showSwarmDetailTabs && (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={consoleTab === "graph"}
                    data-testid="split-tab-graph"
                    className={`ade-split-console-tab ${consoleTab === "graph" ? "active" : ""}`}
                    onClick={() => setConsoleTab("graph")}
                  >
                    <span>{pick("蜂巢图谱", "Graph")}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={consoleTab === "board"}
                    data-testid="split-tab-board"
                    className={`ade-split-console-tab ${consoleTab === "board" ? "active" : ""}`}
                    onClick={() => setConsoleTab("board")}
                  >
                    <span>{pick("留言板", "Board")}</span>
                    {boardMsgCount > 0 && (
                      <span className="ade-split-console-count mono">{boardMsgCount}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={consoleTab === "roster"}
                    data-testid="split-tab-roster"
                    className={`ade-split-console-tab ${consoleTab === "roster" ? "active" : ""}`}
                    onClick={() => setConsoleTab("roster")}
                  >
                    <span>{pick("成员", "Roster")}</span>
                    {boardMemberCount > 0 && (
                      <span className="ade-split-console-count mono">{boardMemberCount}</span>
                    )}
                  </button>
                </>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={consoleTab === "tasks"}
                data-testid="split-tab-tasks"
                className={`ade-split-console-tab ${consoleTab === "tasks" ? "active" : ""}`}
                onClick={() => setConsoleTab("tasks")}
              >
                <span>{pick("后台任务", "Tasks")}</span>
                {tasks.length > 0 && (
                  <span className="ade-split-console-count mono">{tasks.length}</span>
                )}
              </button>
            </div>
          ) : (
            <>
              <span className="ade-bg-split-heading">{pick("后台任务输出", "Background Task Output")}</span>
              {activeTask && (
                <span className="ade-bg-split-sub mono">
                  {kindLabel(activeTask, pick)} · {statusLabel(activeTask.status, pick)}
                  {activeElapsed ? ` · ${activeElapsed}` : ""}
                </span>
              )}
            </>
          )}
        </div>
        <div className="ade-bg-split-actions">
          {replayHistoricalBoard && !isSwarmMode && onExitHistoricalReplay && (
            <button
              type="button"
              className="ade-split-exit-replay-btn"
              data-testid="swarm-exit-replay-btn"
              title={pick("退出历史蜂群复盘，返回当前编排模式总视图", "Exit historical swarm replay")}
              onClick={onExitHistoricalReplay}
            >
              {pick("退出复盘", "Exit Replay")}
            </button>
          )}
          {consoleTab !== "tasks" && hasActiveBoard && showSwarmDetailTabs && (
            <div className="ade-split-swarm-meta" data-testid="swarm-board-telemetry">
              <span
                className="ade-split-swarm-live"
                title={`${boardClosed ? pick("已关闭", "Closed") : pick("实时", "Live")} · ${pick("唤醒", "Wakeups")} ${boardWakeupsUsed}/${boardWakeupsMax}${
                  boardElapsedStr ? ` · ${boardElapsedStr}` : ""
                }${boardSnapshot?.title ? ` · ${boardSnapshot.title}` : ""}`}
              >
                <span
                  className={`ade-sb-dot ${
                    boardClosed ? "is-muted" : boardHasWorking ? "is-working" : "is-ok"
                  }`}
                  aria-hidden="true"
                />
                <span className="ade-split-swarm-live-txt">{boardClosed ? pick("已关闭", "Closed") : pick("实时", "Live")}</span>
              </span>
              <span className="ade-split-swarm-nums mono">
                {boardWakeupsUsed}/{boardWakeupsMax}
                {boardElapsedStr ? ` · ${boardElapsedStr}` : ""}
              </span>
              <button
                type="button"
                className="ade-icon-btn"
                data-testid="swarm-board-refresh-btn"
                title={pick("刷新蜂群留言板", "Refresh Swarm Board")}
                aria-label={pick("刷新蜂群留言板", "Refresh Swarm Board")}
                onClick={() => setSwarmRefreshNonce((n) => n + 1)}
              >
                <RefreshCw size={12.5} />
              </button>
              <button
                type="button"
                className="ade-icon-btn"
                data-testid="swarm-board-toggle-close-btn"
                disabled={swarmToggleBusy}
                title={boardClosed ? pick("重开蜂群留言板", "Reopen Swarm Board") : pick("关闭蜂群留言板并收官", "Close Swarm Board")}
                aria-label={boardClosed ? pick("重开蜂群留言板", "Reopen Swarm Board") : pick("关闭蜂群留言板", "Close Swarm Board")}
                onClick={() => void handleToggleBoardClosed()}
              >
                {swarmToggleBusy ? (
                  <Loader2 size={12.5} className="spin" />
                ) : boardClosed ? (
                  <Unlock size={12.5} />
                ) : (
                  <Lock size={12.5} />
                )}
              </button>
            </div>
          )}
          {consoleTab === "tasks" && (
            <button
              type="button"
              className={`ade-icon-btn ${railOpen ? "active" : ""}`}
              data-testid="bg-split-rail-toggle"
              aria-pressed={railOpen}
              title={railOpen ? pick("收起任务列表", "Hide task list") : pick("展开任务列表", "Show task list")}
              onClick={() => setRailOpen((v) => !v)}
            >
              <PanelRight size={13.5} />
            </button>
          )}
          <button
            type="button"
            className="ade-icon-btn"
            data-testid="bg-split-layout-btn"
            title={layoutMode === "split" ? pick("全屏查看输出", "Expand full width") : pick("恢复分屏", "Restore split view")}
            onClick={onToggleLayout}
          >
            {layoutMode === "split" ? <Maximize2 size={13} /> : <Minimize2 size={13} />}
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            data-testid="bg-split-close-btn"
            title={pick("关闭控制台面板", "Close console pane")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {consoleTab !== "tasks" ? (
        <SwarmBoardPane
          scopeId={swarmScopeId}
          activeView={consoleTab}
          onChangeView={(next) => setConsoleTab(next)}
          refreshNonce={swarmRefreshNonce}
          parentSessionId={swarmParentSessionId}
          profileId={swarmProfileId}
          activeProfile={activeOrchProfile}
          isSwarmMode={isSwarmMode}
          replayHistoricalBoard={replayHistoricalBoard}
          onOpenHistoricalReplay={onOpenHistoricalReplay}
          onExitHistoricalReplay={onExitHistoricalReplay}
          delegations={delegations}
          bgTasks={tasks}
          projectId={swarmProjectId}
          cwd={swarmCwd}
          boards={swarmBoards}
          onScopeChange={onSelectSwarmScope}
          onSnapshotChange={setBoardSnapshot}
          onOpenSubSession={onOpenSwarmSubSession}
        />
      ) : (
      <div className="ade-bg-split-body" role="tabpanel" aria-label={pick("后台任务列表与输出", "Background task list and output")}>
        <div className="ade-bg-split-main">
          {!activeTask ? (
            <div className="ade-bg-split-empty">{pick("暂无后台任务记录", "No background tasks")}</div>
          ) : (
            <>
              <div className="ade-bg-split-cmd-card">
                <div className="ade-bg-split-cmd-row">
                  <pre
                    className={`ade-bg-split-cmd-code mono ${
                      !cmdExpanded && isLongCmd ? "is-collapsed" : ""
                    }`}
                    title={cmdText}
                  >
                    {cmdText}
                  </pre>
                  <div className="ade-bg-split-cmd-actions">
                    <button
                      type="button"
                      className="ade-bg-cmd-ico-btn"
                      title={pick("复制命令", "Copy command")}
                      aria-label={pick("复制命令", "Copy command")}
                      onClick={handleCopyCmd}
                    >
                      {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    {isLongCmd && (
                      <button
                        type="button"
                        className="ade-bg-cmd-ico-btn"
                        aria-expanded={cmdExpanded}
                        title={cmdExpanded ? pick("折叠命令", "Collapse command") : pick("展开完整命令", "Expand command")}
                        aria-label={cmdExpanded ? pick("折叠命令", "Collapse command") : pick("展开完整命令", "Expand command")}
                        onClick={() => setCmdExpanded((v) => !v)}
                      >
                        <ChevronsUpDown size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="ade-bg-split-subbar">
                  <div className="ade-bg-split-subbar-left">
                    {activeSubSessionId && (
                      <>
                        <button
                          type="button"
                          className={`ade-bg-tool-btn ${viewMode === "chat" ? "active" : ""}`}
                          data-testid="bg-split-view-chat"
                          onClick={() => setViewMode("chat")}
                        >
                          <span>{pick("实时视图", "Live View")}</span>
                        </button>
                        <button
                          type="button"
                          className={`ade-bg-tool-btn ${viewMode === "raw" ? "active" : ""}`}
                          data-testid="bg-split-view-raw"
                          onClick={() => {
                            setViewMode("raw");
                            void fetchLogs(activeTask.task_id, false);
                          }}
                        >
                          <span>{pick("原始日志", "Raw Log")}</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={`ade-bg-tool-btn ${autoFollow ? "active" : ""}`}
                      onClick={scrollToBottom}
                      title={autoFollow ? pick("自动跟随最新输出", "Following live output") : pick("点击恢复自动跟随", "Click to follow live output")}
                    >
                      <span>{pick("跟随", "Follow")}</span>
                    </button>
                    <button
                      type="button"
                      className="ade-bg-tool-btn"
                      onClick={handleCopyLog}
                      disabled={!displayRawText}
                    >
                      {copiedLog ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedLog ? pick("已复制", "Copied") : pick("复制输出", "Copy Output")}</span>
                    </button>
                    <button
                      type="button"
                      className="ade-bg-tool-btn"
                      title={pick("刷新输出", "Refresh output")}
                      aria-label={pick("刷新输出", "Refresh output")}
                      onClick={() => {
                        if (activeSubSessionId) {
                          setSubLoading(true);
                          void api
                            .getSession(activeSubSessionId)
                            .then((d) => {
                              setSubDetail(d);
                              setSubErr("");
                            })
                            .catch((err: any) => setSubErr(err?.message || pick("读取子 ACP 会话失败", "Failed to load sub-ACP session")))
                            .finally(() => setSubLoading(false));
                        }
                        void fetchLogs(activeTask.task_id, false);
                      }}
                    >
                      <RefreshCw size={11} className={logLoading || subLoading ? "spin" : ""} />
                    </button>
                  </div>

                  <div className="ade-bg-split-subbar-right">
                    {activeTask.status !== "running" &&
                      typeof activeTask.exit_code === "number" && (
                        <span className="ade-bg-exit-code mono">
                          {pick(`退出码 ${activeTask.exit_code}`, `exit ${activeTask.exit_code}`)}
                        </span>
                      )}
                    {activeTask.status === "running" && activeTask.can_stop ? (
                      <button
                        type="button"
                        className="ade-bg-tool-btn is-danger"
                        data-testid="bg-split-stop-btn"
                        disabled={busyTaskId === activeTask.task_id}
                        onClick={() => handleStop(activeTask.task_id)}
                      >
                        {busyTaskId === activeTask.task_id ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <Square size={9.5} fill="currentColor" />
                        )}
                        <span>{pick("停止", "Stop")}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ade-bg-tool-btn"
                        data-testid="bg-split-remove-btn"
                        disabled={busyTaskId === activeTask.task_id}
                        onClick={() => handleRemove(activeTask.task_id)}
                      >
                        {busyTaskId === activeTask.task_id ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <Trash2 size={11} />
                        )}
                        <span>{pick("移除", "Remove")}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="ade-bg-split-console-wrap">
                {activeSubSessionId && viewMode === "chat" ? (
                  <div
                    ref={consoleRef}
                    className="ade-bg-subagent-view"
                    data-testid="bg-split-subagent-view"
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
                      if (!nearBottom && autoFollow) setAutoFollow(false);
                      else if (nearBottom && !autoFollow) setAutoFollow(true);
                    }}
                  >
                    <div className="ade-bg-subagent-meta">
                      <span className="badge badge-muted mono">
                        {activeTask.provider_id || subSession?.provider_id || "subagent"}
                      </span>
                      {activeTask.model && (
                        <span className="badge badge-muted mono">{activeTask.model}</span>
                      )}
                      {activeTask.role && (
                        <span className="badge badge-muted">{activeTask.role}</span>
                      )}
                      <span className="badge badge-muted">{statusLabel(activeTask.status, pick)}</span>
                      {typeof subSession?.usage?.used === "number" && subSession.usage.used > 0 && (
                        <span className="ade-bg-subagent-stat mono">
                          {pick("上下文", "Ctx")} {Math.round(subSession.usage.used / 1000)}K
                        </span>
                      )}
                      {typeof (subSession?.usage?.last_step_cache_hit_pct ?? subSession?.usage?.cache_hit_pct) === "number" && (
                        <span className="ade-bg-subagent-stat mono">
                          {pick("缓存", "Cache")}{" "}
                          {Math.round(
                            (subSession?.usage?.last_step_cache_hit_pct ??
                              subSession?.usage?.cache_hit_pct) as number
                          )}
                          %
                        </span>
                      )}
                    </div>

                    <div className="ade-bg-subagent-stream">
                      {subLoading && subBlocks.length === 0 ? (
                        <div className="ade-bg-split-hint">{pick("正在读取子 ACP 输出…", "Loading sub-ACP output…")}</div>
                      ) : subErr ? (
                        <div className="ade-bg-split-hint is-error">{subErr}</div>
                      ) : subBlocks.length === 0 ? (
                        <div
                          className={`ade-bg-split-hint ${
                            activeTask.status === "running" ? "ade-bg-shimmer-text" : ""
                          }`}
                        >
                          {activeTask.status === "running"
                            ? pick("等待子 ACP 执行输出…", "Waiting for sub-ACP output…")
                            : pick("（子 ACP 暂无记录）", "(No sub-ACP records)")}
                        </div>
                      ) : (
                        subBlocks.map((blk) => {
                          if (blk.type === "user") {
                            return (
                              <div key={`sub-u-${blk.origIdx}`} className="ade-bg-subagent-prompt">
                                {blk.msg.content}
                              </div>
                            );
                          }
                          if (blk.type === "trace") {
                            return (
                              <TurnTraceGroup
                                key={blk.id}
                                items={blk.items}
                                startTs={blk.startTs}
                                endTs={blk.endTs}
                                isLive={activeTask.status === "running"}
                                unified={blk.unified}
                                segments={blk.segments}
                                hasFinalReply={blk.hasFinalReply}
                                wasCancelled={blk.wasCancelled}
                                providerLabel={blk.providerId || activeTask.provider_id || "subagent"}
                              />
                            );
                          }
                          if (blk.type === "assistant") {
                            return (
                              <div key={`sub-a-${blk.origIdx}`} className="ade-bg-subagent-reply">
                                <AgentMarkdown content={blk.msg.content} />
                              </div>
                            );
                          }
                          if (blk.type === "error") {
                            return (
                              <div key={`sub-e-${blk.origIdx}`} className="ade-bg-split-hint is-error">
                                {blk.msg.content}
                              </div>
                            );
                          }
                          return null;
                        })
                      )}
                      {activeTask.status === "running" && subLiveThought && (
                        <div className="ade-bg-split-hint ade-bg-shimmer-text">
                          {subLiveThought}
                        </div>
                      )}
                      {activeTask.status === "running" && subLiveMessage && (
                        <div className="ade-bg-subagent-reply">
                          <AgentMarkdown content={subLiveMessage} />
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div
                    ref={consoleRef}
                    className="ade-bg-split-console mono"
                    data-testid="bg-split-log-console"
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
                      if (!nearBottom && autoFollow) setAutoFollow(false);
                      else if (nearBottom && !autoFollow) setAutoFollow(true);
                    }}
                  >
                    {logLoading && displayLines.length === 0 ? (
                      <div className="ade-bg-split-hint">{pick("正在读取输出…", "Loading output…")}</div>
                    ) : logErr && displayLines.length === 0 ? (
                      <div className="ade-bg-split-hint is-error">{logErr}</div>
                    ) : displayLines.length === 0 ? (
                      <div
                        className={`ade-bg-split-hint ${
                          activeTask.status === "running" ? "ade-bg-shimmer-text" : ""
                        }`}
                      >
                        {activeTask.status === "running" ? pick("等待任务输出…", "Waiting for task output…") : pick("（无输出内容）", "(No output)")}
                      </div>
                    ) : (
                      <div className="ade-bg-log-table" role="log" aria-live="off">
                        {displayLines.map((line, idx) => (
                          <div key={idx} className="ade-bg-log-row">
                            <span className="ade-bg-log-ln" aria-hidden="true">
                              {idx + 1}
                            </span>
                            <span className="ade-bg-log-text">{line || " "}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {!autoFollow && (viewMode === "chat" ? subBlocks.length > 0 : displayLines.length > 0) && (
                  <button
                    type="button"
                    className="ade-bg-jump-bottom"
                    onClick={scrollToBottom}
                  >
                    <ArrowDown size={11} aria-hidden="true" />
                    <span>{pick("回到底部", "Scroll to bottom")}</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        {railOpen && (
          <aside
            className="ade-bg-split-rail"
            data-testid="bg-split-task-rail"
            aria-label={pick("后台任务列表", "Background tasks list")}
          >
            <div className="ade-bg-split-rail-head">
              <div className="ade-bg-split-rail-title-wrap">
                <span className="ade-bg-split-rail-heading">{pick("后台任务", "Tasks")}</span>
                <span className="ade-bg-count-pill mono">
                  {runningCount > 0 ? runningCount : tasks.length}
                </span>
              </div>
              {hasFinishedTasks && (
                <button
                  type="button"
                  className="ade-bg-head-ghost"
                  data-testid="bg-split-clear-btn"
                  onClick={() => void onClearFinished()}
                >
                  {pick("清理", "Clear")}
                </button>
              )}
            </div>

            <div className="ade-bg-split-rail-list">
              {tasks.length === 0 ? (
                <div className="ade-bg-popover-empty">{pick("暂无任务", "No tasks")}</div>
              ) : (
                tasks.map((t) => {
                  const isActive = t.task_id === activeTask?.task_id;
                  const isRunning = t.status === "running";
                  const isBusy = busyTaskId === t.task_id;
                  return (
                    <div
                      key={t.task_id}
                      role="button"
                      tabIndex={0}
                      className={`ade-bg-rail-row ${isActive ? "is-active" : ""}`}
                      data-testid={`bg-split-rail-item-${t.task_id}`}
                      title={t.title}
                      onClick={() => onSelectTask(t.task_id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectTask(t.task_id);
                        }
                      }}
                    >
                      <TaskStatusIcon status={t.status} size={13} />
                      <span
                        className={`ade-bg-rail-title ${isRunning ? "ade-bg-shimmer-text" : ""}`}
                      >
                        {t.title}
                      </span>
                      {isRunning && t.can_stop ? (
                        <button
                          type="button"
                          className="ade-bg-rail-action is-danger is-running-stop"
                          data-testid={`bg-split-rail-stop-${t.task_id}`}
                          aria-label={pick(`停止 ${t.title}`, `Stop ${t.title}`)}
                          title={pick("停止任务", "Stop task")}
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleStop(t.task_id);
                          }}
                        >
                          {isBusy ? (
                            <Loader2 size={11} className="spin" />
                          ) : (
                            <Square size={9} fill="currentColor" />
                          )}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ade-bg-rail-action"
                          aria-label={pick(`移除 ${t.title}`, `Remove ${t.title}`)}
                          title={pick("移除记录", "Remove entry")}
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemove(t.task_id);
                          }}
                        >
                          {isBusy ? <Loader2 size={11} className="spin" /> : <Trash2 size={11.5} />}
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}
      </div>
      )}
    </section>
  );
});
