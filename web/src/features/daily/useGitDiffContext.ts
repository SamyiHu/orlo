import React, { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api/client";
import type { ContextChip } from "../../components/AgentComposer";
import type { DiffFileDetail } from "../../components/DiffReviewPane";
import type { ProjectInfo } from "../../types";
import { formatDiffCommentsMarkdown, type DiffInlineComment } from "../../utils/diffComments";

export interface DiffFileEntry {
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  staged?: boolean;
  unstaged?: boolean;
  language: string;
  additions: number;
  deletions: number;
  is_binary: boolean;
  is_lockfile: boolean;
  file_size: number;
}

export interface QaOutputState {
  label: string;
  ok: boolean;
  text: string;
}

export interface UseGitDiffContextParams {
  activeProject: ProjectInfo | null;
  effectiveWorktreePath?: string;
  providerId?: string;
  drawerOpen: boolean;
  drawerTab: "diff" | "actions";
  setDrawerOpen: (open: boolean) => void;
  setDrawerTab: (tab: "diff" | "actions") => void;
  setComposerDraft: React.Dispatch<React.SetStateAction<string>>;
  setComposerDraftChips: React.Dispatch<React.SetStateAction<ContextChip[]>>;
  onBeforeOpenDiff: () => void;
  showToast: (
    msg: string,
    tone?: "ok" | "error" | "info",
    opts?: { actionLabel?: string; onAction?: () => void }
  ) => void;
}

export function useGitDiffContext({
  activeProject,
  effectiveWorktreePath,
  providerId,
  drawerOpen,
  drawerTab,
  setDrawerOpen,
  setDrawerTab,
  setComposerDraft,
  setComposerDraftChips,
  onBeforeOpenDiff,
  showToast,
}: UseGitDiffContextParams) {
  const [worktrees, setWorktrees] = useState<Array<{ path: string; branch?: string }>>([]);
  const [diffFiles, setDiffFiles] = useState<DiffFileEntry[]>([]);
  const [diffCurrentBranch, setDiffCurrentBranch] = useState<string>("");
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [activeDiffDetail, setActiveDiffDetail] = useState<DiffFileDetail | null>(null);
  const [loadingFileDiff, setLoadingFileDiff] = useState(false);
  const [diffLayoutMode, setDiffLayoutMode] = useState<"split" | "full">("split");

  const [diffComments, setDiffComments] = useState<DiffInlineComment[]>([]);
  const [stagingBusy, setStagingBusy] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [committing, setCommitting] = useState(false);
  const [suggestingCommit, setSuggestingCommit] = useState(false);
  const [commitFlashSeq, setCommitFlashSeq] = useState(0);
  const [mergeTargetWtPath, setMergeTargetWtPath] = useState<string | null>(null);

  const [newWtTask, setNewWtTask] = useState("");
  const [creatingWt, setCreatingWt] = useState(false);
  const [qaOutput, setQaOutput] = useState<QaOutputState | null>(null);
  const [runningQa, setRunningQa] = useState<string | null>(null);

  const openDiffFile = useCallback(
    async (relPath: string) => {
      if (!activeProject?.id) return;
      onBeforeOpenDiff();
      setSelectedDiffPath(relPath);
      setLoadingFileDiff(true);
      try {
        const detailRes = await api.getProjectDiffFile(
          activeProject.id,
          relPath,
          effectiveWorktreePath
        );
        setActiveDiffDetail(detailRes);
      } catch (err: any) {
        showToast(err?.message || `加载 ${relPath} Diff 失败`, "error");
      } finally {
        setLoadingFileDiff(false);
      }
    },
    [activeProject?.id, effectiveWorktreePath, onBeforeOpenDiff, showToast]
  );

  const refreshProjectContext = useCallback(async () => {
    if (!activeProject?.id || !activeProject.is_git) {
      setWorktrees([]);
      setDiffFiles([]);
      setDiffCurrentBranch("");
      return;
    }
    setLoadingDiff(true);
    try {
      const [wtRes, fRes] = await Promise.all([
        api.listWorktrees(activeProject.id),
        api.listProjectDiffFiles(activeProject.id, effectiveWorktreePath),
      ]);
      setWorktrees(wtRes.worktrees || []);
      setDiffFiles(fRes.files || []);
      setDiffCurrentBranch(fRes.branch || "");
    } catch {
      setWorktrees([]);
      setDiffFiles([]);
      setDiffCurrentBranch("");
    } finally {
      setLoadingDiff(false);
    }
  }, [activeProject?.id, activeProject?.is_git, effectiveWorktreePath]);

  useEffect(() => {
    void refreshProjectContext();
  }, [refreshProjectContext]);

  // Automatically switch to actions (if quick_actions/qaOutput exist) or close the Git diff drawer when switching onto a non-Git folder
  useEffect(() => {
    if (drawerOpen && drawerTab === "diff" && !activeProject?.is_git && diffFiles.length === 0) {
      if ((activeProject?.quick_actions?.length ?? 0) > 0 || Boolean(qaOutput)) {
        setDrawerTab("actions");
      } else {
        setDrawerOpen(false);
      }
    }
  }, [
    activeProject?.is_git,
    activeProject?.quick_actions?.length,
    diffFiles.length,
    drawerOpen,
    drawerTab,
    qaOutput,
    setDrawerOpen,
    setDrawerTab,
  ]);

  const diffCommentCountsByPath = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of diffComments) {
      map[c.path] = (map[c.path] || 0) + 1;
    }
    return map;
  }, [diffComments]);

  const stagedFilesCount = useMemo(
    () => diffFiles.filter((f) => Boolean(f.staged)).length,
    [diffFiles]
  );

  const handleAddDiffComment = useCallback(
    (item: Omit<DiffInlineComment, "id">) => {
      const id = `dc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      setDiffComments((prev) => [...prev, { ...item, id }]);
      showToast(
        `已添加批注：${item.path} (L${item.startLine === item.endLine ? item.startLine : `${item.startLine}-${item.endLine}`})`,
        "ok"
      );
    },
    [showToast]
  );

  const handleRemoveDiffComment = useCallback(
    (id: string) => {
      const idx = diffComments.findIndex((c) => c.id === id);
      if (idx === -1) return;
      const snap = diffComments[idx];
      setDiffComments((prev) => prev.filter((c) => c.id !== id));
      showToast(`已移除批注：${snap.path}`, "info", {
        actionLabel: "撤回",
        onAction: () => {
          setDiffComments((cur) => {
            if (cur.some((c) => c.id === snap.id)) return cur;
            const next = [...cur];
            next.splice(Math.min(Math.max(0, idx), next.length), 0, snap);
            return next;
          });
          showToast("已撤回删除批注", "ok");
        },
      });
    },
    [diffComments, showToast]
  );

  const handleClearDiffComments = useCallback(() => {
    setDiffComments([]);
  }, []);

  const handleSendDiffCommentsToChat = useCallback(
    (items: DiffInlineComment[]) => {
      const md = formatDiffCommentsMarkdown(items);
      if (!md) return;
      setComposerDraft((prev) => (prev ? `${prev}\n\n${md}` : md));
      if (diffLayoutMode === "full") {
        setDiffLayoutMode("split");
      }
      const sentIds = new Set(items.map((i) => i.id));
      setDiffComments((prev) => prev.filter((c) => !sentIds.has(c.id)));
      showToast(`已将 ${items.length} 条行级批注注入对话输入框`, "ok");
    },
    [diffLayoutMode, setComposerDraft, showToast]
  );

  const handleToggleStageFile = useCallback(
    async (relPath: string, nextStaged: boolean) => {
      if (!activeProject?.id || stagingBusy) return;
      setStagingBusy(true);
      try {
        await api.gitStageFiles(activeProject.id, {
          paths: [relPath],
          unstage: !nextStaged,
          worktree_path: effectiveWorktreePath,
        });
        await refreshProjectContext();
      } catch (err: any) {
        showToast(err?.message || `${nextStaged ? "暂存" : "取消暂存"} ${relPath} 失败`, "error");
      } finally {
        setStagingBusy(false);
      }
    },
    [activeProject?.id, effectiveWorktreePath, refreshProjectContext, showToast, stagingBusy]
  );

  const handleToggleStageAll = useCallback(
    async (nextStaged: boolean) => {
      if (!activeProject?.id || stagingBusy || diffFiles.length === 0) return;
      setStagingBusy(true);
      try {
        await api.gitStageFiles(activeProject.id, {
          paths: [],
          unstage: !nextStaged,
          worktree_path: effectiveWorktreePath,
        });
        await refreshProjectContext();
      } catch (err: any) {
        showToast(err?.message || "批量切换暂存状态失败", "error");
      } finally {
        setStagingBusy(false);
      }
    },
    [
      activeProject?.id,
      diffFiles.length,
      effectiveWorktreePath,
      refreshProjectContext,
      showToast,
      stagingBusy,
    ]
  );

  const handleSuggestCommitMsg = useCallback(async () => {
    if (!activeProject?.id || suggestingCommit) return;
    const draft = commitMsg.trim();
    setSuggestingCommit(true);
    try {
      const res = await api.gitSuggestCommitMessage(activeProject.id, effectiveWorktreePath, {
        draft: draft || undefined,
        providerId,
      });
      if (res.message) {
        const prevDraft = commitMsg;
        setCommitMsg(res.message);
        setCommitFlashSeq((n) => n + 1);
        const undoOpts =
          res.message !== prevDraft
            ? {
                actionLabel: "撤回",
                onAction: () => setCommitMsg(prevDraft),
              }
            : undefined;
        if (res.source === "ai") {
          const isPolish = res.mode === "polish" || Boolean(draft);
          showToast(
            isPolish ? "已通过 AI 润色 Commit 说明" : "已根据改动 AI 生成 Commit 说明",
            "ok",
            undoOpts
          );
        } else {
          showToast("已按变更文件生成推荐 Commit 说明（规则兜底）", "info", undoOpts);
        }
      } else {
        showToast("当前暂无可汇总的变更文件", "info");
      }
    } catch (err: any) {
      showToast(err?.message || "生成提交说明失败", "error");
    } finally {
      setSuggestingCommit(false);
    }
  }, [
    activeProject?.id,
    commitMsg,
    effectiveWorktreePath,
    providerId,
    showToast,
    suggestingCommit,
  ]);

  const handleGitCommit = useCallback(async () => {
    if (!activeProject?.id || committing) return;
    const clean = commitMsg.trim();
    if (!clean) {
      showToast("请先输入 Commit 提交说明", "info");
      return;
    }
    setCommitting(true);
    try {
      const autoStageAll = stagedFilesCount === 0 && diffFiles.length > 0;
      const res = await api.gitCommit(activeProject.id, {
        message: clean,
        stage_all: autoStageAll,
        worktree_path: effectiveWorktreePath,
      });
      setCommitMsg("");
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
      showToast(
        `已提交 ${res.commit_hash} (${res.changed_files.length} 个文件)${res.branch ? ` · ${res.branch}` : ""}`,
        "ok"
      );
      await refreshProjectContext();
    } catch (err: any) {
      showToast(err?.message || "Git 提交失败", "error");
    } finally {
      setCommitting(false);
    }
  }, [
    activeProject?.id,
    commitMsg,
    committing,
    diffFiles.length,
    effectiveWorktreePath,
    refreshProjectContext,
    showToast,
    stagedFilesCount,
  ]);

  const handleRevertDiffFile = useCallback(
    async (relPath: string) => {
      if (!activeProject?.id) return;
      try {
        await api.revertProjectDiffFile(activeProject.id, relPath, effectiveWorktreePath);
        showToast(`已回滚文件：${relPath}`, "ok");
        if (selectedDiffPath === relPath) {
          setSelectedDiffPath(null);
          setActiveDiffDetail(null);
        }
        await refreshProjectContext();
      } catch (err: any) {
        showToast(err?.message || `回滚 ${relPath} 失败`, "error");
      }
    },
    [activeProject?.id, effectiveWorktreePath, selectedDiffPath, refreshProjectContext, showToast]
  );

  const handleQuoteDiffToChat = useCallback(
    (fileDetail: DiffFileDetail) => {
      const rawName = fileDetail.path.replace(/\\/g, "/").split("/").pop() || fileDetail.path;
      const excerpt = (fileDetail.patch || "").slice(0, 1600).trim();
      const chipId = `code:diff:${fileDetail.path}`;
      const newChip: ContextChip = {
        id: chipId,
        kind: "code",
        label: `${rawName} · +${fileDetail.additions}/-${fileDetail.deletions}`,
        value: fileDetail.path,
        path: fileDetail.path,
        lineRange: `+${fileDetail.additions}/-${fileDetail.deletions}`,
        language: "diff",
        snippet: excerpt,
      };
      setComposerDraftChips((prev) =>
        prev.some((c) => c.id === chipId)
          ? prev.map((c) => (c.id === chipId ? newChip : c))
          : [...prev, newChip]
      );
      if (diffLayoutMode === "full") {
        setDiffLayoutMode("split");
      }
      showToast(`已添加 Diff 引用片段：${rawName}`, "ok");
    },
    [diffLayoutMode, setComposerDraftChips, showToast]
  );

  const handleToggleDiffLayout = useCallback(() => {
    setDiffLayoutMode((m) => (m === "split" ? "full" : "split"));
  }, []);

  const handleRefreshActiveDiff = useCallback(() => {
    if (selectedDiffPath) void openDiffFile(selectedDiffPath);
  }, [selectedDiffPath, openDiffFile]);

  const handleSelectDiffNav = useCallback(
    (relPath: string) => {
      void openDiffFile(relPath);
    },
    [openDiffFile]
  );

  const handleRevertDiffNav = useCallback(
    (relPath: string) => {
      void handleRevertDiffFile(relPath);
    },
    [handleRevertDiffFile]
  );

  const handleRunQuickAction = useCallback(
    async (actionId: string, label: string) => {
      if (!activeProject?.id) return;
      setRunningQa(actionId);
      setDrawerTab("actions");
      try {
        const res = await api.runQuickAction(activeProject.id, actionId, effectiveWorktreePath);
        setQaOutput({
          label,
          ok: Boolean(res.ok),
          text: `$ ${res.command}  [exit=${res.exit_code}, ${res.duration_ms}ms]\n${res.stdout || ""}${res.stderr ? "\n--- STDERR ---\n" + res.stderr : ""}`,
        });
        showToast(
          res.ok ? `${label} 完成` : `${label} 退出码 ${res.exit_code}`,
          res.ok ? "ok" : "error"
        );
      } catch (err: any) {
        setQaOutput({ label, ok: false, text: err?.message || "执行失败" });
        showToast(err?.message || "执行失败", "error");
      } finally {
        setRunningQa(null);
      }
    },
    [activeProject?.id, effectiveWorktreePath, setDrawerTab, showToast]
  );

  const handleCreateWorktree = useCallback(async () => {
    if (!activeProject?.id || !newWtTask.trim()) return;
    setCreatingWt(true);
    try {
      const res = await api.createWorktree(activeProject.id, newWtTask.trim());
      setNewWtTask("");
      showToast(`已创建 Worktree：${res.branch}`, "ok");
      await refreshProjectContext();
    } catch (err: any) {
      showToast(err?.message || "创建 Worktree 失败", "error");
    } finally {
      setCreatingWt(false);
    }
  }, [activeProject?.id, newWtTask, refreshProjectContext, showToast]);

  return {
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
    setDiffLayoutMode,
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
    openDiffFile,
    refreshProjectContext,
    handleAddDiffComment,
    handleRemoveDiffComment,
    handleClearDiffComments,
    handleSendDiffCommentsToChat,
    handleToggleStageFile,
    handleToggleStageAll,
    handleSuggestCommitMsg,
    handleGitCommit,
    handleRevertDiffFile,
    handleQuoteDiffToChat,
    handleToggleDiffLayout,
    handleRefreshActiveDiff,
    handleSelectDiffNav,
    handleRevertDiffNav,
    handleRunQuickAction,
    handleCreateWorktree,
  };
}
