import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Edit3,
  GitFork,
  Loader2,
  MessageSquarePlus,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
} from "lucide-react";
import { api } from "../../api/client";
import { OrchestratorProfileIcon } from "../../utils/orchestratorIcons";
import { BranchWorktreePopover } from "../../components/BranchWorktreePopover";
import { LayoutPrefsPopoverButton } from "../../components/LayoutPrefsPopoverButton";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { openPluginFloatingWindow } from "../../components/PluginDockBar";
import { renderPluginIcon } from "../../components/PluginMiniWidget";
import { ProjectPickerPopover } from "../../components/ProjectPickerPopover";
import { SelectPopover } from "../../components/SelectPopover";
import { SessionOverviewPopover } from "../../components/SessionOverviewPopover";
import { makePluginWorkbenchTab, useGraphStore } from "../../stores/graphStore";
import {
  resolveHeaderVisible,
  resolvePluginHeaderAction,
  resolveLocalizedPluginTitle,
  usePluginUiStore,
} from "../../stores/pluginUiStore";
import { useRunStore } from "../../stores/runStore";
import { NO_PROJECT_ID } from "../../stores/workbenchStore";
import { useWindowStore } from "../../stores/windowStore";
import { localizeOrchestratorProfile, useI18n } from "../../i18n";
import type {
  BackgroundTaskItem,
  DelegationItem,
  OrchestratorProfile,
  PluginInfo,
  ProjectInfo,
  SupervisorSessionDetail,
} from "../../types";

export interface WorkbenchHeaderProps {
  framelessTitlebar?: boolean;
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
  forking?: boolean;
  onForkThread?: () => void;
  sideQuestionOpen?: boolean;
  onToggleSideQuestion?: () => void;
  diffFilesCount: number;
  hasQaOutput: boolean;
  drawerOpen: boolean;
  drawerTab: "diff" | "actions";
  setDrawerOpen: (open: boolean) => void;
  setDrawerTab: (tab: "diff" | "actions") => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  overviewOpen: boolean;
  onOverviewOpenChange: (open: boolean) => void;
  bgTasks: BackgroundTaskItem[];
  onSelectBgTask: (taskId: string) => void;
  onStopBgTask: (taskId: string) => Promise<void>;
  onRemoveBgTask: (taskId: string) => Promise<void>;
  onClearFinishedBgTasks: (sessionId?: string) => Promise<void>;
  delegations: DelegationItem[];
  activeSubSessionId: string | null;
  onOpenSubSession: (dlg: DelegationItem) => void;
  onStopDelegation: (dlg: DelegationItem) => Promise<void>;
  swarmBoardsCount?: number;
  swarmBoardActiveCount?: number;
  isSwarmProfile?: boolean;
  swarmBoardOpen?: boolean;
  onOpenSwarmBoard?: (tab?: "overview" | "graph" | "board" | "roster") => void;
  onCloseSwarmBoard?: () => void;
  activePluginSplitId?: string | null;
  onTogglePluginSplit?: (plugin: PluginInfo) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function shortOrchLabel(name: string): string {
  const clean = name.replace(/[（(][^）)]*[）)]/g, "").trim();
  return clean || name;
}

