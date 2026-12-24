import React, { useEffect, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  Edit3,
  GitFork,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RefreshCw,
  SquareTerminal,
} from "lucide-react";
import { api } from "../../api/client";
import { BranchWorktreePopover } from "../../components/BranchWorktreePopover";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { ProjectPickerPopover } from "../../components/ProjectPickerPopover";
import { SelectPopover } from "../../components/SelectPopover";
import { NO_PROJECT_ID } from "../../stores/workbenchStore";
import {
  getHomeLayoutOptions,
  saveUiPrefs,
  type ChatWidthPreset,
  type HomeLayoutPreset,
} from "../../utils/uiPrefs";
import { useI18n } from "../../i18n";
import type { OrchestratorProfile, ProjectInfo, SupervisorSessionDetail } from "../../types";

export interface WorkbenchHeaderProps {
  activeThreadId: string | null;
  detail: SupervisorSessionDetail | null;
  setDetail: React.Dispatch<React.SetStateAction<SupervisorSessionDetail | null>>;
  turning: boolean;
  isLive: boolean;
  connecting: boolean;
  projects: ProjectInfo[];
  activeProject: ProjectInfo | null;
  currentBranch?: string;
  useWorktreeForNew: boolean;
  setUseWorktreeForNew: (v: boolean) => void;
  onBranchChanged: () => void;
  onSwitchWorktree: (opts: {
    worktree_path?: string | null;
    create_worktree_task?: string;
  }) => Promise<void>;
  setSelectedProjectId: (id: string) => void;
  onPickNewProjectFolder: () => void;
  onRenameThread: (sessionId: string, title: string) => Promise<boolean>;
  onResume: () => void;
  runningQa: string | null;
  onRunQuickAction: (actionId: string, label: string) => void;
  orchProfiles: OrchestratorProfile[];
  orchProfileId: string;
  setOrchProfileId: (id: string) => void;
  messagesCount: number;
  extractStatus: MorphButtonStatus;
  extractingMemory: boolean;
  onExtractMemory: () => void;
  chatWidth: ChatWidthPreset;
  setChatWidth: (w: ChatWidthPreset) => void;
  homeLayout: HomeLayoutPreset;
  setHomeLayout: (layout: HomeLayoutPreset) => void;
  diffFilesCount: number;
  hasQaOutput: boolean;
  drawerOpen: boolean;
  drawerTab: "diff" | "actions";
  setDrawerOpen: (open: boolean) => void;
  setDrawerTab: (tab: "diff" | "actions") => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function renderWidthGlyph(preset: ChatWidthPreset, size = 14) {
  const barX = preset === "narrow" ? 4.5 : preset === "standard" ? 3 : 1.5;
  const barW = preset === "narrow" ? 5 : preset === "standard" ? 8 : 11;
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M1.25 2.5V11.5M12.75 2.5V11.5"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        opacity={preset === "wide" ? 0.35 : 0.45}
      />
      <rect x={barX} y="3.2" width={barW} height="1.5" rx="0.75" fill="currentColor" />
      <rect x={barX} y="6.25" width={barW} height="1.5" rx="0.75" fill="currentColor" />
      <rect
        x={barX}
        y="9.3"
        width={Math.max(3.5, barW * 0.72)}
        height="1.5"
        rx="0.75"
        fill="currentColor"
        opacity="0.75"
      />
    </svg>
  );
}

function shortOrchLabel(name: string): string {
  const clean = name.replace(/[（(][^）)]*[）)]/g, "").trim();
  return clean || name;
}

