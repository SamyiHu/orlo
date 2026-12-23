import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  GitMerge,
  Loader2,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { SelectPopover } from "./SelectPopover";

export type MergeStrategy = "merge" | "squash" | "ff-only";

export interface WorktreeMergeProbeResult {
  can_merge: boolean;
  strategy: string;
  source_branch: string;
  target_branch: string;
  ahead_commits: number;
  changed_files: string[];
  can_ff?: boolean;
  has_conflicts?: boolean;
  conflict_files?: string[];
  worktree_dirty_files?: string[];
  target_dirty_files?: string[];
  blockers?: string[];
}

interface WorktreeMergeModalProps {
  open: boolean;
  projectId: string;
  worktreePath: string;
  defaultTargetBranch?: string;
  onClose: () => void;
  onMerged: (res: {
    source_branch: string;
    target_branch: string;
    commit_hash?: string;
    removed_worktree?: boolean;
    cleanup_warning?: string | null;
  }) => void;
}

const STRATEGY_OPTIONS: Array<{ value: MergeStrategy; label: string; description: string }> = [
  { value: "squash", label: "压缩合并 (Squash)", description: "将分支改动整理为单条提交合入主分支" },
  { value: "merge", label: "常规合并 (Merge)", description: "保留完整提交历史并生成合并提交" },
  { value: "ff-only", label: "仅快进 (FF-Only)", description: "仅当主分支无新提交时线性快进" },
];

