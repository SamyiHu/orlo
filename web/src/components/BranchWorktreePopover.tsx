import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Folder,
  GitBranch,
  GitFork,
  Loader2,
  Plus,
  Search,
  X,
} from "lucide-react";
import { api } from "../api/client";
import type { ProjectInfo } from "../types";

export interface BranchItem {
  name: string;
  current: boolean;
  short_sha: string;
  worktree_path?: string | null;
}

export interface WorktreeEntry {
  path: string;
  branch?: string;
  head?: string;
  is_primary?: boolean;
}

export interface BranchWorktreePopoverProps {
  activeProject: ProjectInfo;
  activeThreadId: string | null;
  activeWorktreePath?: string | null;
  currentBranch?: string;
  turning: boolean;
  useWorktreeForNew: boolean;
  setUseWorktreeForNew: (v: boolean) => void;
  onBranchChanged: () => void;
  onSwitchWorktree: (opts: {
    worktree_path?: string | null;
    create_worktree_task?: string;
  }) => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function normPathCmp(p?: string | null): string {
  return (p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function samePath(a?: string | null, b?: string | null): boolean {
  const na = normPathCmp(a);
  const nb = normPathCmp(b);
  return Boolean(na && nb && na === nb);
}

function pathTail(p?: string | null): string {
  const parts = (p || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || p || "";
}

export const BranchWorktreePopover: React.FC<BranchWorktreePopoverProps> = ({
  activeProject,
  activeThreadId,
  activeWorktreePath,
  currentBranch,
  turning,
  useWorktreeForNew,
  setUseWorktreeForNew,
  onBranchChanged,
  onSwitchWorktree,
  showToast,
}) => {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [liveBranch, setLiveBranch] = useState("");
  const [activePath, setActivePath] = useState("");
  const [primaryPath, setPrimaryPath] = useState("");
  const [branches, setBranches] = useState<BranchItem[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [creatingMode, setCreatingMode] = useState<"none" | "branch" | "worktree">("none");
  const [draftName, setDraftName] = useState("");
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 54, left: 16 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const createInputRef = useRef<HTMLInputElement | null>(null);

  const updatePosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(304, Math.max(240, window.innerWidth - 24));
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = Math.min(window.innerHeight - 60, rect.bottom + 6);
    setCoords({ top, left });
  }, []);

  const loadGitData = useCallback(async () => {
    if (!activeProject?.id || !activeProject.is_git) return;
    setLoading(true);
    setErrorMsg("");
    try {
      const res = await api.listProjectBranches(
        activeProject.id,
        activeWorktreePath || undefined
      );
      setLiveBranch(res.current_branch || "");
      setActivePath(res.active_path || "");
      setPrimaryPath(res.primary_path || activeProject.path || "");
      setBranches(Array.isArray(res.branches) ? res.branches : []);
      setWorktrees(Array.isArray(res.worktrees) ? res.worktrees : []);
    } catch (err: any) {
      setErrorMsg(err?.message || "读取分支列表失败");
    } finally {
      setLoading(false);
    }
  }, [activeProject?.id, activeProject?.is_git, activeProject?.path, activeWorktreePath]);

  // Reset transient state when switching project or thread
  useEffect(() => {
    setOpen(false);
    setCreatingMode("none");
    setDraftName("");
    setSearchQuery("");
    setErrorMsg("");
    setLiveBranch("");
  }, [activeProject.id, activeThreadId, activeWorktreePath]);

  // Refresh data whenever popover opens
  useEffect(() => {
    if (!open) return;
    void loadGitData();
  }, [open, loadGitData]);

  // Promote popover to browser native Top Layer so header overflow:hidden never clips it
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
        // graceful fallback to position: fixed + high z-index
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

  // Focus inline input when toggling create mode
  useEffect(() => {
    if (creatingMode !== "none") {
      const raf = window.requestAnimationFrame(() => createInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [creatingMode]);

  // Outside-click & Escape dismiss
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (creatingMode !== "none") {
          setCreatingMode("none");
          setDraftName("");
        } else {
          setOpen(false);
        }
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, creatingMode]);

  const linkedWorktrees = useMemo(
    () => worktrees.filter((w) => !w.is_primary && !samePath(w.path, primaryPath || activeProject.path)),
    [worktrees, primaryPath, activeProject.path]
  );

  const primaryWorktree = useMemo(
    () => worktrees.find((w) => w.is_primary || samePath(w.path, primaryPath || activeProject.path)),
    [worktrees, primaryPath, activeProject.path]
  );

  const filteredBranches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, searchQuery]);

  const effectiveActivePath = activePath || activeWorktreePath || activeProject.path;
  const isInLinkedWorktree = Boolean(activeWorktreePath);
  const resolvedBranch =
    currentBranch ||
    liveBranch ||
    (isInLinkedWorktree ? `wt/${pathTail(activeWorktreePath)}` : activeProject.default_branch || "main");
  const showWtChipOnTrigger =
    (isInLinkedWorktree && !resolvedBranch.startsWith("wt/")) ||
    (!activeThreadId && useWorktreeForNew);
  const triggerWtChipText = !activeThreadId && useWorktreeForNew ? "新WT" : "WT";

  const isMutating = Boolean(busyAction);
  const actionsDisabled = turning || isMutating;

  const handleCheckout = async (branchName: string, create = false) => {
    if (actionsDisabled) return;
    const target = branchName.trim();
    if (!target) return;
    setBusyAction(create ? `create-branch:${target}` : `checkout:${target}`);
    setErrorMsg("");
    try {
      await api.checkoutProjectBranch(activeProject.id, {
        branch: target,
        create,
        worktree_path: activeWorktreePath || undefined,
      });
      setLiveBranch(target);
      setCreatingMode("none");
      setDraftName("");
      onBranchChanged();
      showToast(create ? `已新建并切换至分支：${target}` : `已切换分支：${target}`, "ok");
      setOpen(false);
    } catch (err: any) {
      const msg = err?.message || `切换分支 ${target} 失败`;
      setErrorMsg(msg);
      showToast(msg, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleWorktreeSwitch = async (opts: {
    worktree_path?: string | null;
    create_worktree_task?: string;
  }) => {
    if (actionsDisabled) return;
    setBusyAction(opts.create_worktree_task ? "create-wt" : `wt:${opts.worktree_path || "main"}`);
    setErrorMsg("");
    try {
      await onSwitchWorktree(opts);
      setCreatingMode("none");
      setDraftName("");
      setOpen(false);
    } catch (err: any) {
      const msg = err?.message || "切换 Worktree 失败";
      setErrorMsg(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const val = draftName.trim();
    if (!val || actionsDisabled) return;
    if (creatingMode === "branch") {
      void handleCheckout(val, true);
    } else if (creatingMode === "worktree") {
      void handleWorktreeSwitch({ create_worktree_task: val });
    }
  };

  const popoverEl = open ? (
    <div
      ref={popoverRef}
      popover="manual"
      className="ade-branch-popover"
      role="dialog"
      aria-label="切换分支与 Worktree"
      data-testid="branch-worktree-popover"
      style={{ top: coords.top, left: coords.left }}
    >
          {turning && (
            <div className="ade-branch-banner is-info">
              <span>AI 正在生成回复，完成后可切换分支或 Worktree</span>
            </div>
          )}

          {errorMsg && (
            <div className="ade-branch-banner is-error" role="alert">
              <AlertCircle size={12.5} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Section 1: Worktree / Workspace Mode */}
          <div className="ade-branch-section">
            <div className="ade-branch-section-head">
              <span>工作区 · Worktree</span>
              {activeThreadId && (
                <button
                  type="button"
                  className="ade-branch-head-action"
                  data-testid="branch-popover-new-wt-btn"
                  disabled={actionsDisabled}
                  onClick={() => {
                    setErrorMsg("");
                    setDraftName("");
                    setCreatingMode((m) => (m === "worktree" ? "none" : "worktree"));
                  }}
                >
                  <Plus size={11} />
                  <span>新建 Worktree</span>
                </button>
              )}
            </div>

            {creatingMode === "worktree" && activeThreadId && (
              <form className="ade-branch-create-form" onSubmit={handleSubmitCreate}>
                <input
                  ref={createInputRef}
                  type="text"
                  className="ade-branch-create-input mono"
                  data-testid="branch-popover-wt-input"
                  placeholder="输入任务名，如 fix-header…"
                  value={draftName}
                  disabled={actionsDisabled}
                  onChange={(e) => setDraftName(e.target.value)}
                />
                <button
                  type="submit"
                  className="ade-branch-create-submit"
                  data-testid="branch-popover-wt-submit"
                  disabled={actionsDisabled || !draftName.trim()}
                >
                  {busyAction === "create-wt" ? <Loader2 size={11.5} className="spin" /> : "切出"}
                </button>
                <button
                  type="button"
                  className="ade-branch-create-cancel"
                  aria-label="取消新建 Worktree"
                  onClick={() => {
                    setCreatingMode("none");
                    setDraftName("");
                  }}
                >
                  <X size={12} />
                </button>
              </form>
            )}

            <div className="ade-branch-list">
              {activeThreadId ? (
                <>
                  <button
                    type="button"
                    className={`ade-branch-row ${!isInLinkedWorktree ? "active" : ""}`}
                    data-testid="branch-popover-wt-primary"
                    disabled={actionsDisabled || !isInLinkedWorktree}
                    onClick={() => void handleWorktreeSwitch({ worktree_path: null })}
                  >
                    <Folder size={12.5} className="ade-branch-row-ico" />
                    <span className="ade-branch-row-main">
                      <span className="ade-branch-row-title">项目主目录</span>
                      {primaryWorktree?.branch && (
                        <span className="ade-branch-row-sub mono">{primaryWorktree.branch}</span>
                      )}
                    </span>
                    <span className="ade-branch-row-right">
                      {busyAction === "wt:main" ? (
                        <Loader2 size={12} className="spin" />
                      ) : !isInLinkedWorktree ? (
                        <Check size={12.5} className="ade-branch-check" />
                      ) : null}
                    </span>
                  </button>

                  {linkedWorktrees.map((wt) => {
                    const isCur = samePath(wt.path, activeWorktreePath);
                    const wtLabel = wt.branch || `wt/${pathTail(wt.path)}`;
                    return (
                      <button
                        key={wt.path}
                        type="button"
                        className={`ade-branch-row ${isCur ? "active" : ""}`}
                        data-testid={`branch-popover-wt-item`}
                        disabled={actionsDisabled || isCur}
                        title={wt.path}
                        onClick={() => void handleWorktreeSwitch({ worktree_path: wt.path })}
                      >
                        <GitFork size={12.5} className="ade-branch-row-ico is-wt" />
                        <span className="ade-branch-row-main">
                          <span className="ade-branch-row-title mono">{wtLabel}</span>
                          <span className="ade-branch-row-sub mono">{pathTail(wt.path)}</span>
                        </span>
                        <span className="ade-branch-row-right">
                          {busyAction === `wt:${wt.path}` ? (
                            <Loader2 size={12} className="spin" />
                          ) : isCur ? (
                            <Check size={12.5} className="ade-branch-check" />
                          ) : (
                            <span className="ade-branch-wt-badge">WT</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={`ade-branch-row ${!useWorktreeForNew ? "active" : ""}`}
                    data-testid="branch-popover-newchat-main"
                    onClick={() => {
                      setUseWorktreeForNew(false);
                      setOpen(false);
                    }}
                  >
                    <Folder size={12.5} className="ade-branch-row-ico" />
                    <span className="ade-branch-row-main">
                      <span className="ade-branch-row-title">当前主目录工作</span>
                      <span className="ade-branch-row-sub">直接在当前分支读写代码</span>
                    </span>
                    <span className="ade-branch-row-right">
                      {!useWorktreeForNew && <Check size={12.5} className="ade-branch-check" />}
                    </span>
                  </button>

                  <button
                    type="button"
                    className={`ade-branch-row ${useWorktreeForNew ? "active" : ""}`}
                    data-testid="branch-popover-newchat-wt"
                    onClick={() => {
                      setUseWorktreeForNew(true);
                      showToast("发送首条消息时将自动切出独立 Worktree", "info");
                      setOpen(false);
                    }}
                  >
                    <GitFork size={12.5} className="ade-branch-row-ico is-wt" />
                    <span className="ade-branch-row-main">
                      <span className="ade-branch-row-title">发消息时自动切出 Worktree</span>
                      <span className="ade-branch-row-sub">隔离分支开发，避免影响主目录</span>
                    </span>
                    <span className="ade-branch-row-right">
                      {useWorktreeForNew && <Check size={12.5} className="ade-branch-check" />}
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="ade-branch-divider" />

          {/* Section 2: Local Git Branches */}
          <div className="ade-branch-section">
            <div className="ade-branch-section-head">
              <span className="ade-branch-head-label">
                <span>本地分支</span>
                {loading ? (
                  <Loader2 size={11} className="spin" />
                ) : branches.length > 0 ? (
                  <span className="ade-branch-count mono">{branches.length}</span>
                ) : null}
              </span>
              <button
                type="button"
                className="ade-branch-head-action"
                data-testid="branch-popover-new-branch-btn"
                disabled={actionsDisabled}
                onClick={() => {
                  setErrorMsg("");
                  setDraftName("");
                  setCreatingMode((m) => (m === "branch" ? "none" : "branch"));
                }}
              >
                <Plus size={11} />
                <span>新建分支</span>
              </button>
            </div>

            {creatingMode === "branch" && (
              <form className="ade-branch-create-form" onSubmit={handleSubmitCreate}>
                <input
                  ref={createInputRef}
                  type="text"
                  className="ade-branch-create-input mono"
                  data-testid="branch-popover-branch-input"
                  placeholder="输入新分支名，如 feat/xxx…"
                  value={draftName}
                  disabled={actionsDisabled}
                  onChange={(e) => setDraftName(e.target.value)}
                />
                <button
                  type="submit"
                  className="ade-branch-create-submit"
                  data-testid="branch-popover-branch-submit"
                  disabled={actionsDisabled || !draftName.trim()}
                >
                  {busyAction?.startsWith("create-branch:") ? (
                    <Loader2 size={11.5} className="spin" />
                  ) : (
                    "创建"
                  )}
                </button>
                <button
                  type="button"
                  className="ade-branch-create-cancel"
                  aria-label="取消新建分支"
                  onClick={() => {
                    setCreatingMode("none");
                    setDraftName("");
                  }}
                >
                  <X size={12} />
                </button>
              </form>
            )}

            {branches.length > 5 && (
              <div className="ade-branch-search-wrap">
                <Search size={11.5} className="ade-branch-search-ico" />
                <input
                  type="text"
                  className="ade-branch-search-input"
                  placeholder="筛选本地分支…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
            )}

            <div className="ade-branch-list is-scrollable">
              {filteredBranches.length === 0 ? (
                <div className="ade-branch-empty">
                  {loading ? "正在读取分支…" : searchQuery ? "没有匹配的本地分支" : "暂无本地分支"}
                </div>
              ) : (
                filteredBranches.map((br) => {
                  const ownedByOtherWt =
                    Boolean(br.worktree_path) && !samePath(br.worktree_path, effectiveActivePath);
                  const isBusy =
                    busyAction === `checkout:${br.name}` ||
                    (ownedByOtherWt && busyAction === `wt:${br.worktree_path}`);
                  return (
                    <button
                      key={br.name}
                      type="button"
                      className={`ade-branch-row ${br.current ? "active" : ""}`}
                      data-testid={`branch-item-${br.name}`}
                      disabled={actionsDisabled || br.current}
                      title={
                        ownedByOtherWt
                          ? `分支 ${br.name} 已检出于独立 Worktree (${br.worktree_path})，${
                              activeThreadId ? "点击直接切换至该 Worktree" : "请在会话中切换至该 Worktree"
                            }`
                          : br.name
                      }
                      onClick={() => {
                        if (ownedByOtherWt && br.worktree_path) {
                          if (activeThreadId) {
                            void handleWorktreeSwitch({ worktree_path: br.worktree_path });
                          } else {
                            showToast(
                              `分支 ${br.name} 已在独立 Worktree (${pathTail(br.worktree_path)}) 中检出`,
                              "info"
                            );
                          }
                        } else {
                          void handleCheckout(br.name, false);
                        }
                      }}
                    >
                      <GitBranch size={12} className="ade-branch-row-ico" />
                      <span className="ade-branch-row-name mono">{br.name}</span>
                      <span className="ade-branch-row-right">
                        {isBusy ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <>
                            {ownedByOtherWt && <span className="ade-branch-wt-badge">WT</span>}
                            {!ownedByOtherWt && br.short_sha && (
                              <span className="ade-branch-sha mono">{br.short_sha}</span>
                            )}
                            {br.current && <Check size={12.5} className="ade-branch-check" />}
                          </>
                        )}
                      </span>
                    </button>
                  );
                })
              )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div className="ade-branch-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`ade-context-pill is-interactive mono ${open ? "open" : ""} ${
          isInLinkedWorktree || (!activeThreadId && useWorktreeForNew) ? "is-wt" : ""
        }`}
        data-testid="header-branch-switcher"
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          isInLinkedWorktree
            ? `当前 Worktree：${activeWorktreePath}（分支 ${resolvedBranch}）· 点击切换分支或 Worktree`
            : !activeThreadId && useWorktreeForNew
              ? `发送时自动切出独立 Worktree（基于 ${resolvedBranch}）· 点击配置或切换分支`
              : `当前分支：${resolvedBranch} · 点击切换分支或 Worktree`
        }
        onClick={() => setOpen((v) => !v)}
      >
        {isMutating ? (
          <Loader2 size={11.5} className="spin ade-context-pill-ico" />
        ) : isInLinkedWorktree || (!activeThreadId && useWorktreeForNew) ? (
          <GitFork size={11.5} className="ade-context-pill-ico is-wt" />
        ) : (
          <GitBranch size={11.5} className="ade-context-pill-ico" />
        )}
        <span className="ade-context-pill-label">{resolvedBranch}</span>
        {showWtChipOnTrigger && (
          <span className="ade-context-wt-tag">{triggerWtChipText}</span>
        )}
        <ChevronDown size={10.5} className="sp-chevron" />
      </button>

      {popoverEl && typeof document !== "undefined" ? createPortal(popoverEl, document.body) : null}
    </div>
  );
};
