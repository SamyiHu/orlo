import React, { useEffect, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  Edit3,
  GitBranch,
  GitFork,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Play,
  RefreshCw,
  SquareTerminal,
} from "lucide-react";
import { api } from "../../api/client";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { ProjectPickerPopover } from "../../components/ProjectPickerPopover";
import { SelectPopover } from "../../components/SelectPopover";
import { NO_PROJECT_ID } from "../../stores/workbenchStore";
import { saveUiPrefs, type ChatWidthPreset } from "../../utils/uiPrefs";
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

  useEffect(() => {
    setEditingTitle(false);
    setCmdMenuOpen(false);
    setWidthMenuOpen(false);
  }, [activeThreadId]);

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
              <span className="ade-context-pill mono" title={detail?.worktree_path || activeProject.path}>
                <GitBranch size={11} />
                <span>
                  {detail?.worktree_path
                    ? `wt/${detail.worktree_path.split("/").pop()}`
                    : activeProject.default_branch || "main"}
                </span>
              </span>
            )}

            {activeThreadId && detail && !isLive && (
              <button
                type="button"
                className="ade-status-pill mono is-actionable"
                title="会话连接已休眠，发消息或点击重连"
                disabled={connecting}
                onClick={onResume}
              >
                <span>{connecting ? "连接中…" : "重连"}</span>
                <RefreshCw size={10.5} className={`ade-status-pill-ico ${connecting ? "spin" : ""}`} />
              </button>
            )}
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
              <span>脚本</span>
              <ChevronDown size={11} className="sp-chevron" />
            </button>
            {cmdMenuOpen && (
              <div className="ade-cmd-popover" role="menu" aria-label="项目快捷脚本">
                <div className="ade-cmd-popover-head">
                  <span>快捷脚本 · {activeProject.name}</span>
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
          <div
            className={`ade-header-orch ${orchProfileId !== "single" ? "is-multi" : ""}`}
            title="切换当前会话的多 ACP 模型编排模式"
          >
            <GitFork size={12} className="ade-header-orch-ico" />
            <SelectPopover
              size="pill"
              preferDirection="down"
              minMenuWidth={280}
              maxMenuWidth={380}
              ariaLabel="切换模型编排模式"
              style={{ border: "none", background: "transparent", boxShadow: "none", height: 24, padding: "0 2px" }}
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
          </div>
        )}

        {activeThreadId && messagesCount >= 2 && (
          <MorphActionButton
            status={extractStatus}
            idleLabel="提炼记忆"
            loadingLabel="提炼中…"
            doneLabel="已提炼"
            idleIcon={<Brain size={13} />}
            className="btn btn-xs btn-ghost ade-header-extract-btn"
            title="从当前会话提炼长期记忆与阶段摘要到记忆库"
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
          aria-label="打开或关闭本地终端"
          title={terminalOpen ? "关闭终端 (Ctrl+`)" : "本地终端 (Ctrl+`)"}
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
            aria-label="调节对话页面阅读宽度"
            data-testid="chat-width-selector"
            title={`阅读宽度：${chatWidth === "narrow" ? "窄屏精读 (660px)" : chatWidth === "wide" ? "宽屏展示" : "标准宽度 (840px)"}（点击切换）`}
            onClick={() => {
              setWidthHoverPill((prev) => ({ ...prev, visible: false, instant: true }));
              setWidthMenuOpen((v) => !v);
            }}
          >
            {renderWidthGlyph(chatWidth, 14)}
          </button>
          {widthMenuOpen && (
            <div className="ade-width-popover" role="menu" aria-label="页面阅读宽度">
              <div className="ade-width-popover-head">阅读宽度</div>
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
                  { id: "narrow" as ChatWidthPreset, label: "窄屏精读", meta: "660px" },
                  { id: "standard" as ChatWidthPreset, label: "标准宽度", meta: "840px" },
                  { id: "wide" as ChatWidthPreset, label: "宽屏展示", meta: "宽幅" },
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
                      <span className="ade-width-popover-meta mono">{opt.meta}</span>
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
            title="查看 Git 变更与工作分支 (Ctrl+Shift+D)"
            onClick={() => {
              React.startTransition(() => {
                if (!drawerOpen && drawerTab === "actions" && !hasQaOutput) setDrawerTab("diff");
                setDrawerOpen(!drawerOpen);
              });
            }}
          >
            {drawerOpen ? <PanelRightClose size={13} /> : <PanelRightOpen size={13} />}
            <span>变更</span>
            {diffFilesCount > 0 && (
              <span className="ade-diff-badge mono">{diffFilesCount}</span>
            )}
          </button>
        )}
      </div>
    </header>
  );
};