export const WorkbenchHeader: React.FC<WorkbenchHeaderProps> = ({
  activeThreadId,
  detail,
  setDetail,
  turning,
  isLive,
  connecting,
  projects,
  activeProject,
  currentBranch,
  useWorktreeForNew,
  setUseWorktreeForNew,
  onBranchChanged,
  onSwitchWorktree,
  setSelectedProjectId,
  onPickNewProjectFolder,
  onRenameThread,
  onResume,
  runningQa,
  onRunQuickAction,
  orchProfiles,
  orchProfileId,
  setOrchProfileId,
  messagesCount,
  extractStatus,
  extractingMemory,
  onExtractMemory,
  chatWidth,
  setChatWidth,
  homeLayout,
  setHomeLayout,
  diffFilesCount,
  hasQaOutput,
  drawerOpen,
  drawerTab,
  setDrawerOpen,
  setDrawerTab,
  terminalOpen,
  onToggleTerminal,
  showToast,
}) => {
  const { locale, t, pick } = useI18n();
  const homeLayoutOptions = getHomeLayoutOptions(locale);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [cmdMenuOpen, setCmdMenuOpen] = useState(false);
  const [widthMenuOpen, setWidthMenuOpen] = useState(false);
  const [cmdHoverPill, setCmdHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 36,
    visible: false,
    instant: true,
  });
  const [widthHoverPill, setWidthHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 32,
    visible: false,
    instant: true,
  });
  const cmdMenuRef = useRef<HTMLDivElement | null>(null);
  const widthMenuRef = useRef<HTMLDivElement | null>(null);
  const [reconnectPhase, setReconnectPhase] = useState<"idle" | "done" | "exiting">("idle");
  const prevThreadLiveRef = useRef<{ id: string | null; isLive: boolean }>({
    id: activeThreadId,
    isLive,
  });

  useEffect(() => {
    setEditingTitle(false);
    setCmdMenuOpen(false);
    setWidthMenuOpen(false);
    setReconnectPhase("idle");
    prevThreadLiveRef.current = { id: activeThreadId, isLive };
  }, [activeThreadId]);

  useEffect(() => {
    const prev = prevThreadLiveRef.current;
    prevThreadLiveRef.current = { id: activeThreadId, isLive };
    if (!activeThreadId || prev.id !== activeThreadId) return;
    if (!prev.isLive && isLive) {
      setReconnectPhase("done");
      const tFade = window.setTimeout(() => setReconnectPhase("exiting"), 950);
      const tEnd = window.setTimeout(() => setReconnectPhase("idle"), 1200);
      return () => {
        window.clearTimeout(tFade);
        window.clearTimeout(tEnd);
      };
    }
    if (!isLive && reconnectPhase !== "idle") {
      setReconnectPhase("idle");
    }
  }, [activeThreadId, isLive]);

  useEffect(() => {
    if (!cmdMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (cmdMenuRef.current && !cmdMenuRef.current.contains(e.target as Node)) {
        setCmdMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCmdMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [cmdMenuOpen]);

  useEffect(() => {
    if (!widthMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (widthMenuRef.current && !widthMenuRef.current.contains(e.target as Node)) {
        setWidthMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWidthMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [widthMenuOpen]);

  const handleSelectChatWidth = (nextWidth: ChatWidthPreset) => {
    setChatWidth(nextWidth);
    saveUiPrefs({ chatWidth: nextWidth });
    setWidthMenuOpen(false);
  };

  const handleSelectHomeLayout = (nextLayout: HomeLayoutPreset, label: string) => {
    setHomeLayout(nextLayout);
    saveUiPrefs({ homeLayout: nextLayout });
    setWidthMenuOpen(false);
    showToast(pick(`已切换新会话布局：${label}`, `Home layout switched to ${label}`), "ok");
  };

  return (
    <header className="ade-header">
      <div className="ade-header-left">
        {activeThreadId && detail ? (
          editingTitle ? (
            <form
              className="ade-title-form"
              onSubmit={(e) => {
                e.preventDefault();
                const clean = titleDraft.trim();
                if (clean && clean !== detail.title) {
                  void onRenameThread(activeThreadId, clean).then((ok) => {
                    if (ok) {
                      setDetail((d) => (d ? { ...d, title: clean } : d));
                      showToast("已重命名会话", "ok");
                    }
                  });
                }
                setEditingTitle(false);
              }}
            >
              <span className="ade-title-sizer" aria-hidden="true">
                {titleDraft || detail.title || "日常会话"}
              </span>
              <input
                className="ade-title-input"
                autoFocus
                size={1}
                aria-label="重命名会话标题"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setTitleDraft(detail.title || "");
                    setEditingTitle(false);
                  }
                }}
                onBlur={() => setEditingTitle(false)}
              />
            </form>
          ) : (
            <button
              type="button"
              className="ade-thread-heading"
              title="点击重命名会话"
              onClick={() => {
                setTitleDraft(detail.title || "");
                setEditingTitle(true);
              }}
            >
              {turning && (
                <Loader2
                  size={12}
                  className="spin"
                  style={{ color: "var(--accent)", flexShrink: 0 }}
                  aria-label="运行中"
                />
              )}
              <span className="ade-thread-heading-text">{detail.title || "日常会话"}</span>
              <Edit3 size={12} className="ade-heading-edit-ico" />
            </button>
          )
        ) : (
          <div className="ade-new-head">
            <ProjectPickerPopover
              size="xs"
              preferDirection="down"
              style={{ maxWidth: 230 }}
              projects={projects}
              selectedProjectId={activeProject?.id || NO_PROJECT_ID}
              onSelectProject={(val) => setSelectedProjectId(val)}
              onPickNewFolder={onPickNewProjectFolder}
            />
          </div>
        )}

        {(activeProject || (activeThreadId && detail)) && (
          <div className="ade-header-meta">
            {activeProject && activeProject.is_git && (
              <BranchWorktreePopover
                activeProject={activeProject}
                activeThreadId={activeThreadId}
                activeWorktreePath={detail?.worktree_path}
                currentBranch={currentBranch}
                turning={turning}
                useWorktreeForNew={useWorktreeForNew}
                setUseWorktreeForNew={setUseWorktreeForNew}
                onBranchChanged={onBranchChanged}
                onSwitchWorktree={onSwitchWorktree}
                showToast={showToast}
              />
            )}

            {activeThreadId && detail && (!isLive || reconnectPhase !== "idle") && (() => {
              const isDone = reconnectPhase === "done" || reconnectPhase === "exiting";
              const isConnecting = !isDone && connecting;
              const isDormant = !isDone && !isConnecting;
              const phaseClass = isDone
                ? reconnectPhase === "exiting"
                  ? "is-done is-exiting"
                  : "is-done"
                : isConnecting
                  ? "is-connecting"
                  : "is-dormant";
              return (
                <button
                  type="button"
                  className={`wf-morph-btn ade-reconnect-orb ${phaseClass}`}
                  data-testid="header-reconnect-orb"
                  title={
                    isDone
                      ? "已恢复实时连接"
                      : isConnecting
                        ? "正在恢复会话连接…"
                        : "会话连接已休眠，点击恢复连接"
                  }
                  aria-label={
                    isDone ? "已恢复实时连接" : isConnecting ? "正在恢复连接" : "恢复会话连接"
                  }
                  disabled={isConnecting || isDone}
                  onClick={onResume}
                >
                  <span
                    className={`wf-morph-slot ${isDormant ? "is-active" : "is-hidden-above"}`}
                    aria-hidden={!isDormant}
                  >
                    <RefreshCw size={12} strokeWidth={2} />
                  </span>
                  <span
                    className={`wf-morph-slot ${
                      isConnecting
                        ? "is-active"
                        : isDone
                          ? "is-hidden-above"
                          : "is-hidden-below"
                    }`}
                    aria-hidden={!isConnecting}
                  >
                    <Loader2 size={12.5} className="spin" />
                  </span>
                  <span
                    className={`wf-morph-slot ${isDone ? "is-active" : "is-hidden-below"}`}
                    aria-hidden={!isDone}
                  >
                    <svg
                      width="12.5"
                      height="12.5"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                    >
                      <path
                        className="wf-morph-check-path"
                        d="M3.2 8.4L6.5 11.6L12.8 4.8"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                </button>
              );
            })()}
          </div>
        )}
      </div>

      <div className="ade-header-right">
        {activeProject && (activeProject.quick_actions || []).length > 0 && (
          <div className="ade-cmd-menu-wrap" ref={cmdMenuRef}>
            <button
              type="button"
              className={`btn btn-xs btn-ghost ade-header-menu-btn ${cmdMenuOpen ? "ade-header-toggle-active open" : ""}`}
              title="运行项目快捷脚本"
              aria-expanded={cmdMenuOpen}
              aria-haspopup="menu"
              onClick={() => {
                setCmdHoverPill((p) => ({ ...p, visible: false, instant: true }));
                setCmdMenuOpen((v) => !v);
              }}
            >
              <Play size={12} />
              <span>{pick("脚本", "Scripts")}</span>
              <ChevronDown size={11} className="sp-chevron" />
            </button>
            {cmdMenuOpen && (
              <div className="ade-cmd-popover" role="menu" aria-label={pick("项目快捷脚本", "Project Scripts")}>
                <div className="ade-cmd-popover-head">
                  <span>{pick("快捷脚本", "Scripts")} · {activeProject.name}</span>
                </div>
                <div
                  className="ade-cmd-popover-list"
                  onMouseLeave={() => setCmdHoverPill((p) => (p.visible ? { ...p, visible: false } : p))}
                >
                  <span
                    aria-hidden="true"
                    className={`sp-hover-pill ${cmdHoverPill.instant ? "is-instant" : ""}`}
                    style={{
                      opacity: cmdHoverPill.visible ? 1 : 0,
                      height: cmdHoverPill.h,
                      transform: `translate3d(0, ${cmdHoverPill.y}px, 0)`,
                    }}
                  />
                  {(activeProject.quick_actions || []).map((act: any) => (
                    <button
                      key={act.id}
                      type="button"
                      role="menuitem"
                      className="ade-cmd-popover-item"
                      disabled={Boolean(runningQa)}
                      onMouseEnter={(e) => {
                        const el = e.currentTarget;
                        setCmdHoverPill((prev) => ({
                          y: el.offsetTop,
                          h: el.offsetHeight,
                          visible: true,
                          instant: !prev.visible,
                        }));
                      }}
                      onClick={() => {
                        setCmdMenuOpen(false);
                        setDrawerTab("actions");
                        setDrawerOpen(true);
                        onRunQuickAction(act.id, act.label);
                      }}
                    >
                      <div className="ade-cmd-popover-title">
                        <Play size={11} style={{ color: "var(--accent)", flexShrink: 0 }} />
                        <span>{act.label}</span>
                      </div>
                      {act.command && (
                        <div className="ade-cmd-popover-cmd mono">{act.command}</div>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {activeThreadId && orchProfiles.length > 0 && (
          <SelectPopover
            size="xs"
            preferDirection="down"
            minMenuWidth={280}
            maxMenuWidth={380}
            ariaLabel="切换模型编排模式"
            leadingIcon={<GitFork size={12.5} className="ade-header-orch-ico" />}
            className={`ade-header-orch ${orchProfileId !== "single" ? "is-multi" : ""}`}
            title={`编排模式：${shortOrchLabel(
              orchProfiles.find((p) => p.id === orchProfileId)?.name || orchProfileId
            )} · 点击切换当前会话的多 ACP 模型编排`}
            value={orchProfileId}
            options={orchProfiles.map((p) => ({
              value: p.id,
              label: p.name,
              shortLabel: shortOrchLabel(p.name),
              subtitle: p.description,
            }))}
            onChange={(val) => {
              setOrchProfileId(val);
              void api
                .setSessionOrchestratorProfile(activeThreadId, val)
                .then(() =>
                  showToast(
                    `已切换编排模式：${shortOrchLabel(orchProfiles.find((p) => p.id === val)?.name || val)}`,
                    "ok"
                  )
                )
                .catch(() => {});
            }}
          />
        )}

        {activeThreadId && messagesCount >= 2 && (
          <MorphActionButton
            status={extractStatus}
            idleLabel={pick("提炼记忆", "Extract Memory")}
            loadingLabel={pick("提炼中…", "Extracting…")}
            doneLabel={pick("已提炼", "Extracted")}
            idleIcon={<Brain size={13} />}
            className="btn btn-xs btn-ghost ade-header-extract-btn"
            title={pick("从当前会话提炼长期记忆与阶段摘要到记忆库", "Extract long-term memories from this chat")}
            disabled={extractingMemory}
            onClick={onExtractMemory}
          />
        )}

        <span className="ade-header-sep" aria-hidden="true" />

        <button
          type="button"
          className={`btn btn-xs btn-ghost ade-width-trigger ${terminalOpen ? "ade-header-toggle-active" : ""}`}
          data-testid="header-terminal-toggle-btn"
          aria-pressed={terminalOpen}
          aria-label={t("daily.openTerminal")}
          title={terminalOpen ? pick("关闭终端 (Ctrl+`)", "Hide Terminal (Ctrl+`)") : pick("本地终端 (Ctrl+`)", "Terminal (Ctrl+`)")}
          onClick={onToggleTerminal}
        >
          <SquareTerminal size={14} />
        </button>

        <div className="ade-width-menu-wrap" ref={widthMenuRef}>
          <button
            type="button"
            className={`btn btn-xs btn-ghost ade-width-trigger ${widthMenuOpen ? "ade-header-toggle-active" : ""}`}
            aria-haspopup="menu"
            aria-expanded={widthMenuOpen}
            aria-label={t("appearance.chatWidth")}
            data-testid="chat-width-selector"
            title={pick(
              `页面排版：${chatWidth === "narrow" ? "窄屏精读" : chatWidth === "wide" ? "宽屏展示" : "标准宽度"} · 新会话布局：${homeLayoutOptions.find((o) => o.id === homeLayout)?.label || "经典居中"}（点击切换）`,
              `Width: ${chatWidth} · Home layout: ${homeLayoutOptions.find((o) => o.id === homeLayout)?.label || "Classic"}`
            )}
            onClick={() => {
              setWidthHoverPill((prev) => ({ ...prev, visible: false, instant: true }));
              setWidthMenuOpen((v) => !v);
            }}
          >
            {renderWidthGlyph(chatWidth, 14)}
          </button>
          {widthMenuOpen && (
            <div className="ade-width-popover" role="menu" aria-label={t("appearance.chatWidth")}>
              <div className="ade-width-popover-head">{pick("阅读宽度", "Reading Width")}</div>
              <div
                className="ade-width-popover-list"
                onMouseLeave={() => setWidthHoverPill((prev) => ({ ...prev, visible: false }))}
              >
                <span
                  aria-hidden="true"
                  className={`ade-width-hover-pill ${widthHoverPill.instant ? "is-instant" : ""}`}
                  style={{
                    opacity: widthHoverPill.visible ? 1 : 0,
                    height: widthHoverPill.h,
                    transform: `translate3d(0, ${widthHoverPill.y}px, 0)`,
                  }}
                />
                {([
                  { id: "narrow" as ChatWidthPreset, label: pick("窄屏精读", "Narrow") },
                  { id: "standard" as ChatWidthPreset, label: pick("标准宽度", "Standard") },
                  { id: "wide" as ChatWidthPreset, label: pick("宽屏展示", "Wide") },
                ]).map((opt) => {
                  const active = chatWidth === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      data-testid={`chat-width-${opt.id}`}
                      className={`ade-width-popover-item ${active ? "active" : ""}`}
                      onMouseEnter={(e) => {
                        const el = e.currentTarget;
                        setWidthHoverPill((prev) => ({
                          y: el.offsetTop,
                          h: el.offsetHeight,
                          visible: true,
                          instant: !prev.visible,
                        }));
                      }}
                      onClick={() => handleSelectChatWidth(opt.id)}
                    >
                      <span className="ade-width-popover-ico">{renderWidthGlyph(opt.id, 14)}</span>
                      <span className="ade-width-popover-label">{opt.label}</span>
                      <span className="ade-width-popover-check">
                        {active ? <Check size={12} /> : null}
                      </span>
                    </button>
                  );
                })}
                <div className="ade-width-popover-sep" role="separator" />
                <div className="ade-width-popover-subhead">{pick("新会话布局", "Home Layout")}</div>
                {homeLayoutOptions.map((opt) => {
                  const active = homeLayout === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      data-testid={`header-home-layout-${opt.id}`}
                      className={`ade-width-popover-item ${active ? "active" : ""}`}
                      onMouseEnter={(e) => {
                        const el = e.currentTarget;
                        setWidthHoverPill((prev) => ({
                          y: el.offsetTop,
                          h: el.offsetHeight,
                          visible: true,
                          instant: !prev.visible,
                        }));
                      }}
                      onClick={() => handleSelectHomeLayout(opt.id, opt.label)}
                    >
                      <span className="ade-width-popover-label">{opt.label}</span>
                      <span className="ade-width-popover-meta">
                        {opt.id === "antigravity"
                          ? pick("底舱", "Dock")
                          : opt.id === "codex"
                          ? pick("看板", "Board")
                          : opt.id === "docked"
                          ? pick("极简", "Minimal")
                          : pick("居中", "Center")}
                      </span>
                      <span className="ade-width-popover-check">
                        {active ? <Check size={12} /> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {(activeProject?.is_git || diffFilesCount > 0 || hasQaOutput) && (
          <button
            type="button"
            className={`btn btn-xs ade-header-drawer-btn ${drawerOpen ? "ade-header-toggle-active" : ""}`}
            title={pick("查看 Git 变更与工作分支 (Ctrl+Shift+D)", "Git Changes & Branches (Ctrl+Shift+D)")}
            onClick={() => {
              React.startTransition(() => {
                if (!drawerOpen && drawerTab === "actions" && !hasQaOutput) setDrawerTab("diff");
                setDrawerOpen(!drawerOpen);
              });
            }}
          >
            {drawerOpen ? <PanelRightClose size={13} /> : <PanelRightOpen size={13} />}
            <span>{t("daily.openChanges")}</span>
            {diffFilesCount > 0 && (
              <span className="ade-diff-badge mono">{diffFilesCount}</span>
            )}
          </button>
        )}
      </div>
    </header>
  );
};
