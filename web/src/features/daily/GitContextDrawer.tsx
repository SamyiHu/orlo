import React, { useEffect, useState } from "react";
import {
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { VirtualizedDiffNavList, type DiffNavFileItem } from "../../components/VirtualizedDiffNavList";
import type { DiffInlineComment } from "../../utils/diffComments";
import type { ProjectInfo } from "../../types";
import { useI18n } from "../../i18n";

export interface GitContextDrawerProps {
  drawerRef: React.RefObject<HTMLElement | null>;
  drawerOpen: boolean;
  resizing: boolean;
  drawerStyle?: React.CSSProperties;
  drawerTab: "diff" | "actions";
  setDrawerTab: (tab: "diff" | "actions") => void;
  setDrawerOpen: (open: boolean) => void;
  activeProject: ProjectInfo | null;
  effectiveWorktreePath?: string;
  diffFiles: DiffNavFileItem[];
  diffCurrentBranch: string;
  stagedFilesCount: number;
  stagingBusy: boolean;
  loadingDiff: boolean;
  selectedDiffPath: string | null;
  diffComments: DiffInlineComment[];
  diffCommentCountsByPath: Record<string, number>;
  commitMsg: string;
  setCommitMsg: (v: string) => void;
  committing: boolean;
  suggestingCommit?: boolean;
  commitFlashSeq?: number;
  worktrees: Array<{ path: string; branch?: string }>;
  newWtTask: string;
  setNewWtTask: (v: string) => void;
  creatingWt: boolean;
  runningQa: string | null;
  qaOutput: { label: string; ok: boolean; text: string } | null;
  setQaOutput: (v: { label: string; ok: boolean; text: string } | null) => void;
  onRefreshProjectContext: () => void;
  onRefreshAll: () => void;
  onToggleStageAll: (nextStaged: boolean) => void;
  onToggleStageFile: (relPath: string, nextStaged: boolean) => void;
  onSelectDiffFile: (relPath: string) => void;
  onRevertDiffFile: (relPath: string) => void;
  onSendDiffCommentsToChat: (items: DiffInlineComment[]) => void;
  onClearDiffComments: () => void;
  onSuggestCommitMsg: () => void;
  onGitCommit: () => void;
  onOpenMergeWorktree: (wtPath: string) => void;
  onCreateWorktree: () => void;
  onRunQuickAction: (actionId: string, label: string) => void;
}

export const GitContextDrawer: React.FC<GitContextDrawerProps> = React.memo(({
  drawerRef,
  drawerOpen,
  resizing,
  drawerStyle,
  drawerTab,
  setDrawerTab,
  setDrawerOpen,
  activeProject,
  effectiveWorktreePath,
  diffFiles,
  diffCurrentBranch,
  stagedFilesCount,
  stagingBusy,
  loadingDiff,
  selectedDiffPath,
  diffComments,
  diffCommentCountsByPath,
  commitMsg,
  setCommitMsg,
  committing,
  suggestingCommit = false,
  commitFlashSeq = 0,
  worktrees,
  newWtTask,
  setNewWtTask,
  creatingWt,
  runningQa,
  qaOutput,
  setQaOutput,
  onRefreshProjectContext,
  onRefreshAll,
  onToggleStageAll,
  onToggleStageFile,
  onSelectDiffFile,
  onRevertDiffFile,
  onSendDiffCommentsToChat,
  onClearDiffComments,
  onSuggestCommitMsg,
  onGitCommit,
  onOpenMergeWorktree,
  onCreateWorktree,
  onRunQuickAction,
}) => {
  const { pick } = useI18n();
  const [commitFlashing, setCommitFlashing] = useState(false);

  useEffect(() => {
    if (!commitFlashSeq) return;
    setCommitFlashing(false);
    const raf = window.requestAnimationFrame(() => setCommitFlashing(true));
    const timer = window.setTimeout(() => setCommitFlashing(false), 950);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [commitFlashSeq]);

  if (!drawerOpen) {
    return (
      <aside
        ref={drawerRef}
        className={`ade-drawer closed ${resizing ? "is-resizing" : ""}`}
        aria-hidden="true"
      />
    );
  }

  const showDiffTab = Boolean(activeProject?.is_git) || diffFiles.length > 0;
  const showActionsTab =
    drawerTab === "actions" ||
    Boolean(qaOutput) ||
    (activeProject?.quick_actions?.length ?? 0) > 0 ||
    !showDiffTab;

  return (
    <aside
      ref={drawerRef}
      className={`ade-drawer ${drawerOpen ? "open" : "closed"} ${resizing ? "is-resizing" : ""}`}
      style={drawerStyle}
      aria-hidden={!drawerOpen}
    >
      <div className="ade-drawer-inner">
        <div className="ade-drawer-head">
          <div className="ade-drawer-tabs">
            {showDiffTab && (
              <button
                type="button"
                className={`ade-drawer-tab ${drawerTab === "diff" ? "active" : ""}`}
                onClick={() => setDrawerTab("diff")}
              >
                <FileDiff size={13} />
                <span>{pick("变更", "Changes")}</span>
                {diffFiles.length > 0 && <span className="ade-nav-count">{diffFiles.length}</span>}
              </button>
            )}
            {showActionsTab && (
              <button
                type="button"
                className={`ade-drawer-tab ${drawerTab === "actions" ? "active" : ""}`}
                onClick={() => setDrawerTab("actions")}
              >
                <Terminal size={13} />
                <span>{pick("输出", "Output")}</span>
              </button>
            )}
          </div>
          <button
            type="button"
            className="ade-icon-btn sm"
            title={pick("关闭侧边抽屉", "Close drawer")}
            onClick={() => setDrawerOpen(false)}
          >
            <X size={14} />
          </button>
        </div>

        <div className="ade-drawer-body">
          {drawerTab === "diff" && (
            <div className="ade-drawer-stack">
              <div className="ade-drawer-sec-head">
                <div className="ade-drawer-sec-title">
                  <span>{pick("Git 变更", "Git Changes")}</span>
                  <span className="ade-drawer-sec-count mono">{diffFiles.length}</span>
                </div>
                <div className="ade-drawer-sec-actions">
                  {activeProject?.is_git && diffFiles.length > 0 && stagedFilesCount === 0 && (
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      disabled={stagingBusy}
                      title={pick("暂存全部变更文件", "Stage all changed files")}
                      onClick={() => onToggleStageAll(true)}
                    >
                      <Plus size={11} />
                      <span>{pick("全部暂存", "Stage All")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    disabled={loadingDiff}
                    onClick={onRefreshProjectContext}
                  >
                    <RefreshCw size={11} className={loadingDiff ? "spin" : ""} />
                    <span>{pick("刷新", "Refresh")}</span>
                  </button>
                </div>
              </div>

              {diffComments.length > 0 && (
                <div className="ade-drawer-comment-pill" data-testid="drawer-comment-queue-bar">
                  <MessageSquare size={12} style={{ color: "var(--accent)", flexShrink: 0 }} />
                  <span>待发批注 {diffComments.length} 条</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    style={{ marginLeft: "auto" }}
                    onClick={() => onSendDiffCommentsToChat(diffComments)}
                  >
                    注入对话
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={onClearDiffComments}
                  >
                    清空
                  </button>
                </div>
              )}

              {diffFiles.length === 0 ? (
                <div className="ade-diff-empty-nav">
                  当前工作区干净，暂无未提交变更。
                </div>
              ) : (
                <VirtualizedDiffNavList
                  files={diffFiles}
                  selectedPath={selectedDiffPath}
                  onSelect={onSelectDiffFile}
                  onRevert={onRevertDiffFile}
                  onToggleStage={activeProject?.is_git ? onToggleStageFile : undefined}
                  onToggleStageAll={activeProject?.is_git ? onToggleStageAll : undefined}
                  stagingBusy={stagingBusy}
                  commentCountsByPath={diffCommentCountsByPath}
                />
              )}

              {/* Compact Git Commit Bar */}
              {activeProject?.is_git && diffFiles.length > 0 && (() => {
                const hasDraft = Boolean(commitMsg.trim());
                const suggestLabel = suggestingCommit
                  ? hasDraft
                    ? "正在通过 AI 润色 Commit 说明…"
                    : "正在通过 AI 生成 Commit 说明…"
                  : hasDraft
                    ? "AI 结合改动润色当前 Commit 说明"
                    : "AI 根据改动生成 Commit 说明";
                return (
                <div className="ade-git-commit-bar" data-testid="drawer-git-commit-bar">
                  <div className="ade-git-commit-input-row">
                    <input
                      type="text"
                      className={`input ade-git-commit-input ${commitFlashing ? "is-ai-flashed" : ""}`}
                      style={{ height: 28, fontSize: 12, flex: 1, minWidth: 0 }}
                      data-testid="drawer-git-commit-input"
                      disabled={suggestingCommit || committing}
                      placeholder={
                        stagedFilesCount > 0
                          ? pick(`提交 ${stagedFilesCount} 个已暂存文件…`, `Commit ${stagedFilesCount} staged files…`)
                          : pick(`输入 Commit 说明（将自动暂存 ${diffFiles.length} 个文件）…`, `Commit message (auto-stages ${diffFiles.length} files)…`)
                      }
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          onGitCommit();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={`ade-icon-btn sm ${suggestingCommit ? "active" : ""}`}
                      data-testid="git-suggest-commit-btn"
                      title={suggestLabel}
                      aria-label={suggestLabel}
                      aria-busy={suggestingCommit}
                      disabled={suggestingCommit || committing}
                      onClick={onSuggestCommitMsg}
                    >
                      {suggestingCommit ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                    </button>
                  </div>
                  <div className="ade-git-commit-foot">
                    <span className="ade-git-commit-branch mono" title={effectiveWorktreePath || activeProject.path}>
                      <GitBranch size={11} />
                      <span>{diffCurrentBranch || activeProject.default_branch || "main"}</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      data-testid="drawer-git-commit-btn"
                      disabled={committing || suggestingCommit || !commitMsg.trim()}
                      onClick={onGitCommit}
                    >
                      {committing ? <Loader2 size={11} className="spin" /> : <GitCommitHorizontal size={12} />}
                      <span>{committing ? pick("提交中…", "Committing…") : pick("提交", "Commit")}</span>
                    </button>
                  </div>
                </div>
                );
              })()}

              {/* Active Worktree Quick Merge Banner */}
              {activeProject?.is_git &&
                effectiveWorktreePath &&
                effectiveWorktreePath.replace(/\\/g, "/").includes("/runs/worktrees/") && (
                  <div className="ade-wt-active-merge-card" data-testid="active-worktree-merge-card">
                    <div className="ade-wt-active-merge-meta">
                      <GitMerge size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <span className="mono" title={effectiveWorktreePath}>
                        当前会话位于 Worktree ({diffCurrentBranch || effectiveWorktreePath.split("/").pop()})
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      data-testid="active-worktree-merge-btn"
                      onClick={() => onOpenMergeWorktree(effectiveWorktreePath)}
                    >
                      <GitMerge size={11} />
                      <span>合入 {activeProject.default_branch || "main"}</span>
                    </button>
                  </div>
                )}

              {/* Worktree Manager */}
              <div className="ade-drawer-divider" />
              <div className="ade-drawer-sec-head">
                <span>{pick(`Git Worktrees（${worktrees.length}）`, `Git Worktrees (${worktrees.length})`)}</span>
              </div>
              <div className="ade-wt-list">
                {worktrees.map((w) => {
                  const normPath = w.path.replace(/\\/g, "/");
                  const isManagedWt = normPath.includes("/runs/worktrees/");
                  const isCurrentWt =
                    Boolean(effectiveWorktreePath) &&
                    effectiveWorktreePath!.replace(/\\/g, "/") === normPath;
                  return (
                    <div key={w.path} className={`ade-wt-row mono ${isCurrentWt ? "is-current" : ""}`}>
                      <GitBranch size={11} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <span className="ade-wt-branch" title={w.branch || "detached"}>
                        {w.branch || "detached"}
                      </span>
                      <span className="ade-wt-path" title={w.path}>
                        {normPath.split("/").slice(-2).join("/")}
                      </span>
                      {isManagedWt && activeProject?.is_git && (
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary ade-wt-merge-inline-btn"
                          data-testid={`wt-merge-btn-${w.branch || "wt"}`}
                          title={`安全预检并合入到 ${activeProject.default_branch || "main"}`}
                          onClick={() => onOpenMergeWorktree(w.path)}
                        >
                          <GitMerge size={10} />
                          <span>合入</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              {activeProject?.is_git && (
                <div className="ade-wt-create">
                  <input
                    className="input"
                    style={{ height: 28, fontSize: 12 }}
                    placeholder={pick("新分支任务名（如 fix-spi-clk）", "New branch task (e.g. feat-auth)")}
                    value={newWtTask}
                    onChange={(e) => setNewWtTask(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") onCreateWorktree();
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={creatingWt || !newWtTask.trim()}
                    onClick={onCreateWorktree}
                  >
                    <Plus size={12} />
                    <span>{pick("创建", "Create")}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {drawerTab === "actions" && (
            <div className="ade-drawer-stack">
              <div className="ade-drawer-sec-head">
                <span>项目快捷动作 · {activeProject?.name || "-"}</span>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={onRefreshAll}
                >
                  <RefreshCw size={11} />
                </button>
              </div>
              {(activeProject?.quick_actions || []).length === 0 ? (
                <div className="ade-drawer-empty">
                  该项目暂未配置快捷命令。可在 <code>registry/projects.json</code> 或{" "}
                  <code>registry/local.overrides.json</code> 中添加 <code>quick_actions</code>。
                </div>
              ) : (
                <div className="ade-qa-list">
                  {(activeProject?.quick_actions || []).map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      className="ade-qa-item"
                      disabled={runningQa !== null}
                      onClick={() => onRunQuickAction(act.id, act.label)}
                    >
                      <div className="ade-qa-top">
                        <Terminal size={13} style={{ color: "var(--accent)" }} />
                        <span style={{ fontWeight: 600 }}>{act.label}</span>
                        {runningQa === act.id && (
                          <Loader2 size={12} className="spin" style={{ marginLeft: "auto" }} />
                        )}
                      </div>
                      <div className="ade-qa-cmd mono">{act.command}</div>
                    </button>
                  ))}
                </div>
              )}

              {qaOutput && (
                <div className="ade-qa-console">
                  <div className="ade-qa-console-head">
                    <span className={`dot ${qaOutput.ok ? "online" : "error"}`} />
                    <span>{qaOutput.label}</span>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      style={{ marginLeft: "auto" }}
                      onClick={() => setQaOutput(null)}
                    >
                      清空
                    </button>
                  </div>
                  <pre className="mono">{qaOutput.text}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
});
