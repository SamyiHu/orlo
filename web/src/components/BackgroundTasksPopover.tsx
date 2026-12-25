import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Layers, Loader2, Square, Trash2 } from "lucide-react";
import type { BackgroundTaskItem } from "../types";

export interface BackgroundTasksPopoverProps {
  tasks: BackgroundTaskItem[];
  activeThreadId: string | null;
  selectedTaskId?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectTask: (taskId: string) => void;
  onStopTask: (taskId: string) => Promise<void>;
  onRemoveTask: (taskId: string) => Promise<void>;
  onClearFinished: (sessionId?: string) => Promise<void>;
}

function formatElapsed(startedAtMs: number, finishedAt?: string | null, nowMs = Date.now()): string {
  if (!startedAtMs || !Number.isFinite(startedAtMs)) return "";
  const endMs = finishedAt ? Date.parse(finishedAt) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startedAtMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function metaSummary(task: BackgroundTaskItem, nowMs: number): string {
  const kind =
    task.is_daemon || task.kind === "daemon"
      ? "常驻"
      : task.kind === "build"
        ? "编译"
        : task.kind === "delegation"
          ? "子任务"
          : "后台";
  const elapsed = formatElapsed(task.started_at_ms, task.finished_at, nowMs);
  if (task.status === "running") {
    return elapsed ? `${kind} · ${elapsed}` : `${kind} · 运行中`;
  }
  const st =
    task.status === "completed"
      ? "已完成"
      : task.status === "failed"
        ? "已失败"
        : task.status === "stopped"
          ? "已停止"
          : task.status;
  return elapsed ? `${st} · ${elapsed}` : st;
}

export const BackgroundTasksPopover: React.FC<BackgroundTasksPopoverProps> = ({
  tasks,
  activeThreadId,
  selectedTaskId,
  open,
  onOpenChange,
  onSelectTask,
  onStopTask,
  onRemoveTask,
  onClearFinished,
}) => {
  const [scope, setScope] = useState<"session" | "all">("session");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [coords, setCoords] = useState<{ top: number; right: number }>({ top: 54, right: 16 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const sessionTasks = useMemo(
    () =>
      activeThreadId
        ? tasks.filter((t) => !t.session_id || t.session_id === activeThreadId)
        : tasks,
    [tasks, activeThreadId]
  );

  const hasOtherTasks = useMemo(
    () => Boolean(activeThreadId && tasks.length > sessionTasks.length),
    [activeThreadId, tasks.length, sessionTasks.length]
  );

  const visibleTasks = useMemo(() => {
    if (!activeThreadId || scope === "all") return tasks;
    return sessionTasks;
  }, [activeThreadId, scope, tasks, sessionTasks]);

  const runningCount = useMemo(
    () => tasks.filter((t) => t.status === "running").length,
    [tasks]
  );

  const finishedVisibleCount = useMemo(
    () => visibleTasks.filter((t) => t.status !== "running").length,
    [visibleTasks]
  );

  // 1s live elapsed tick only when popover is open AND at least one task is running
  useEffect(() => {
    if (!open || runningCount === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, runningCount]);

  const updatePosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const right = Math.max(8, window.innerWidth - rect.right);
    const top = Math.min(window.innerHeight - 80, rect.bottom + 6);
    setCoords({ top, right });
  }, []);

  useLayoutEffect(() => {
    const el = popoverRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!open || !el) return;
    updatePosition();
    if (typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        // graceful fixed fallback
      }
    }
    const onResize = () => updatePosition();
    const onScroll = (ev: Event) => {
      if (popoverRef.current && ev.target instanceof Node && popoverRef.current.contains(ev.target)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      if (typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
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
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      onOpenChange(false);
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

  if (tasks.length === 0) return null;

  const popoverEl = open ? (
    <div
      ref={popoverRef}
      popover="manual"
      role="dialog"
      aria-label="后台任务"
      data-testid="bg-tasks-popover"
      className="ade-bg-tasks-popover"
      style={{ top: coords.top, right: coords.right }}
    >
      <div className="ade-bg-popover-head">
        <div className="ade-bg-popover-title-wrap">
          <span className="ade-bg-popover-title">后台任务</span>
          <span className="ade-bg-count-pill mono">
            {runningCount > 0 ? runningCount : visibleTasks.length}
          </span>
        </div>
        <div className="ade-bg-popover-head-actions">
          {hasOtherTasks && (
            <div className="ade-bg-scope-toggle" role="tablist" aria-label="任务筛选范围">
              <button
                type="button"
                role="tab"
                aria-selected={scope === "session"}
                className={`ade-bg-scope-btn ${scope === "session" ? "active" : ""}`}
                onClick={() => setScope("session")}
              >
                当前
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === "all"}
                className={`ade-bg-scope-btn ${scope === "all" ? "active" : ""}`}
                onClick={() => setScope("all")}
              >
                全部
              </button>
            </div>
          )}
          {finishedVisibleCount > 0 && (
            <button
              type="button"
              className="ade-bg-head-ghost"
              data-testid="bg-tasks-clear-btn"
              onClick={() =>
                void onClearFinished(scope === "session" && activeThreadId ? activeThreadId : undefined)
              }
            >
              清理
            </button>
          )}
        </div>
      </div>

      <div className="ade-bg-popover-list">
        {visibleTasks.length === 0 ? (
          <div className="ade-bg-popover-empty">当前会话暂无后台任务</div>
        ) : (
          visibleTasks.map((task) => {
            const isRunning = task.status === "running";
            const isBusy = busyId === task.task_id;
            const isSelected = selectedTaskId === task.task_id;
            return (
              <div
                key={task.task_id}
                role="button"
                tabIndex={0}
                className={`ade-bg-row ${isSelected ? "is-selected" : ""}`}
                data-testid={`bg-task-row-${task.task_id}`}
                title="点击在右侧分屏查看实时输出"
                onClick={() => {
                  onSelectTask(task.task_id);
                  onOpenChange(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectTask(task.task_id);
                    onOpenChange(false);
                  }
                }}
              >
                <div className="ade-bg-row-main">
                  <span
                    className={`ade-bg-row-title ${isRunning ? "ade-bg-shimmer-text" : ""}`}
                    title={task.title}
                  >
                    {task.title}
                  </span>
                  <span className="ade-bg-row-meta mono">{metaSummary(task, nowMs)}</span>
                </div>
                <div className="ade-bg-row-actions">
                  {isRunning && task.can_stop ? (
                    <button
                      type="button"
                      className="ade-bg-row-ico-btn is-danger"
                      data-testid={`bg-task-stop-${task.task_id}`}
                      aria-label={`停止 ${task.title}`}
                      title="停止任务"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        setBusyId(task.task_id);
                        void onStopTask(task.task_id).finally(() => setBusyId(null));
                      }}
                    >
                      {isBusy ? (
                        <Loader2 size={11} className="spin" />
                      ) : (
                        <Square size={9.5} fill="currentColor" />
                      )}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ade-bg-row-ico-btn"
                      aria-label={`移除 ${task.title}`}
                      title="移除记录"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        setBusyId(task.task_id);
                        void onRemoveTask(task.task_id).finally(() => setBusyId(null));
                      }}
                    >
                      {isBusy ? <Loader2 size={11} className="spin" /> : <Trash2 size={11} />}
                    </button>
                  )}
                  <ChevronRight size={12} className="ade-bg-row-chevron" aria-hidden="true" />
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-xs btn-ghost ade-bg-tasks-trigger ${open ? "ade-header-toggle-active" : ""}`}
        data-testid="header-bg-tasks-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          runningCount > 0
            ? `${runningCount} 个后台任务运行中（点击选择并在右侧分屏查看实时输出）`
            : `后台任务（共 ${tasks.length} 条记录）`
        }
        onClick={() => onOpenChange(!open)}
      >
        <Layers size={13} aria-hidden="true" />
        <span className={`ade-bg-tasks-trigger-label ${runningCount > 0 ? "ade-bg-shimmer-text" : ""}`}>
          后台任务
        </span>
        <span className="ade-bg-trigger-count mono">
          {runningCount > 0 ? runningCount : tasks.length}
        </span>
      </button>
      {popoverEl && typeof document !== "undefined" ? createPortal(popoverEl, document.body) : null}
    </>
  );
};
