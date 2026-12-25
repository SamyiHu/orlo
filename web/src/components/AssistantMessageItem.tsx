import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CheckSquare,
  ChevronRight,
  Copy,
  FileDiff,
  Loader2,
  PanelRightOpen,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import type { BackgroundTaskItem } from "../types";
import { useSmoothStreamText } from "../utils/useSmoothStreamText";
import { AgentMarkdown } from "./AgentMarkdown";
import {
  ArtifactPreviewPane,
  extractInlineArtifacts,
  type ArtifactPayload,
} from "./ArtifactPreviewPane";
import { HarnessAvatar } from "./HarnessAvatar";
import { LiveElapsedBadge } from "./LiveElapsedBadge";
import { SmoothCollapse } from "./SmoothCollapse";

export interface InlineDiffFileSummary {
  path: string;
  status: "M" | "A" | "D" | "R" | "?" | string;
  additions: number;
  deletions: number;
}

export interface AssistantMessageItemProps {
  msgKey: string;
  providerId: string;
  content: string;
  relTime?: string;
  /** True while this message is the active live streaming buffer. */
  isLive?: boolean;
  /** True when newly arrived live/post-live content should smoothly reveal character-by-character. */
  smoothReveal?: boolean;
  /** Character offset already visible on screen from live streaming handoff. */
  initialRevealLen?: number;
  /** Suppresses entrance fade-in animation when seamlessly replacing the live stream node. */
  skipEnterAnim?: boolean;
  /** True for intermediate commentary/progress text between traces in a single assistant turn. */
  isIntermediate?: boolean;
  /** True when this block continues an assistant turn whose provider eyebrow was already shown. */
  hideHeader?: boolean;
  onRevealProgress?: (text: string, revealedLen: number) => void;
  onRevealTick?: () => void;
  onCopy?: (content: string) => void;
  onOpenSplit?: (msgKey: string, content: string, providerId: string) => void;
  onExpandArtifact?: (artifact: ArtifactPayload) => void;
  backgroundTasks?: BackgroundTaskItem[];
  onOpenBackgroundTasks?: (taskId?: string) => void;
  onStopBackgroundTask?: (taskId: string) => Promise<void>;
  changedFiles?: InlineDiffFileSummary[];
  onReviewChanges?: () => void;
  onSelectChangedFile?: (relPath: string) => void;
}

/**
 * Unified Assistant Message renderer for BOTH live streaming and finalized replies.
 * Guarantees pixel-identical geometry (avatar, header, 27px body indent, reserved 24px footer)
 * and smooth character-by-character catch-up with zero flicker or layout jump on completion.
 */