export const WorkbenchHeader: React.FC<WorkbenchHeaderProps> = React.memo(({
  framelessTitlebar = false,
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
  forking = false,
  onForkThread,
  sideQuestionOpen = false,
  onToggleSideQuestion,
  diffFilesCount,
  hasQaOutput,
  drawerOpen,
  drawerTab,
  setDrawerOpen,
  setDrawerTab,
  terminalOpen,
  onToggleTerminal,
  overviewOpen,
  onOverviewOpenChange,
  bgTasks,
  onSelectBgTask,
  onStopBgTask,
  onRemoveBgTask,
  onClearFinishedBgTasks,
  delegations,
  activeSubSessionId,
  onOpenSubSession,
  onStopDelegation,
  swarmBoardsCount = 0,
  swarmBoardActiveCount = 0,
  isSwarmProfile = false,
  swarmBoardOpen = false,
  onOpenSwarmBoard,
  onCloseSwarmBoard,
  activePluginSplitId = null,
  onTogglePluginSplit,
  showToast,
}) => {
  const { locale, isEn, pick } = useI18n();
  const overview = useRunStore((s) => s.overview);
  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const headerVisible = usePluginUiStore((s) => s.headerVisible);
  const openDockPopoverId = usePluginUiStore((s) => s.openDockPopoverId);
  const setOpenDockPopoverId = usePluginUiStore((s) => s.setOpenDockPopoverId);
  const togglePluginSplitPane = usePluginUiStore((s) => s.togglePluginSplitPane);
  const openWindows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);

  const headerPlugins = useMemo(() => {
    const list = (overview?.plugins || []) as PluginInfo[];
    return list
      .filter((p) => resolveHeaderVisible(p, headerVisible))
      .sort((a, b) => {
        const ao = typeof a.ui?.header_order === "number" ? a.ui.header_order : 100;
        const bo = typeof b.ui?.header_order === "number" ? b.ui.header_order : 100;
        if (ao !== bo) return ao - bo;
        return (a.label || a.tool_id || "").localeCompare(b.label || b.tool_id || "");
      });
  }, [overview?.plugins, headerVisible]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [reconnectPhase, setReconnectPhase] = useState<"idle" | "done" | "exiting">("idle");
  const prevThreadLiveRef = useRef<{ id: string | null; isLive: boolean }>({
    id: activeThreadId,
    isLive,
  });

  useEffect(() => {
    setEditingTitle(false);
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

  return (
    <header className={`ade-header ${framelessTitlebar ? "is-frameless-session" : ""}`}>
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
                      showToast(pick("已重命名会话", "Thread renamed"), "ok");
                    }
                  });
                }
                setEditingTitle(false);
              }}
            >
              <span className="ade-title-sizer" aria-hidden="true">
                {titleDraft || detail.title || pick("日常会话", "Daily Chat")}
              </span>
              <input
                className="ade-title-input"
                autoFocus
                size={1}
                aria-label={pick("重命名会话标题", "Rename thread title")}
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
              title={
                detail.title
                  ? pick(`${detail.title}（点击重命名）`, `${detail.title} (click to rename)`)
                  : pick("点击重命名会话", "Click to rename thread")
              }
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
                  aria-label={pick("运行中", "Running")}
                />
              )}
              <span className="ade-thread-heading-text">{detail.title || pick("日常会话", "Daily Chat")}</span>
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
                      ? pick("已恢复实时连接", "Live connection restored")
                      : isConnecting
                        ? pick("正在恢复会话连接…", "Reconnecting session…")
                        : pick("会话连接已休眠，点击恢复连接", "Session dormant — click to reconnect")
                  }
                  aria-label={
                    isDone
                      ? pick("已恢复实时连接", "Live connection restored")
                      : isConnecting
                        ? pick("正在恢复连接", "Reconnecting")
                        : pick("恢复会话连接", "Reconnect session")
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
        {activeThreadId && orchProfiles.length > 0 && (() => {
          const curProf = orchProfiles.find((p) => p.id === orchProfileId);
          const curProfLoc = curProf ? localizeOrchestratorProfile(curProf, locale) : null;
          return (
            <SelectPopover
              size="xs"
              preferDirection="down"
              minMenuWidth={280}
              maxMenuWidth={380}
              ariaLabel={pick("切换模型编排模式", "Switch orchestration profile")}
              leadingIcon={
                <OrchestratorProfileIcon
                  icon={curProf?.icon}
                  mode={curProf?.mode}
                  size={12.5}
                  className="ade-header-orch-ico"
                />
              }
              className={`ade-header-orch ${orchProfileId !== "single" ? "is-multi" : ""}`}
              title={pick(
                `编排模式：${shortOrchLabel(curProfLoc?.name || orchProfileId)} · 点击切换当前会话的多 ACP 模型编排`,
                `Orchestration: ${shortOrchLabel(curProfLoc?.name || orchProfileId)} · Click to switch profile`
              )}
              value={orchProfileId}
              options={orchProfiles.map((p) => {
                const loc = localizeOrchestratorProfile(p, locale);
                return {
                  value: p.id,
                  label: loc.name,
                  shortLabel: shortOrchLabel(loc.name),
                  subtitle: loc.description,
                  icon: <OrchestratorProfileIcon icon={p.icon} mode={p.mode} size={13} />,
                };
              })}
              onChange={(val) => {
                setOrchProfileId(val);
                const nextProf = orchProfiles.find((p) => p.id === val);
                const nextName = nextProf
                  ? localizeOrchestratorProfile(nextProf, locale).name
                  : val;
                void api
                  .setSessionOrchestratorProfile(activeThreadId, val)
                  .then(() =>
                    showToast(
                      pick(
                        `已切换编排模式：${shortOrchLabel(nextName)}`,
                        `Switched orchestration profile: ${shortOrchLabel(nextName)}`
                      ),
                      "ok"
                    )
                  )
                  .catch(() => {});
              }}
            />
          );
        })()}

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

        {activeThreadId && (orchProfiles.length > 0 || messagesCount >= 2) && (
          <span className="ade-header-sep" aria-hidden="true" />
        )}

        <SessionOverviewPopover
          open={overviewOpen}
          onOpenChange={(nextOpen) => {
            onOverviewOpenChange(nextOpen);
          }}
          activeThreadId={activeThreadId}
          activeProject={activeProject}
          diffFilesCount={diffFilesCount}
          terminalOpen={terminalOpen}
          onOpenDiffDrawer={() => {
            setDrawerTab("diff");
            setDrawerOpen(true);
          }}
          onToggleTerminal={onToggleTerminal}
          runningQa={runningQa}
          onRunQuickAction={(id, label) => {
            setDrawerTab("actions");
            setDrawerOpen(true);
            onRunQuickAction(id, label);
          }}
          delegations={delegations}
          activeSubSessionId={activeSubSessionId}
          onOpenSubSession={onOpenSubSession}
          onStopDelegation={onStopDelegation}
          bgTasks={bgTasks}
          onSelectBgTask={onSelectBgTask}
          onStopBgTask={onStopBgTask}
          onRemoveBgTask={onRemoveBgTask}
          onClearFinishedBgTasks={onClearFinishedBgTasks}
        />

        {!framelessTitlebar && activeThreadId && messagesCount >= 1 && onForkThread && (
          <button
            type="button"
            className="btn btn-xs btn-ghost ade-header-icon-btn"
            data-testid="header-fork-thread-btn"
            disabled={forking}
            aria-label={pick("分叉当前会话", "Fork thread")}
            title={pick("非破坏性分叉出新会话（原会话保持不变）", "Fork into a new thread (keeps original untouched)")}
            onClick={onForkThread}
          >
            <GitFork size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        )}

        {!framelessTitlebar && onToggleSideQuestion && (
          <button
            type="button"
            className={`btn btn-xs btn-ghost ade-header-icon-btn ${
              sideQuestionOpen ? "ade-header-toggle-active is-active" : ""
            }`}
            data-testid="header-side-question-btn"
            aria-pressed={sideQuestionOpen}
            aria-label={pick("侧边提问 (Ctrl+E)", "Side Question (Ctrl+E)")}
            title={pick("侧边提问 (Ctrl+E) · 不打断主对话发起支线追问", "Side Question (Ctrl+E) · Ask without interrupting main chat")}
            onClick={onToggleSideQuestion}
          >
            <MessageSquarePlus size={14} strokeWidth={1.85} aria-hidden="true" />
          </button>
        )}

        {!framelessTitlebar && (
          <LayoutPrefsPopoverButton
            onBeforeOpen={() => onOverviewOpenChange(false)}
          />
        )}

        {!framelessTitlebar && headerPlugins.map((p) => {
          const pid = p.tool_id || p.id || "";
          const action = resolvePluginHeaderAction(p);
          const win = openWindows.find((w) => w.id === `plugin-console-${pid}`);
          const isActive =
            action === "split_pane"
              ? activePluginSplitId === pid
              : action === "floating"
                ? Boolean(win && !win.minimized)
                : action === "popover"
                  ? openDockPopoverId === pid
                  : activeTab === makePluginWorkbenchTab(pid);
          const label = resolveLocalizedPluginTitle(p, "header", isEn);
          const iconName = p.ui?.header_icon || p.ui?.nav_icon;
          return (
            <button
              key={pid}
              type="button"
              className={`btn btn-xs btn-ghost ade-header-icon-btn ${
                isActive ? "ade-header-toggle-active is-active" : ""
              }`}
              data-testid={`header-plugin-btn-${pid}`}
              aria-pressed={isActive}
              aria-label={label}
              title={label}
              onClick={() => {
                if (action === "split_pane") {
                  if (onTogglePluginSplit) {
                    onTogglePluginSplit(p);
                  } else {
                    togglePluginSplitPane(pid);
                  }
                  return;
                }
                if (action === "floating") {
                  if (win) {
                    focusWindow(win.id);
                  } else {
                    openPluginFloatingWindow(p);
                  }
                  return;
                }
                if (action === "popover") {
                  setOpenDockPopoverId(openDockPopoverId === pid ? null : pid);
                  return;
                }
                setActiveTab(makePluginWorkbenchTab(pid));
              }}
            >
              {renderPluginIcon(iconName, pid, 14)}
            </button>
          );
        })}

        {!framelessTitlebar &&
          onOpenSwarmBoard &&
          (orchProfileId !== "single" ||
            isSwarmProfile ||
            swarmBoardsCount > 0 ||
            swarmBoardOpen ||
            bgTasks.length > 0 ||
            delegations.length > 0) && (() => {
            const runningBgCount = bgTasks.filter((t) => t.status === "running").length;
            const badgeCount =
              isSwarmProfile && swarmBoardActiveCount > 0
                ? swarmBoardActiveCount
                : runningBgCount > 0
                  ? runningBgCount
                  : 0;
            const targetTab = isSwarmProfile && swarmBoardsCount > 0 ? "graph" : "overview";
            const tooltip = swarmBoardOpen
              ? pick("关闭右侧协作分栏", "Close collaboration split pane")
              : isSwarmProfile
                ? pick("打开编排总视图 / 蜂群分栏", "Open SwarmBoard & overview split pane")
                : pick("打开编排总视图 / 协作分栏", "Open orchestration overview split pane");
            return (
              <button
                type="button"
                className={`btn btn-xs btn-ghost ade-header-icon-btn ade-header-swarm-btn ${
                  swarmBoardOpen ? "ade-header-toggle-active is-active" : ""
                }`}
                data-testid="header-swarm-board-btn"
                aria-pressed={swarmBoardOpen}
                aria-label={tooltip}
                title={tooltip}
                onClick={() => {
                  if (swarmBoardOpen && onCloseSwarmBoard) {
                    onCloseSwarmBoard();
                  } else {
                    onOpenSwarmBoard(targetTab);
                  }
                }}
              >
                {swarmBoardOpen ? (
                  <PanelRightClose size={14} strokeWidth={1.85} aria-hidden="true" />
                ) : (
                  <PanelRightOpen size={14} strokeWidth={1.85} aria-hidden="true" />
                )}
                {badgeCount > 0 && (
                  <span className="ade-header-swarm-badge mono" aria-hidden="true">
                    {badgeCount}
                  </span>
                )}
              </button>
            );
          })()}
      </div>
    </header>
  );
});