export const WorktreeMergeModal: React.FC<WorktreeMergeModalProps> = ({
  open,
  projectId,
  worktreePath,
  defaultTargetBranch,
  onClose,
  onMerged,
}) => {
  const [strategy, setStrategy] = useState<MergeStrategy>("squash");
  const [commitMessage, setCommitMessage] = useState("");
  const [removeWorktree, setRemoveWorktree] = useState(true);
  const [probing, setProbing] = useState(false);
  const [merging, setMerging] = useState(false);
  const [probe, setProbe] = useState<WorktreeMergeProbeResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const runProbe = useCallback(
    async (strat: MergeStrategy) => {
      if (!projectId || !worktreePath) return;
      setProbing(true);
      setErrorText(null);
      try {
        const res = await api.gitMergeWorktree(projectId, {
          worktree_path: worktreePath,
          target_branch: defaultTargetBranch,
          strategy: strat,
          dry_run: true,
        });
        setProbe(res);
      } catch (err: any) {
        setProbe(null);
        setErrorText(err?.message || "合入预检失败");
      } finally {
        setProbing(false);
      }
    },
    [projectId, worktreePath, defaultTargetBranch]
  );

  useEffect(() => {
    if (!open) return;
    setCommitMessage("");
    void runProbe(strategy);
  }, [open, strategy, runProbe]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Respect open SelectPopover menus per DESIGN_SYSTEM.md
        if (document.querySelector(".sp-popover")) return;
        e.preventDefault();
        if (!merging) onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, merging, onClose]);

  if (!open) return null;

  const handleConfirmMerge = async () => {
    if (merging || !probe?.can_merge) return;
    setMerging(true);
    setErrorText(null);
    try {
      const res = await api.gitMergeWorktree(projectId, {
        worktree_path: worktreePath,
        target_branch: probe.target_branch || defaultTargetBranch,
        strategy,
        commit_message: commitMessage.trim() || undefined,
        dry_run: false,
        remove_worktree: removeWorktree,
      });
      onMerged({
        source_branch: res.source_branch,
        target_branch: res.target_branch,
        commit_hash: res.commit_hash,
        removed_worktree: res.removed_worktree,
        cleanup_warning: res.cleanup_warning,
      });
      onClose();
    } catch (err: any) {
      setErrorText(err?.message || "合入执行失败（主分支已保持干净）");
      void runProbe(strategy);
    } finally {
      setMerging(false);
    }
  };

  const blockers = probe?.blockers || [];
  const conflictFiles = probe?.conflict_files || [];
  const changedFiles = probe?.changed_files || [];

  return createPortal(
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={() => {
        if (!merging) onClose();
      }}
    >
      <div
        className="modal-card ade-wt-merge-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Worktree 安全合入确认"
        data-testid="worktree-merge-modal"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title">
            <GitMerge size={16} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <span>合入 Worktree 分支</span>
          </div>
          <button
            type="button"
            className="ade-icon-btn sm"
            title="关闭"
            disabled={merging}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>

        <div className="modal-body ade-wt-merge-body">
          {/* Branch Arrow Summary */}
          <div className="ade-wt-merge-route mono">
            <span className="ade-wt-branch-pill">
              <GitBranch size={11} />
              <span>{probe?.source_branch || worktreePath.split("/").pop() || "worktree"}</span>
            </span>
            <span className="ade-wt-merge-arrow">→</span>
            <span className="ade-wt-branch-pill is-target">
              <GitBranch size={11} />
              <span>{probe?.target_branch || defaultTargetBranch || "main"}</span>
            </span>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              style={{ marginLeft: "auto" }}
              disabled={probing || merging}
              onClick={() => void runProbe(strategy)}
              title="重新执行无副作用冲突预检"
            >
              <RefreshCw size={11} className={probing ? "spin" : ""} />
              <span>重检</span>
            </button>
          </div>

          {/* KPI Strip */}
          {probing && !probe ? (
            <div className="ade-wt-merge-loading">
              <Loader2 size={14} className="spin" />
              <span>正在执行 Dry-Run 冲突预检...</span>
            </div>
          ) : probe ? (
            <div className="ade-wt-merge-kpis">
              <div className="ade-wt-kpi">
                <span className="ade-wt-kpi-label">领先提交</span>
                <strong className="mono">{probe.ahead_commits}</strong>
              </div>
              <div className="ade-wt-kpi">
                <span className="ade-wt-kpi-label">变更文件</span>
                <strong className="mono">{changedFiles.length}</strong>
              </div>
              <div className={`ade-wt-kpi ${probe.can_merge ? "is-ok" : "is-warn"}`}>
                <span className="ade-wt-kpi-label">冲突预检</span>
                <span className="ade-wt-kpi-status">
                  {probe.can_merge ? (
                    <>
                      <CheckCircle2 size={13} />
                      <span>可安全合入</span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle size={13} />
                      <span>{probe.has_conflicts ? `${conflictFiles.length} 冲突` : "需先处理"}</span>
                    </>
                  )}
                </span>
              </div>
            </div>
          ) : null}

          {/* Strategy Picker (SelectPopover — Zero native <select>) */}
          <div className="ade-wt-merge-field">
            <label className="ade-wt-merge-label">合并策略</label>
            <SelectPopover
              size="md"
              minMenuWidth={280}
              testId="worktree-merge-strategy-select"
              value={strategy}
              options={STRATEGY_OPTIONS}
              onChange={(val) => setStrategy(val as MergeStrategy)}
            />
          </div>

          {strategy !== "ff-only" && (
            <div className="ade-wt-merge-field">
              <label className="ade-wt-merge-label">合入提交说明（留空自动生成）</label>
              <input
                type="text"
                className="input"
                placeholder={
                  strategy === "squash"
                    ? `feat: squash merge ${probe?.source_branch || "wt"} into ${probe?.target_branch || "main"}`
                    : `Merge branch '${probe?.source_branch || "wt"}' into ${probe?.target_branch || "main"}`
                }
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
              />
            </div>
          )}

          <label className="ade-wt-merge-check">
            <input
              type="checkbox"
              checked={removeWorktree}
              onChange={(e) => setRemoveWorktree(e.target.checked)}
            />
            <span>
              <Trash2 size={12} style={{ verticalAlign: "-2px", marginRight: 4 }} />
              合入成功后自动清理该临时 Worktree 目录及 <code>wt/*</code> 分支
            </span>
          </label>

          {/* Changed files preview */}
          {changedFiles.length > 0 && (
            <div className="ade-wt-merge-files">
              <div className="ade-wt-merge-files-head">
                涉及变更文件（{changedFiles.length}）
              </div>
              <div className="ade-wt-merge-files-list mono">
                {changedFiles.slice(0, 12).map((f) => (
                  <div key={f} className="ade-wt-merge-file-row" title={f}>
                    {f}
                  </div>
                ))}
                {changedFiles.length > 12 && (
                  <div className="ade-wt-merge-file-more">
                    … 以及其余 {changedFiles.length - 12} 个文件
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Blockers / Conflicts */}
          {(blockers.length > 0 || errorText) && (
            <div className="ade-wt-merge-alert" role="alert">
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <div className="ade-wt-merge-alert-body">
                {errorText && <div>{errorText}</div>}
                {blockers.map((b, i) => (
                  <div key={i}>{b}</div>
                ))}
                {conflictFiles.length > 0 && (
                  <div className="ade-wt-merge-conflicts mono">
                    冲突文件：{conflictFiles.join("、")}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer ade-wt-merge-foot">
          <span className="ade-wt-merge-foot-note">仅操作本地分支，绝不自动 git push</span>
          <div style={{ display: "inline-flex", gap: 8, flexShrink: 0 }}>
            <button type="button" className="btn btn-sm btn-ghost" disabled={merging} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              data-testid="worktree-merge-confirm-btn"
              disabled={probing || merging || !probe?.can_merge}
              onClick={() => void handleConfirmMerge()}
            >
              {merging ? <Loader2 size={13} className="spin" /> : <GitMerge size={13} />}
              <span>{merging ? "正在合入..." : `合入到 ${probe?.target_branch || defaultTargetBranch || "main"}`}</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
