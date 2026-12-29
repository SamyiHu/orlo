import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  FileDiff,
  Loader2,
  Play,
  Square,
  SquareMenu,
  SquareTerminal,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react";
import { SmoothCollapse } from "./SmoothCollapse";
import type {
  BackgroundTaskItem,
  DelegationItem,
  ProjectInfo,
} from "../types";
import { useI18n } from "../i18n";

export interface SessionOverviewPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeThreadId: string | null;
  activeProject: ProjectInfo | null;
  diffFilesCount: number;
  terminalOpen: boolean;
  onOpenDiffDrawer: () => void;
  onToggleTerminal: () => void;
  runningQa: string | null;
  onRunQuickAction: (actionId: string, label: string) => void;
  delegations: DelegationItem[];
  activeSubSessionId: string | null;
  onOpenSubSession: (dlg: DelegationItem) => void;
  onStopDelegation: (dlg: DelegationItem) => Promise<void>;
  bgTasks: BackgroundTaskItem[];
  onSelectBgTask: (taskId: string) => void;
  onStopBgTask: (taskId: string) => Promise<void>;
  onRemoveBgTask: (taskId: string) => Promise<void>;
  onClearFinishedBgTasks: (sessionId?: string) => Promise<void>;
}

function shortProvider(pid?: string): string {
  if (!pid) return "subagent";
  return pid.replace(/-acp$/i, "");
}

