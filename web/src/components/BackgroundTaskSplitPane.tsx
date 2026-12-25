import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  CheckSquare,
  ChevronsUpDown,
  Copy,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRight,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api } from "../api/client";
import type { BackgroundTaskItem, SupervisorSessionDetail } from "../types";
import { eventsToMessages } from "../utils/supervisorEvents";
import { groupMessagesForRender } from "../utils/messageGrouping";
import { AgentMarkdown } from "./AgentMarkdown";
import { TurnTraceGroup } from "./TurnTraceGroup";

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

function kindLabel(task: BackgroundTaskItem): string {
  if (task.is_daemon || task.kind === "daemon") return "常驻";
  if (task.kind === "build") return "编译";
  if (task.kind === "delegation") return "子任务";
  return "后台";
}

function statusLabel(status: string): string {
  const s = String(status || "").toLowerCase();
  if (s === "running") return "运行中";
  if (
    s === "completed" ||
    s === "ready" ||
    s === "closed" ||
    s === "succeeded" ||
    s === "done" ||
    s === "not_found"
  ) {
    return "已完成";
  }
  if (s === "failed" || s === "error") return "已失败";
  if (s === "stopped" || s === "cancelled" || s === "canceled") return "已停止";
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

export const BackgroundTaskSplitPane: React.FC<BackgroundTaskSplitPaneProps> = ({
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
}) => {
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

  const activeElapsed = activeTask
    ? formatElapsed(activeTask.started_at_ms, activeTask.finished_at, nowMs)
    : "";

  return (
    <section
      className={`ade-canvas-split ade-bg-split ${layoutMode}`}
      style={layoutMode === "split" ? style : undefined}
      data-testid="bg-task-split-pane"
      aria-label="后台任务输出"
    >
      <div className="ade-bg-split-bar">
        <div className="ade-bg-split-bar-left">
          <span className="ade-bg-split-heading">后台任务输出</span>
          {activeTask && (
            <span className="ade-bg-split-sub mono">
              {kindLabel(activeTask)} · {statusLabel(activeTask.status)}
              {activeElapsed ? ` · ${activeElapsed}` : ""}
            </span>
          )}
        </div>
        <div className="ade-bg-split-actions">
          <button
            type="button"
            className={`ade-icon-btn ${railOpen ? "active" : ""}`}
            data-testid="bg-split-rail-toggle"
            aria-pressed={railOpen}
            title={railOpen ? "收起任务列表" : "展开任务列表"}
            onClick={() => setRailOpen((v) => !v)}
          >
            <PanelRight size={13.5} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            data-testid="bg-split-layout-btn"
            title={layoutMode === "split" ? "全屏查看输出" : "恢复分屏"}
            onClick={onToggleLayout}
          >
            {layoutMode === "split" ? <Maximize2 size={13} /> : <Minimize2 size={13} />}
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            data-testid="bg-split-close-btn"
            title="关闭后台任务面板"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="ade-bg-split-body">
        <div className="ade-bg-split-main">
          {!activeTask ? (
            <div className="ade-bg-split-empty">暂无后台任务记录</div>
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
                      title="复制命令"
                      aria-label="复制命令"
                      onClick={handleCopyCmd}
                    >
                      {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    {isLongCmd && (
                      <button
                        type="button"
                        className="ade-bg-cmd-ico-btn"
                        aria-expanded={cmdExpanded}
                        title={cmdExpanded ? "折叠命令" : "展开完整命令"}
                        aria-label={cmdExpanded ? "折叠命令" : "展开完整命令"}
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
                          <span>实时视图</span>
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
                          <span>原始日志</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={`ade-bg-tool-btn ${autoFollow ? "active" : ""}`}
                      onClick={scrollToBottom}
                      title={autoFollow ? "自动跟随最新输出" : "点击恢复自动跟随"}
                    >
                      <span>跟随</span>
                    </button>
                    <button
                      type="button"
                      className="ade-bg-tool-btn"
                      onClick={handleCopyLog}
                      disabled={!displayRawText}
                    >
                      {copiedLog ? <Check size={11} /> : <Copy size={11} />}
                      <span>{copiedLog ? "已复制" : "复制输出"}</span>
                    </button>
                    <button
                      type="button"
                      className="ade-bg-tool-btn"
                      title="刷新输出"
                      aria-label="刷新输出"
                      onClick={() => {
                        if (activeSubSessionId) {
                          setSubLoading(true);
                          void api
                            .getSession(activeSubSessionId)
                            .then((d) => {
                              setSubDetail(d);
                              setSubErr("");
                            })
                            .catch((err: any) => setSubErr(err?.message || "读取子 ACP 会话失败"))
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
                          exit {activeTask.exit_code}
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
                        <span>停止</span>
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
                        <span>移除</span>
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
                      <span className="badge badge-muted">{statusLabel(activeTask.status)}</span>
                      {typeof subSession?.usage?.used === "number" && subSession.usage.used > 0 && (
                        <span className="ade-bg-subagent-stat mono">
                          上下文 {Math.round(subSession.usage.used / 1000)}K
                        </span>
                      )}
                      {typeof (subSession?.usage?.last_step_cache_hit_pct ?? subSession?.usage?.cache_hit_pct) === "number" && (
                        <span className="ade-bg-subagent-stat mono">
                          缓存{" "}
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
                        <div className="ade-bg-split-hint">正在读取子 ACP 输出…</div>
                      ) : subErr ? (
                        <div className="ade-bg-split-hint is-error">{subErr}</div>
                      ) : subBlocks.length === 0 ? (
                        <div
                          className={`ade-bg-split-hint ${
                            activeTask.status === "running" ? "ade-bg-shimmer-text" : ""
                          }`}
                        >
                          {activeTask.status === "running" ? "等待子 ACP 执行输出…" : "（子 ACP 暂无记录）"}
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
                      <div className="ade-bg-split-hint">正在读取输出…</div>
                    ) : logErr && displayLines.length === 0 ? (
                      <div className="ade-bg-split-hint is-error">{logErr}</div>
                    ) : displayLines.length === 0 ? (
                      <div
                        className={`ade-bg-split-hint ${
                          activeTask.status === "running" ? "ade-bg-shimmer-text" : ""
                        }`}
                      >
                        {activeTask.status === "running" ? "等待任务输出…" : "（无输出内容）"}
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
                    <span>回到底部</span>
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
            aria-label="后台任务列表"
          >
            <div className="ade-bg-split-rail-head">
              <div className="ade-bg-split-rail-title-wrap">
                <span className="ade-bg-split-rail-heading">后台任务</span>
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
                  清理
                </button>
              )}
            </div>

            <div className="ade-bg-split-rail-list">
              {tasks.length === 0 ? (
                <div className="ade-bg-popover-empty">暂无任务</div>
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
                          aria-label={`停止 ${t.title}`}
                          title="停止任务"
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
                          aria-label={`移除 ${t.title}`}
                          title="移除记录"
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
    </section>
  );
};