export const AssistantMessageItem: React.FC<AssistantMessageItemProps> = React.memo(
  ({
    msgKey,
    providerId,
    content,
    relTime,
    isLive = false,
    smoothReveal = false,
    initialRevealLen = 0,
    skipEnterAnim = false,
    isIntermediate = false,
    hideHeader = false,
    onRevealProgress,
    onRevealTick,
    onCopy,
    onOpenSplit,
    onExpandArtifact,
    backgroundTasks,
    onOpenBackgroundTasks,
    onStopBackgroundTask,
    changedFiles,
    onReviewChanges,
    onSelectChangedFile,
  }) => {
    const [diffExpanded, setDiffExpanded] = useState(false);
    const [bgMiniOpen, setBgMiniOpen] = useState(false);
    const [bgMiniBusyId, setBgMiniBusyId] = useState<string | null>(null);
    const [bgMiniCoords, setBgMiniCoords] = useState<{ bottom: number; left: number }>({
      bottom: 84,
      left: 24,
    });
    const bgStripRef = useRef<HTMLButtonElement | null>(null);
    const bgMiniRef = useRef<HTMLDivElement | null>(null);
    const { totalAdditions, totalDeletions } = useMemo(() => {
      let add = 0;
      let del = 0;
      for (const f of changedFiles || []) {
        add += Number(f.additions || 0);
        del += Number(f.deletions || 0);
      }
      return { totalAdditions: add, totalDeletions: del };
    }, [changedFiles]);
    const runningBgTasks = useMemo(
      () => (backgroundTasks || []).filter((t) => t.status === "running"),
      [backgroundTasks]
    );
    const stoppableRunningTasks = useMemo(
      () => runningBgTasks.filter((t) => t.can_stop),
      [runningBgTasks]
    );
    const hasBgTasks = Boolean(backgroundTasks && backgroundTasks.length > 0);
    const primaryBgTask = runningBgTasks[0] || backgroundTasks?.[0] || null;
    const { displayText, revealedLen, isCatchingUp } = useSmoothStreamText(
      content,
      isLive || smoothReveal,
      initialRevealLen
    );
    const isActivelyStreaming = isLive || isCatchingUp;

    const updateBgMiniCoords = useCallback(() => {
      const rect = bgStripRef.current?.getBoundingClientRect();
      if (!rect) return;
      const popoverW = 292;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - popoverW - 8));
      const bottom = Math.max(8, window.innerHeight - rect.top + 6);
      setBgMiniCoords({ bottom, left });
    }, []);

    useLayoutEffect(() => {
      const el = bgMiniRef.current as
        | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
        | null;
      if (!bgMiniOpen || !el) return;
      updateBgMiniCoords();
      if (typeof el.showPopover === "function") {
        try {
          if (!el.matches(":popover-open")) el.showPopover();
        } catch {
          // graceful fixed fallback
        }
      }
      const onMove = () => updateBgMiniCoords();
      window.addEventListener("resize", onMove);
      window.addEventListener("scroll", onMove, true);
      return () => {
        window.removeEventListener("resize", onMove);
        window.removeEventListener("scroll", onMove, true);
        if (typeof el.hidePopover === "function") {
          try {
            if (el.matches(":popover-open")) el.hidePopover();
          } catch {
            // ignore
          }
        }
      };
    }, [bgMiniOpen, updateBgMiniCoords]);

    useEffect(() => {
      if (!bgMiniOpen) return;
      const onDown = (e: MouseEvent) => {
        const target = e.target as Node;
        if (bgStripRef.current?.contains(target) || bgMiniRef.current?.contains(target)) {
          return;
        }
        setBgMiniOpen(false);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          setBgMiniOpen(false);
        }
      };
      document.addEventListener("mousedown", onDown);
      document.addEventListener("keydown", onKey);
      return () => {
        document.removeEventListener("mousedown", onDown);
        document.removeEventListener("keydown", onKey);
      };
    }, [bgMiniOpen]);

    useEffect(() => {
      if (isLive && onRevealProgress) {
        onRevealProgress(content, revealedLen);
      }
    }, [isLive, content, revealedLen, onRevealProgress]);

    useEffect(() => {
      if (isActivelyStreaming && onRevealTick) {
        onRevealTick();
      }
    }, [displayText.length, isActivelyStreaming, onRevealTick]);

    const inlineArtifacts = useMemo(
      () => (isActivelyStreaming ? [] : extractInlineArtifacts(content)),
      [isActivelyStreaming, content]
    );

    const suppressHeader = hideHeader || isIntermediate;
    const rootClass = [
      "ade-msg-ai",
      suppressHeader ? "is-flow" : "",
      isIntermediate ? "is-intermediate" : "",
      isActivelyStreaming ? "is-streaming" : "",
      skipEnterAnim ? "is-settled-live" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div className={rootClass} data-testid={isLive ? "live-assistant-msg" : isIntermediate ? "assistant-intermediate-msg" : undefined}>
        {!suppressHeader && (
          <div className="ade-msg-ai-head">
            <span className="ade-ai-avatar">
              <HarnessAvatar providerId={providerId} size={14} />
            </span>
            <span className="mono">{providerId}</span>
          </div>
        )}

        <div className="ade-msg-ai-body">
          <AgentMarkdown content={displayText} />
        </div>

        {inlineArtifacts.length > 0 && (
          <div className="ade-inline-artifacts">
            {inlineArtifacts.map((art) => (
              <ArtifactPreviewPane
                key={`${msgKey}-${art.id}`}
                artifact={art}
                compact
                onExpandWindow={() => onExpandArtifact?.(art)}
              />
            ))}
          </div>
        )}

        {!isActivelyStreaming && changedFiles && changedFiles.length > 0 && (
          <div className="ade-msg-diff-card-wrap">
            <div className="ade-msg-diff-card" data-testid="assistant-diff-review-card">
              <div className="ade-msg-diff-bar">
                <button
                  type="button"
                  className="ade-msg-diff-summary"
                  data-testid="assistant-diff-toggle-btn"
                  aria-expanded={diffExpanded}
                  onClick={() => setDiffExpanded((v) => !v)}
                >
                  <span>已更改 {changedFiles.length} 个文件</span>
                  <span className="ade-msg-diff-stat is-add mono">+{totalAdditions}</span>
                  <span className="ade-msg-diff-stat is-del mono">-{totalDeletions}</span>
                  <ChevronRight
                    size={13}
                    className={`ade-msg-diff-caret ${diffExpanded ? "is-open" : ""}`}
                    aria-hidden="true"
                  />
                </button>
                <button
                  type="button"
                  className="ade-msg-diff-review-btn"
                  data-testid="assistant-diff-review-btn"
                  onClick={() => onReviewChanges?.()}
                >
                  <FileDiff size={12.5} aria-hidden="true" />
                  <span>审查</span>
                </button>
              </div>
              <SmoothCollapse open={diffExpanded}>
                <div className="ade-msg-diff-list" data-testid="assistant-diff-file-list">
                  {changedFiles.map((f) => {
                    const st = String(f.status || "M").toUpperCase();
                    return (
                      <button
                        key={f.path}
                        type="button"
                        className="ade-msg-diff-row"
                        title={f.path}
                        onClick={() => onSelectChangedFile?.(f.path)}
                      >
                        <span className={`ade-msg-diff-badge is-${st.toLowerCase()} mono`}>
                          {st}
                        </span>
                        <span className="ade-msg-diff-path mono">{f.path}</span>
                        <span className="ade-msg-diff-row-stats mono">
                          <span className="is-add">+{f.additions}</span>
                          <span className="is-del">-{f.deletions}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </SmoothCollapse>
            </div>
          </div>
        )}

        {hasBgTasks && primaryBgTask && (
          <div className="ade-msg-bg-strip-wrap">
            <button
              ref={bgStripRef}
              type="button"
              className={`ade-msg-bg-strip ${bgMiniOpen ? "is-open" : ""}`}
              data-testid="assistant-bg-task-strip"
              aria-haspopup="dialog"
              aria-expanded={bgMiniOpen}
              onClick={() => setBgMiniOpen((v) => !v)}
              title="点击展开后台任务列表"
            >
              <span
                className={`ade-msg-bg-strip-text ${
                  runningBgTasks.length > 0 ? "ade-bg-shimmer-text" : ""
                }`}
              >
                {runningBgTasks.length > 0
                  ? `${runningBgTasks.length} 个后台任务运行中`
                  : `${backgroundTasks!.length} 个后台任务已结束`}
              </span>
              <ChevronRight size={12} className="ade-msg-bg-chevron" aria-hidden="true" />
            </button>
            {bgMiniOpen &&
              typeof document !== "undefined" &&
              createPortal(
                <div
                  ref={bgMiniRef}
                  popover="manual"
                  role="dialog"
                  aria-label="后台任务"
                  data-testid="assistant-bg-mini-popover"
                  className="ade-msg-bg-mini-popover"
                  style={{ bottom: bgMiniCoords.bottom, left: bgMiniCoords.left }}
                >
                  <div className="ade-msg-bg-mini-head-row">
                    <div className="ade-msg-bg-mini-head-left">
                      <span className="ade-msg-bg-mini-head">后台任务</span>
                      <span className="ade-bg-count-pill mono">
                        {runningBgTasks.length > 0 ? runningBgTasks.length : backgroundTasks!.length}
                      </span>
                    </div>
                    {stoppableRunningTasks.length > 0 && onStopBackgroundTask && (
                      <button
                        type="button"
                        className="ade-msg-bg-mini-stop-all"
                        data-testid="assistant-bg-mini-stop-all"
                        disabled={bgMiniBusyId !== null}
                        onClick={() => {
                          setBgMiniBusyId("__all__");
                          void Promise.allSettled(
                            stoppableRunningTasks.map((t) => onStopBackgroundTask(t.task_id))
                          ).finally(() => setBgMiniBusyId(null));
                        }}
                      >
                        {bgMiniBusyId === "__all__" ? (
                          <Loader2 size={10} className="spin" />
                        ) : (
                          <Square size={8} fill="currentColor" />
                        )}
                        <span>全部停止</span>
                      </button>
                    )}
                  </div>
                  <div className="ade-msg-bg-mini-list">
                    {backgroundTasks!.map((t) => {
                      const isRunning = t.status === "running";
                      const isBusy = bgMiniBusyId === t.task_id || bgMiniBusyId === "__all__";
                      const statusText =
                        t.status === "completed"
                          ? "已完成"
                          : t.status === "failed"
                            ? "已失败"
                            : t.status === "stopped"
                              ? "已停止"
                              : "";
                      return (
                        <div
                          key={t.task_id}
                          role="button"
                          tabIndex={0}
                          className="ade-msg-bg-mini-row"
                          data-testid={`assistant-bg-mini-row-${t.task_id}`}
                          title={t.title}
                          onClick={() => {
                            setBgMiniOpen(false);
                            onOpenBackgroundTasks?.(t.task_id);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setBgMiniOpen(false);
                              onOpenBackgroundTasks?.(t.task_id);
                            }
                          }}
                        >
                          {isRunning ? (
                            <Terminal size={12.5} className="ade-bg-rail-ico is-running" aria-hidden="true" />
                          ) : t.status === "completed" ? (
                            <CheckSquare size={12.5} className="ade-bg-rail-ico" aria-hidden="true" />
                          ) : (
                            <XCircle size={12.5} className="ade-bg-rail-ico" aria-hidden="true" />
                          )}
                          <span
                            className={`ade-msg-bg-mini-title ${
                              isRunning ? "ade-bg-shimmer-text" : ""
                            }`}
                          >
                            {t.title}
                          </span>
                          {isRunning && t.can_stop && onStopBackgroundTask ? (
                            <button
                              type="button"
                              className="ade-msg-bg-mini-stop-btn"
                              data-testid={`assistant-bg-mini-stop-${t.task_id}`}
                              aria-label={`停止 ${t.title}`}
                              title="快速停止任务"
                              disabled={isBusy}
                              onClick={(e) => {
                                e.stopPropagation();
                                setBgMiniBusyId(t.task_id);
                                void onStopBackgroundTask(t.task_id).finally(() =>
                                  setBgMiniBusyId(null)
                                );
                              }}
                            >
                              {isBusy ? (
                                <Loader2 size={10} className="spin" />
                              ) : (
                                <Square size={8.5} fill="currentColor" />
                              )}
                              <span>停止</span>
                            </button>
                          ) : (
                            statusText && (
                              <span className="ade-msg-bg-mini-status">{statusText}</span>
                            )
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>,
                document.body
              )}
          </div>
        )}

        {/* Fixed-height footer slot reserved identically during streaming & after completion (zero vertical jump) */}
        {!isIntermediate && (
          <div className={`ade-msg-ai-foot ${isActivelyStreaming ? "is-streaming-foot" : ""}`}>
            {isActivelyStreaming ? (
              <LiveElapsedBadge
                active={isLive}
                className="ade-msg-ai-live-elapsed mono"
              />
            ) : (
              <div className="ade-msg-ai-foot-actions">
                <button
                  type="button"
                  className="ade-msg-action-btn"
                  title="复制回复内容"
                  aria-label="复制回复内容"
                  onClick={() => onCopy?.(content)}
                >
                  <Copy size={13} />
                </button>
                <button
                  type="button"
                  className="ade-msg-action-btn"
                  title="在右侧分屏常驻阅读"
                  aria-label="在右侧分屏常驻阅读"
                  onClick={() => onOpenSplit?.(msgKey, content, providerId)}
                >
                  <PanelRightOpen size={13} />
                </button>
                {relTime && <span className="ade-msg-ai-time">{relTime}</span>}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }
);