function formatDelegationElapsed(dlg: DelegationItem, nowMs: number): string {
  if (typeof dlg.duration_ms === "number" && dlg.duration_ms > 0 && dlg.status !== "running") {
    const sec = Math.max(1, Math.round(dlg.duration_ms / 1000));
    if (sec < 60) return `${sec}s`;
    return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  }
  const startMs = dlg.started_at_ms > 0 ? dlg.started_at_ms : Date.parse(dlg.started_at || "");
  if (!startMs || !Number.isFinite(startMs)) return "";
  const endMs = dlg.finished_at ? Date.parse(dlg.finished_at) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function formatTaskElapsed(task: BackgroundTaskItem, nowMs: number): string {
  if (!task.started_at_ms || !Number.isFinite(task.started_at_ms)) return "";
  const endMs = task.finished_at ? Date.parse(task.finished_at) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - task.started_at_ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function statusText(status: string, pick: (zh: string, en: string) => string): string {
  switch (status) {
    case "running":
      return pick("运行中", "Running");
    case "completed":
      return pick("已完成", "Done");
    case "failed":
      return pick("已失败", "Failed");
    case "stopped":
      return pick("已停止", "Stopped");
    default:
      return status;
  }
}

export const SessionOverviewPopover: React.FC<SessionOverviewPopoverProps> = ({
  open,
  onOpenChange,
  activeThreadId,
  activeProject,
  diffFilesCount,
  terminalOpen,
  onOpenDiffDrawer,
  onToggleTerminal,
  runningQa,
  onRunQuickAction,
  delegations,
  activeSubSessionId,
  onOpenSubSession,
  onStopDelegation,
  bgTasks,
  onSelectBgTask,
  onStopBgTask,
  onRemoveBgTask,
  onClearFinishedBgTasks,
}) => {
  const { pick } = useI18n();
  const [scope, setScope] = useState<"session" | "all">("session");
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [showAllSubagents, setShowAllSubagents] = useState(false);
  const [busyDlgId, setBusyDlgId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [coords, setCoords] = useState<{ top: number; right: number }>({ top: 52, right: 16 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const sessionDelegations = useMemo(
    () =>
      activeThreadId
        ? delegations.filter((d) => !d.parent_session_id || d.parent_session_id === activeThreadId)
        : delegations,
    [delegations, activeThreadId]
  );

  const sessionBgTasks = useMemo(
    () =>
      activeThreadId
        ? bgTasks.filter((t) => !t.session_id || t.session_id === activeThreadId)
        : bgTasks,
    [bgTasks, activeThreadId]
  );

  const hasOtherScopeItems = useMemo(
    () =>
      Boolean(
        activeThreadId &&
          (delegations.length > sessionDelegations.length || bgTasks.length > sessionBgTasks.length)
      ),
    [activeThreadId, delegations.length, sessionDelegations.length, bgTasks.length, sessionBgTasks.length]
  );

  const visibleDelegations = scope === "session" && activeThreadId ? sessionDelegations : delegations;
  const visibleBgTasks = scope === "session" && activeThreadId ? sessionBgTasks : bgTasks;

  const runningDelegationCount = useMemo(
    () => visibleDelegations.filter((d) => d.status === "running").length,
    [visibleDelegations]
  );
  const runningBgCount = useMemo(
    () => visibleBgTasks.filter((t) => t.status === "running").length,
    [visibleBgTasks]
  );
  const finishedBgCount = useMemo(
    () => visibleBgTasks.filter((t) => t.status !== "running").length,
    [visibleBgTasks]
  );

  const sessionRunningTotal = useMemo(
    () =>
      sessionDelegations.filter((d) => d.status === "running").length +
      sessionBgTasks.filter((t) => t.status === "running").length,
    [sessionDelegations, sessionBgTasks]
  );

  const quickActions = activeProject?.quick_actions || [];
  const showDiffAction = Boolean(activeProject?.is_git || diffFilesCount > 0);

  useEffect(() => {
    if (!open) {
      setScriptsOpen(false);
      setShowAllSubagents(false);
      setScope("session");
      return;
    }
    if (
      activeThreadId &&
      sessionDelegations.length === 0 &&
      sessionBgTasks.length === 0 &&
      (delegations.length > 0 || bgTasks.length > 0)
    ) {
      setScope("all");
    }
  }, [open, activeThreadId, sessionDelegations.length, sessionBgTasks.length, delegations.length, bgTasks.length]);

  useEffect(() => {
    if (!open || (runningDelegationCount === 0 && runningBgCount === 0)) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, runningDelegationCount, runningBgCount]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - rect.right);
    const top = Math.min(window.innerHeight - 160, rect.bottom + 6);
    setCoords({ top, right });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const pop = popoverRef.current;
    if (pop && typeof (pop as any).showPopover === "function") {
      try {
        (pop as any).showPopover();
      } catch {
        // already open
      }
    }
    const onResize = () => updatePosition();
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
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        triggerRef.current &&
        !triggerRef.current.contains(target)
      ) {
        onOpenChange(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onOpenChange]);

  const displayedDelegations = showAllSubagents
    ? visibleDelegations
    : visibleDelegations.slice(0, 4);
  const displayedBgTasks = visibleBgTasks.slice(0, 3);

  const tooltipText = [
    pick("会话概览", "Session Overview"),
    sessionDelegations.length > 0
      ? pick(
          `子智能体：${sessionDelegations.filter((d) => d.status === "running").length}/${sessionDelegations.length}`,
          `Subagents: ${sessionDelegations.filter((d) => d.status === "running").length}/${sessionDelegations.length}`
        )
      : null,
    sessionBgTasks.length > 0
      ? pick(
          `后台任务：${sessionBgTasks.filter((t) => t.status === "running").length}/${sessionBgTasks.length}`,
          `Tasks: ${sessionBgTasks.filter((t) => t.status === "running").length}/${sessionBgTasks.length}`
        )
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const popoverEl = open ? (
    <div
      ref={popoverRef}
      popover="manual"
      role="dialog"
      aria-label={pick("会话概览看板", "Session Overview")}
      data-testid="session-overview-popover"
      className="ade-ov-popover"
      style={{ top: coords.top, right: coords.right }}
    >
      <div className="ade-ov-head">
        <div className="ade-ov-head-left">
          <span className="ade-ov-title">{pick("概览", "Overview")}</span>
        </div>
        {hasOtherScopeItems && (
          <div className="ade-bg-scope-toggle" role="tablist" aria-label={pick("概览统计范围", "Overview scope")}>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "session"}
              className={`ade-bg-scope-btn ${scope === "session" ? "active" : ""}`}
              onClick={() => setScope("session")}
            >
              {pick("当前", "Current")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "all"}
              className={`ade-bg-scope-btn ${scope === "all" ? "active" : ""}`}
              onClick={() => setScope("all")}
            >
              {pick("全部", "All")}
            </button>
          </div>
        )}
      </div>

      <div className="ade-ov-scroll">
        <div className="ade-ov-actions">
          {showDiffAction && (
            <button
              type="button"
              className="ade-ov-action-row"
              data-testid="overview-action-diff"
              onClick={() => {
                onOpenDiffDrawer();
                onOpenChange(false);
              }}
            >
              <FileDiff size={14} className="ade-ov-action-ico" aria-hidden="true" />
              <span className="ade-ov-action-label">{pick("审查", "Review")}</span>
              <span className="ade-ov-action-meta mono">
                {diffFilesCount > 0 ? pick(`${diffFilesCount} 个改动`, `${diffFilesCount} changed`) : pick("工作区干净", "Clean")}
              </span>
            </button>
          )}

          <button
            type="button"
            className="ade-ov-action-row"
            data-testid="overview-action-terminal"
            onClick={() => {
              onToggleTerminal();
              onOpenChange(false);
            }}
          >
            <SquareTerminal size={14} className="ade-ov-action-ico" aria-hidden="true" />
            <span className="ade-ov-action-label">{pick("终端", "Terminal")}</span>
            <span className={`ade-ov-action-meta mono ${terminalOpen ? "is-accent" : ""}`}>
              {terminalOpen ? pick("已打开", "Open") : "Ctrl+`"}
            </span>
          </button>

          {quickActions.length > 0 && (
            <div className="ade-ov-expand-block">
              <button
                type="button"
                className="ade-ov-action-row"
                data-testid="overview-action-scripts"
                aria-expanded={scriptsOpen}
                onClick={() => setScriptsOpen((v) => !v)}
              >
                <Play size={14} className="ade-ov-action-ico" aria-hidden="true" />
                <span className="ade-ov-action-label">{pick("快捷脚本", "Quick Scripts")}</span>
                <span className="ade-ov-action-meta mono">{quickActions.length}</span>
                <ChevronRight
                  size={12.5}
                  className={`ade-ov-chevron ${scriptsOpen ? "is-open" : ""}`}
                  aria-hidden="true"
                />
              </button>
              <SmoothCollapse open={scriptsOpen} durationMs={160} keepMounted={false}>
                <div className="ade-ov-orch-sublist" role="menu">
                  {quickActions.map((act: any) => (
                    <button
                      key={act.id}
                      type="button"
                      role="menuitem"
                      className="ade-ov-orch-item"
                      disabled={Boolean(runningQa)}
                      onClick={() => {
                        onRunQuickAction(act.id, act.label);
                        onOpenChange(false);
                      }}
                    >
                      <div className="ade-ov-orch-item-main">
                        <span className="ade-ov-orch-item-name">{act.label}</span>
                        {act.command && (
                          <span className="ade-ov-orch-item-desc mono">{act.command}</span>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </SmoothCollapse>
            </div>
          )}
        </div>

        <div className="ade-ov-divider" role="separator" />

        <div className="ade-ov-section" data-testid="overview-subagents-section">
          <div className="ade-ov-section-head">
            <span className="ade-ov-section-title-wrap">
              <span className="ade-ov-section-title">{pick("子智能体", "Subagents")}</span>
              <span className="ade-ov-section-count mono">
                {runningDelegationCount > 0
                  ? `${runningDelegationCount}/${visibleDelegations.length}`
                  : visibleDelegations.length}
              </span>
            </span>
          </div>
          {visibleDelegations.length === 0 ? (
            <div className="ade-ov-empty">{pick("暂无委派子智能体", "No delegated subagents")}</div>
          ) : (
            <div className="ade-ov-list">
              {displayedDelegations.map((dlg) => {
                const isRun = dlg.status === "running";
                const isFail = dlg.status === "failed" || dlg.status === "stopped";
                const isBusy = busyDlgId === dlg.delegation_id;
                const isActive = Boolean(activeSubSessionId && dlg.sub_session_id === activeSubSessionId);
                const modelLabel = (dlg.model || shortProvider(dlg.provider_id)).trim();
                const elapsed = formatDelegationElapsed(dlg, nowMs);
                const activity = (dlg.current_activity || dlg.prompt_preview || pick("等待输出…", "Waiting for output…")).trim();
                return (
                  <div
                    key={dlg.sub_session_id || dlg.delegation_id}
                    role="button"
                    tabIndex={0}
                    className={`ade-ov-subagent-row ${isActive ? "is-active" : ""}`}
                    data-testid={`overview-subagent-${dlg.sub_session_id || dlg.delegation_id}`}
                    title={pick("点击进入子会话消息视图", "Open subagent conversation")}
                    onClick={() => {
                      onOpenSubSession(dlg);
                      onOpenChange(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onOpenSubSession(dlg);
                        onOpenChange(false);
                      }
                    }}
                  >
                    <div className="ade-ov-subagent-head">
                      <span className="ade-ov-subagent-left">
                        {isRun ? (
                          <Loader2 size={11.5} className="spin ade-dlg-ico-run" aria-hidden="true" />
                        ) : isFail ? (
                          <XCircle size={11.5} className="ade-dlg-ico-fail" aria-hidden="true" />
                        ) : (
                          <Check size={11.5} className="ade-dlg-ico-ok" aria-hidden="true" />
                        )}
                        <span className="ade-ov-subagent-role">{dlg.role || "specialist"}</span>
                        <span className="ade-dlg-model-badge mono" title={`${dlg.provider_id} / ${modelLabel}`}>
                          {modelLabel}
                        </span>
                      </span>
                      <span className="ade-ov-row-right">
                        <span className={`ade-ov-row-status mono ${isRun ? "is-running" : isFail ? "is-fail" : ""}`}>
                          {statusText(dlg.status, pick)}
                          {elapsed ? ` · ${elapsed}` : ""}
                        </span>
                        {isRun && dlg.can_stop && (
                          <button
                            type="button"
                            className="ade-bg-row-ico-btn is-danger"
                            data-testid={`delegation-stop-${dlg.delegation_id}`}
                            aria-label={pick(`停止 ${dlg.role || "子任务"}`, `Stop ${dlg.role || "subtask"}`)}
                            title={pick("停止子会话", "Stop sub-session")}
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              setBusyDlgId(dlg.delegation_id);
                              void onStopDelegation(dlg).finally(() => setBusyDlgId(null));
                            }}
                          >
                            {isBusy ? <Loader2 size={11} className="spin" /> : <Square size={9} fill="currentColor" />}
                          </button>
                        )}
                        <ChevronRight size={12} className="ade-bg-row-chevron" aria-hidden="true" />
                      </span>
                    </div>
                    <div
                      className={`ade-ov-subagent-activity ${isRun ? "ade-bg-shimmer-text" : ""}`}
                      title={activity}
                    >
                      {activity}
                    </div>
                  </div>
                );
              })}
              {visibleDelegations.length > 4 && (
                <button
                  type="button"
                  className="ade-ov-more-btn"
                  onClick={() => setShowAllSubagents((v) => !v)}
                >
                  {showAllSubagents ? pick("收起", "Collapse") : pick(`展开全部 (${visibleDelegations.length})`, `Show all (${visibleDelegations.length})`)}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="ade-ov-divider" role="separator" />

        <div className="ade-ov-section" data-testid="overview-bgtasks-section">
          <div className="ade-ov-section-head">
            <span className="ade-ov-section-title-wrap">
              <span className="ade-ov-section-title">{pick("后台任务", "Background Tasks")}</span>
              <span className="ade-ov-section-count mono">
                {runningBgCount > 0 ? `${runningBgCount}/${visibleBgTasks.length}` : visibleBgTasks.length}
              </span>
            </span>
            {finishedBgCount > 0 && (
              <button
                type="button"
                className="ade-bg-head-ghost"
                data-testid="bg-tasks-clear-btn"
                onClick={() =>
                  void onClearFinishedBgTasks(scope === "session" && activeThreadId ? activeThreadId : undefined)
                }
              >
                {pick("清理", "Clear")}
              </button>
            )}
          </div>
          {visibleBgTasks.length === 0 ? (
            <div className="ade-ov-empty">{pick("暂无后台运行命令", "No background tasks")}</div>
          ) : (
            <div className="ade-ov-list">
              {displayedBgTasks.map((task) => {
                const isRun = task.status === "running";
                const isBusy = busyTaskId === task.task_id;
                const elapsed = formatTaskElapsed(task, nowMs);
                return (
                  <div
                    key={task.task_id}
                    role="button"
                    tabIndex={0}
                    className="ade-ov-task-row"
                    data-testid={`overview-bgtask-${task.task_id}`}
                    title={pick("点击在右侧分屏查看实时输出", "Click to view live output in split pane")}
                    onClick={() => {
                      onSelectBgTask(task.task_id);
                      onOpenChange(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectBgTask(task.task_id);
                        onOpenChange(false);
                      }
                    }}
                  >
                    <Terminal
                      size={12.5}
                      className={`ade-ov-task-ico ${isRun ? "is-running" : ""}`}
                      aria-hidden="true"
                    />
                    <span
                      className={`ade-ov-task-title ${isRun ? "ade-bg-shimmer-text" : ""}`}
                      title={task.title}
                    >
                      {task.title}
                    </span>
                    <span className="ade-ov-row-right">
                      <span className={`ade-ov-row-status mono ${isRun ? "is-running" : ""}`}>
                        {statusText(task.status, pick)}
                        {elapsed ? ` · ${elapsed}` : ""}
                      </span>
                      {isRun && task.can_stop ? (
                        <button
                          type="button"
                          className="ade-bg-row-ico-btn is-danger"
                          data-testid={`bg-task-stop-${task.task_id}`}
                          aria-label={pick(`停止 ${task.title}`, `Stop ${task.title}`)}
                          title={pick("停止任务", "Stop task")}
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            setBusyTaskId(task.task_id);
                            void onStopBgTask(task.task_id).finally(() => setBusyTaskId(null));
                          }}
                        >
                          {isBusy ? <Loader2 size={11} className="spin" /> : <Square size={9} fill="currentColor" />}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ade-bg-row-ico-btn"
                          aria-label={pick(`移除 ${task.title}`, `Remove ${task.title}`)}
                          title={pick("移除记录", "Remove entry")}
                          disabled={isBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            setBusyTaskId(task.task_id);
                            void onRemoveBgTask(task.task_id).finally(() => setBusyTaskId(null));
                          }}
                        >
                          {isBusy ? <Loader2 size={11} className="spin" /> : <Trash2 size={11} />}
                        </button>
                      )}
                      <ChevronRight size={12} className="ade-bg-row-chevron" aria-hidden="true" />
                    </span>
                  </div>
                );
              })}
              <button
                type="button"
                className="ade-ov-more-btn"
                data-testid="overview-bgtasks-all"
                onClick={() => {
                  onSelectBgTask(visibleBgTasks[0].task_id);
                  onOpenChange(false);
                }}
              >
                {pick("查看全部", "View All")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-xs btn-ghost ade-header-icon-btn ade-ov-trigger ${open ? "ade-header-toggle-active" : ""}`}
        data-testid="header-overview-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={tooltipText}
        title={tooltipText}
        onClick={() => onOpenChange(!open)}
      >
        <SquareMenu
          size={14}
          strokeWidth={1.85}
          className={sessionRunningTotal > 0 ? "ade-ov-trigger-ico-running" : undefined}
          aria-hidden="true"
        />
      </button>
      {popoverEl && typeof document !== "undefined" ? createPortal(popoverEl, document.body) : null}
    </>
  );
};
