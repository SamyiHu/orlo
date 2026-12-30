import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Compass,
  FolderGit2,
  GitBranch,
  Loader2,
  LogIn,
  MessageSquare,
  Play,
  RefreshCw,
  ScanSearch,
  Server,
  SquareTerminal,
  Workflow,
} from "lucide-react";
import {
  AgentComposer,
  type ConfigOptionItem,
  type ContextChip,
  type SlashCommandDef,
} from "../../components/AgentComposer";
import { LiveElapsedBadge } from "../../components/LiveElapsedBadge";
import { PluginDockBar, openPluginFloatingWindow } from "../../components/PluginDockBar";
import { PluginWidgetCard } from "../../components/PluginMiniWidget";
import { HolidayComposerDecor } from "../../components/HolidaySnowLayer";
import { ProjectPickerPopover } from "../../components/ProjectPickerPopover";
import { SelectPopover } from "../../components/SelectPopover";
import { UsageAnalyticsBoard } from "../../components/UsageAnalyticsBoard";
import { OrchestratorProfileIcon } from "../../utils/orchestratorIcons";
import type { StudioTab } from "../../stores/graphStore";
import { resolveBubbleEnabled } from "../../stores/pluginUiStore";
import { NO_PROJECT_ID, useWorkbenchStore } from "../../stores/workbenchStore";
import type {
  ChatAttachment,
  McpServerConfig,
  OrchestratorProfile,
  PluginInfo,
  ProjectInfo,
  SupervisorSessionSummary,
  WorkflowMeta,
} from "../../types";
import {
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type HolidayThemeId,
  type HomeLayoutPreset,
  type SendShortcutMode,
} from "../../utils/uiPrefs";
import { measureRelativeBox } from "../../utils/measureOffset";
import { formatRelativeTimeI18n, localizeOrchestratorProfile, useI18n } from "../../i18n";
import { getHeroStarters, type HeroStarterItem } from "./constants";

/*
 * Constraint Brief (Workflow B · Refactoring UI & Orlo Design System):
 * - Primary focus: Composer input & active workspace scope (1 primary action: send).
 * - Secondary: Starter prompts / recent sessions & workflows ledger.
 * - Tertiary: Supporting metadata (branch, relative timestamps, keyboard hint).
 * - Tokens: --bg-panel, --surface-rail, --surface-card, --border, --border-subtle,
 *   --text, --text-secondary, --text-muted, --accent, --radius-card, --radius-pill.
 * - Hard rules: uniform 1px borders (zero thick border-left accents), text-wrap: balance
 *   on h1, single-line nowrap pills/badges, @container responsive grids.
 */

export interface DailyHomeStageProps {
  homeLayout: HomeLayoutPreset;
  holidayTheme?: HolidayThemeId | null;
  sendShortcut: SendShortcutMode;
  activeProject: ProjectInfo | null;
  projects: ProjectInfo[];
  setSelectedProjectId: (id: string) => void;
  onPickNewProjectFolder: () => void;
  useWorktreeForNew: boolean;
  setUseWorktreeForNew: (v: boolean) => void;
  orchProfiles: OrchestratorProfile[];
  orchProfileId: string;
  setOrchProfileId: (id: string) => void;
  mcpServers: McpServerConfig[];
  mcpPopoverOpen: boolean;
  setMcpPopoverOpen: React.Dispatch<React.SetStateAction<boolean>>;
  mcpPopoverRef: React.RefObject<HTMLDivElement | null>;
  mcpHoverPill: { y: number; h: number; visible: boolean; instant: boolean };
  setMcpHoverPill: React.Dispatch<
    React.SetStateAction<{ y: number; h: number; visible: boolean; instant: boolean }>
  >;
  onQuickToggleMcp: (srv: McpServerConfig) => Promise<void>;
  connectError: string;
  setConnectError: (err: string) => void;
  defaultPid: string;
  setPreferredProviderId: (pid: string) => void;
  configOptions?: ConfigOptionItem[];
  loadingModels?: boolean;
  onChangeConfig?: (configId: string, value: string, label?: string) => void;
  fallbackProviders: string[];
  isAuthErrorText: (txt: string) => boolean;
  onQuickAuthLogin: (pid: string) => Promise<void>;
  setActiveTab: (tab: StudioTab) => void;
  effectiveWorktreePath?: string;
  permissionControl: React.ReactNode;
  connecting: boolean;
  draftKey?: string;
  composerDraft: string;
  setComposerDraft: React.Dispatch<React.SetStateAction<string>>;
  composerDraftChips?: ContextChip[];
  setComposerDraftChips?: React.Dispatch<React.SetStateAction<ContextChip[]>>;
  composerDraftAttachments?: ChatAttachment[];
  setComposerDraftAttachments?: React.Dispatch<React.SetStateAction<ChatAttachment[]>>;
  enrichedSlashCommands: SlashCommandDef[];
  onSlashCommand: (cmd: string, args: string, chips: ContextChip[]) => boolean | void | Promise<boolean | void>;
  onCreateAndSend: (
    composed: string,
    raw: string,
    chips: ContextChip[],
    overrideProviderId?: string,
    attachments?: ChatAttachment[]
  ) => Promise<void>;
  onStop: () => void;
  uiPlugins: PluginInfo[];
  threadKey: string;
  pinnedPlugins: PluginInfo[];
  bubbleEnabledMap: Record<string, boolean>;
  unpinWidgetInThread: (threadKey: string, pluginId: string) => void;
  setBubbleEnabled: (pluginId: string, enabled: boolean) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
  threads: SupervisorSessionSummary[];
  workflows: WorkflowMeta[];
  selectThread: (sessionId: string) => void;
  openLaunchModal: (wfId: string) => void;
  diffFilesCount: number;
  diffCurrentBranch: string;
  onOpenDiffDrawer: () => void;
  onToggleTerminal: () => void;
}

function renderStarterIcon(id: HeroStarterItem["id"], size = 13) {
  switch (id) {
    case "structure":
      return <Compass size={size} />;
    case "workflows":
      return <Workflow size={size} />;
    case "diagnose":
      return <ScanSearch size={size} />;
    case "worktree":
      return <GitBranch size={size} />;
  }
}

function formatCompactAgo(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  const days = Math.floor(diff / 86400);
  if (days < 14) return `${days}天前`;
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function shortProvider(pid?: string): string {
  if (!pid) return "acp";
  return pid.replace(/-acp$/i, "");
}

export const DailyHomeStage: React.FC<DailyHomeStageProps> = ({
  homeLayout,
  holidayTheme = null,
  sendShortcut,
  activeProject,
  projects,
  setSelectedProjectId,
  onPickNewProjectFolder,
  useWorktreeForNew,
  setUseWorktreeForNew,
  orchProfiles,
  orchProfileId,
  setOrchProfileId,
  mcpServers,
  mcpPopoverOpen,
  setMcpPopoverOpen,
  mcpPopoverRef,
  mcpHoverPill,
  setMcpHoverPill,
  onQuickToggleMcp,
  connectError,
  setConnectError,
  defaultPid,
  setPreferredProviderId,
  configOptions = [],
  loadingModels = false,
  onChangeConfig,
  fallbackProviders,
  isAuthErrorText,
  onQuickAuthLogin,
  setActiveTab,
  effectiveWorktreePath,
  permissionControl,
  connecting,
  draftKey,
  composerDraft,
  setComposerDraft,
  composerDraftChips,
  setComposerDraftChips,
  composerDraftAttachments,
  setComposerDraftAttachments,
  enrichedSlashCommands,
  onSlashCommand,
  onCreateAndSend,
  onStop,
  uiPlugins,
  threadKey,
  pinnedPlugins,
  bubbleEnabledMap,
  unpinWidgetInThread,
  setBubbleEnabled,
  showToast,
  threads,
  workflows,
  selectThread,
  openLaunchModal,
  diffFilesCount,
  diffCurrentBranch,
  onOpenDiffDrawer,
  onToggleTerminal,
}) => {
  const { locale, t, pick } = useI18n();
  const heroStarters = getHeroStarters(locale);
  const agMarkGradId = `ade-ag-mark-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const archivedThreadIds = useWorkbenchStore((s) => s.archivedThreadIds);

  const recentThreads = useMemo(() => {
    const archivedSet = new Set(archivedThreadIds);
    const live = threads.filter((tr) => !archivedSet.has(tr.session_id));
    const scoped = activeProject?.id
      ? live.filter((tr) => tr.project_id === activeProject.id)
      : live;
    const pool = scoped.length > 0 ? scoped : live;
    return pool.slice(0, 4);
  }, [threads, archivedThreadIds, activeProject?.id]);

  const recentScopeIsProject = useMemo(() => {
    if (!activeProject?.id) return false;
    const archivedSet = new Set(archivedThreadIds);
    return threads.some((tr) => !archivedSet.has(tr.session_id) && tr.project_id === activeProject.id);
  }, [threads, archivedThreadIds, activeProject?.id]);

  const sendHintLabel = sendShortcut === "ctrl_enter" ? t("daily.sendHintCtrlEnter") : t("daily.sendHintEnter");
  const mcpListRef = useRef<HTMLDivElement | null>(null);
  const [homePrefs, setHomePrefs] = useState(() => loadUiPrefs());

  useEffect(() => subscribeUiPrefs((next) => setHomePrefs(next)), []);

  const showHomeUsageBoard = homePrefs.showHomeUsageBoard;
  const activeModelHint = useMemo(() => {
    const modelOpt = configOptions.find(
      (opt) => opt.id === "model" || opt.category === "model"
    );
    return modelOpt?.currentValue || "";
  }, [configOptions]);

  const handleHideHomeUsageBoard = () => {
    saveUiPrefs({ showHomeUsageBoard: false });
    showToast(
      pick(
        "已隐藏主页用量入口，可在「设置 → 用量看板」随时重新开启",
        "Hidden on Home. Re-enable anytime in Settings → Usage & Cost."
      ),
      "info"
    );
  };

  const renderHomeUsageBoard = () => {
    if (!showHomeUsageBoard) return null;
    return (
      <UsageAnalyticsBoard
        variant="home"
        homeLayout={homeLayout}
        providerId={defaultPid}
        modelName={activeModelHint}
        pinnedQuotaKey={homePrefs.pinnedQuotaKey}
        onHideFromHome={handleHideHomeUsageBoard}
      />
    );
  };

  const renderScopeControls = (mode: "centered" | "inline" | "docked" = "centered") => {
    const popoverDir = mode === "docked" ? "up" : "down";
    return (
      <div className={`ade-hero-options is-${mode}`}>
        <div
          className="ade-opt-chip is-project-chip"
          style={{ padding: "0 4px" }}
          title={t("daily.scopeTip")}
        >
          <ProjectPickerPopover
            size="pill"
            preferDirection={popoverDir}
            style={{
              border: "none",
              background: "transparent",
              boxShadow: "none",
              height: 22,
              padding: "0 4px",
            }}
            projects={projects}
            selectedProjectId={activeProject?.id || NO_PROJECT_ID}
            onSelectProject={(val) => setSelectedProjectId(val)}
            onPickNewFolder={onPickNewProjectFolder}
          />
        </div>

        {activeProject?.is_git && (
          <button
            type="button"
            className={`ade-opt-chip toggle is-worktree-chip ${useWorktreeForNew ? "active" : ""}`}
            title={t("daily.worktreeTip")}
            onClick={() => setUseWorktreeForNew(!useWorktreeForNew)}
          >
            <GitBranch size={12} />
            <span className="ade-opt-chip-label">{useWorktreeForNew ? t("daily.worktreeBranch") : t("daily.currentDir")}</span>
          </button>
        )}

        {orchProfiles.length > 0 && (() => {
          const curProf = orchProfiles.find((p) => p.id === orchProfileId);
          return (
            <div
              className="ade-opt-chip is-orch-chip"
              style={{ padding: "0 4px 0 8px" }}
              title={pick("选择多 ACP 模型编排模式", "Select multi-ACP orchestration profile")}
            >
              <OrchestratorProfileIcon
                icon={curProf?.icon}
                mode={curProf?.mode}
                size={12}
                style={{ color: orchProfileId !== "single" ? "var(--accent)" : undefined }}
              />
              <SelectPopover
                size="pill"
                preferDirection={popoverDir}
                minMenuWidth={280}
                maxMenuWidth={380}
                ariaLabel={pick("选择模型编排模式", "Select orchestration profile")}
                style={{
                  border: "none",
                  background: "transparent",
                  boxShadow: "none",
                  height: 22,
                  padding: "0 4px",
                }}
                value={orchProfileId}
                options={orchProfiles.map((p) => {
                  const loc = localizeOrchestratorProfile(p, locale);
                  return {
                    value: p.id,
                    label: loc.name,
                    shortLabel: loc.name.replace(/[（(][^）)]*[）)]/g, "").trim() || loc.name,
                    subtitle: loc.description,
                    icon: <OrchestratorProfileIcon icon={p.icon} mode={p.mode} size={13} />,
                  };
                })}
                onChange={(val) => setOrchProfileId(val)}
              />
            </div>
          );
        })()}

        {mcpServers.length > 0 && (
          <div ref={mcpPopoverRef} className="ade-mcp-chip-wrap" style={{ position: "relative" }}>
            <button
              type="button"
              className={`ade-opt-chip toggle is-mcp-chip ${mcpPopoverOpen ? "is-open" : ""}`}
              data-testid="daily-mcp-toggle-chip"
              aria-expanded={mcpPopoverOpen}
              aria-haspopup="menu"
              title={pick("按需开关挂载给 Agent 的 MCP 服务", "Toggle MCP servers mounted for the Agent")}
              onClick={() => {
                setMcpHoverPill((p) => ({ ...p, visible: false, instant: true }));
                setMcpPopoverOpen((v) => !v);
              }}
            >
              <Server size={12} />
              <span>
                <span className="ade-mcp-word">MCP </span>
                <span className="mono">
                  {mcpServers.filter((s) => s.enabled).length}/{mcpServers.length}
                </span>
              </span>
              <ChevronDown size={11} className="sp-chevron" />
            </button>
            {mcpPopoverOpen && (
              <div
                className={`ade-mcp-popover ${mode === "docked" ? "is-above" : ""}`}
                data-testid="daily-mcp-popover"
                role="menu"
              >
                <div className="ade-mcp-popover-head">
                  <strong>{pick("MCP 工具挂载开关", "Mounted MCP Servers")}</strong>
                  <span>{pick("新会话与重连时生效", "Applies on new chat & reconnect")}</span>
                </div>
                <div
                  ref={mcpListRef}
                  className="ade-mcp-popover-list"
                  onMouseLeave={() =>
                    setMcpHoverPill((p) => (p.visible ? { ...p, visible: false } : p))
                  }
                >
                  <span
                    aria-hidden="true"
                    className={`sp-hover-pill ${mcpHoverPill.instant ? "is-instant" : ""}`}
                    style={{
                      opacity: mcpHoverPill.visible ? 1 : 0,
                      height: mcpHoverPill.h,
                      transform: `translate3d(0, ${mcpHoverPill.y}px, 0)`,
                    }}
                  />
                  {mcpServers.map((srv) => (
                    <div
                      key={srv.name}
                      className="ade-mcp-popover-row"
                      onMouseEnter={(e) => {
                        const box = measureRelativeBox(e.currentTarget, mcpListRef.current);
                        if (!box || box.height <= 0) return;
                        setMcpHoverPill((prev) => ({
                          y: Math.max(0, Math.round(box.y)),
                          h: Math.round(box.height),
                          visible: true,
                          instant: !prev.visible,
                        }));
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="ade-mcp-popover-name" title={srv.label || srv.name}>
                          {srv.label || srv.name}
                        </div>
                        <div className="ade-mcp-popover-cmd mono">{srv.name}</div>
                      </div>
                      {srv.builtin ? (
                        <span className="ade-dir-tag accent">{pick("内置", "Built-in")}</span>
                      ) : (
                        <label
                          className="ade-switch"
                          title={srv.enabled ? pick("已启用", "Enabled") : pick("已停用", "Disabled")}
                        >
                          <input
                            type="checkbox"
                            data-testid={`daily-mcp-switch-${srv.name}`}
                            checked={srv.enabled}
                            onChange={() => void onQuickToggleMcp(srv)}
                          />
                        </label>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderConnectError = () => {
    if (!connectError) return null;
    return (
      <div className="agent-error-card" style={{ width: "100%", textAlign: "left" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontWeight: 600,
            color: "var(--danger)",
          }}
        >
          <AlertCircle size={14} />
          <span>{pick(`连接 ${defaultPid} 失败`, `Failed to connect to ${defaultPid}`)}</span>
        </div>
        <div
          className="mono"
          style={{ fontSize: 11.5, color: "var(--text-muted)", overflowWrap: "anywhere" }}
        >
          {connectError}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {isAuthErrorText(connectError) && (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={() => void onQuickAuthLogin(defaultPid)}
            >
              <LogIn size={11} />
              <span>{pick("检查登录 / 一键登录", "Check / Sign In")}</span>
            </button>
          )}
          {fallbackProviders.slice(0, 2).map((alt) => (
            <button
              key={alt}
              type="button"
              className="btn btn-xs btn-tinted"
              onClick={() => {
                setPreferredProviderId(alt);
                setConnectError("");
              }}
            >
              <RefreshCw size={11} />
              <span>{pick(`切换至 ${alt}`, `Switch to ${alt}`)}</span>
            </button>
          ))}
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setActiveTab("plugins")}
          >
            <span>{pick("前往引擎诊断", "Engine Diagnostics")}</span>
          </button>
        </div>
      </div>
    );
  };

  const renderPinnedWidgets = (isHome = true) => {
    if (pinnedPlugins.length === 0) return null;
    return (
      <div className={`ade-pinned-widgets-stack ${isHome ? "is-home" : ""}`}>
        {pinnedPlugins.map((p) => {
          const pid = p.tool_id || p.id || "";
          const isBubbleOn = resolveBubbleEnabled(p, bubbleEnabledMap);
          return (
            <PluginWidgetCard
              key={pid}
              plugin={p}
              mode="inline"
              isPinned
              isBubbleOn={isBubbleOn}
              onTogglePin={() => unpinWidgetInThread(threadKey, pid)}
              onToggleBubble={() => setBubbleEnabled(pid, !isBubbleOn)}
              onOpenFloating={() => openPluginFloatingWindow(p)}
              onClose={() => unpinWidgetInThread(threadKey, pid)}
              onShowToast={showToast}
            />
          );
        })}
      </div>
    );
  };

  const renderConnectingBar = () => {
    if (!connecting) return null;
    return (
      <div className="agent-thinking-bar" style={{ marginTop: 10 }}>
        <Loader2 size={13} className="spin" style={{ color: "var(--accent)", flexShrink: 0 }} />
        <span>{pick(`正在连接本机 ${defaultPid} 并初始化工作区会话…`, `Connecting to local ${defaultPid} and initializing session…`)}</span>
        <LiveElapsedBadge
          active={connecting}
          className="mono"
          style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-subtle)" }}
        />
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          style={{ marginLeft: 8, color: "var(--danger)" }}
          onClick={onStop}
        >
          {pick("取消连接", "Cancel")}
        </button>
      </div>
    );
  };

  const renderComposer = (variant: "hero" | "main", placeholder: string) => (
    <AgentComposer
      variant={variant}
      contextMode="thread"
      projectId={activeProject?.id}
      worktreePath={effectiveWorktreePath}
      autoAttachSelectedNode={false}
      placeholder={placeholder}
      providerId={defaultPid}
      onChangeProvider={(pid) => {
        setPreferredProviderId(pid);
        setConnectError("");
      }}
      configOptions={configOptions}
      loadingModels={loadingModels || connecting}
      onChangeConfig={onChangeConfig}
      extraFooterLeft={permissionControl}
      turning={connecting}
      disabled={connecting}
      draftKey={draftKey}
      draftText={composerDraft}
      onDraftTextChange={setComposerDraft}
      draftChips={composerDraftChips}
      onDraftChipsChange={setComposerDraftChips}
      draftAttachments={composerDraftAttachments}
      onDraftAttachmentsChange={setComposerDraftAttachments}
      slashCommands={enrichedSlashCommands}
      onSlashCommand={onSlashCommand}
      onSend={(composed, raw, chips, attachments) => {
        setComposerDraft("");
        setComposerDraftChips?.([]);
        setComposerDraftAttachments?.([]);
        void onCreateAndSend(composed, raw, chips, undefined, attachments);
      }}
      onStop={onStop}
    />
  );

  const renderBrandGlyph = (size = 46, className = "ade-ag-brand-glyph") => (
    <div className={className} aria-hidden="true">
      <svg viewBox="0 0 64 64" width={size} height={size} fill="none">
        <defs>
          <linearGradient id={agMarkGradId} x1="12" y1="10" x2="52" y2="54" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.42" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.1" />
          </linearGradient>
        </defs>
        <path
          d="M14.5 18L28.5 32L14.5 46"
          stroke={`url(#${agMarkGradId})`}
          strokeWidth="6.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M22.5 25.5A14.2 14.2 0 1 1 26.2 43.2"
          stroke={`url(#${agMarkGradId})`}
          strokeWidth="6.2"
          strokeLinecap="round"
        />
        <circle cx="49.5" cy="32" r="5" fill={`url(#${agMarkGradId})`} />
      </svg>
    </div>
  );

  const renderIntegratedConsole = (
    variant: "classic" | "antigravity" | "codex" | "docked",
    composerVariant: "hero" | "main",
    placeholder: string
  ) => {
    const scopeMode = variant === "classic" ? "inline" : "docked";
    return (
      <div
        className={`ade-home-console is-${variant}`}
        data-holiday-frame={holidayTheme || undefined}
      >
        {holidayTheme && <HolidayComposerDecor theme={holidayTheme} />}
        <div className="ade-home-console-bar">
          {renderScopeControls(scopeMode)}
          {(showHomeUsageBoard || uiPlugins.length > 0) && (
            <div className="ade-home-console-actions">
              {renderHomeUsageBoard()}
              {uiPlugins.length > 0 && (
                <div className="ade-home-console-plugins">
                  <PluginDockBar threadKey={threadKey} triggerOnly onShowToast={showToast} />
                </div>
              )}
            </div>
          )}
        </div>
        <div className="ade-home-console-composer">
          {renderComposer(composerVariant, placeholder)}
        </div>
      </div>
    );
  };

  // =========================================================================
  // Layout 4: Pure Docked (Distraction-Free Bottom Composer)
  // =========================================================================
  if (homeLayout === "docked") {
    return (
      <div
        key="home-docked"
        className="ade-bottom-layout-stage layout-docked ade-home-stage-enter"
        data-testid="daily-home-stage"
        data-home-layout="docked"
      >
        <div className="ade-docked-canvas">
          <div className="ade-docked-center is-pure">
            {renderBrandGlyph(36, "ade-docked-brand-glyph")}

            <div className="ade-docked-status-pill">
              <span
                className={`ade-docked-status-dot ${
                  activeProject?.is_git && diffFilesCount > 0 ? "has-changes" : ""
                }`}
                aria-hidden="true"
              />
              <FolderGit2 size={12} />
              <span className="ade-docked-status-name">
                {activeProject ? activeProject.name : t("daily.noProject")}
              </span>
              {activeProject?.is_git && diffCurrentBranch && (
                <>
                  <span className="ade-docked-sep" aria-hidden="true">·</span>
                  <span className="mono">{diffCurrentBranch}</span>
                </>
              )}
              <span className="ade-docked-sep" aria-hidden="true">·</span>
              <span className="mono">{shortProvider(defaultPid)}</span>
            </div>

            <p className="ade-docked-quiet-hint">
              {pick("在下方输入任务开始 · / 指令 · @ 上下文 · Ctrl+K 检索", "Type below to begin · / commands · @ context · Ctrl+K search")}
            </p>

            {renderConnectError()}
          </div>
        </div>

        <div className="ade-composer-dock is-home-docked">
          <div className="ade-composer-dock-inner is-docked">
            {renderPinnedWidgets(false)}
            {renderIntegratedConsole(
              "docked",
              "main",
              t("daily.composerPlaceholder")
            )}
            {renderConnectingBar()}
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // Layout 2: Antigravity Minimal (Centered Brand Mark & Greeting + Borderless Prompt List + Bottom Console)
  // =========================================================================
  if (homeLayout === "antigravity") {
    return (
      <div
        key="home-antigravity"
        className="ade-bottom-layout-stage layout-antigravity ade-home-stage-enter"
        data-testid="daily-home-stage"
        data-home-layout="antigravity"
      >
        <div className="ade-ag-upper-scroll">
          <div className="ade-ag-center">
            {renderBrandGlyph(46, "ade-ag-brand-glyph")}
            <h1 className="ade-ag-greeting">{pick("你好，接下来做什么？", "Hi, what shall we work on?")}</h1>
            {renderConnectError()}
          </div>
        </div>

        <div className="ade-composer-dock is-home-antigravity">
          <div className="ade-composer-dock-inner is-antigravity">
            {renderPinnedWidgets(false)}

            <div
              className="ade-ag-prompts"
              aria-label={pick("快捷指令", "Quick Starters")}
            >
              {heroStarters.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="ade-ag-prompt-row"
                  disabled={connecting}
                  title={card.desc}
                  onClick={() => void onCreateAndSend(card.prompt, card.prompt, [])}
                >
                  <span className={`ade-ag-prompt-ico is-${card.id}`}>
                    {renderStarterIcon(card.id, 15)}
                  </span>
                  <span className="ade-ag-prompt-label">{card.title}</span>
                </button>
              ))}
            </div>

            {renderIntegratedConsole(
              "antigravity",
              "main",
              t("daily.composerPlaceholder")
            )}

            {renderConnectingBar()}
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // Layout 3: Codex Workbench (Upper Left-Aligned Command Board + Bottom Dock)
  // =========================================================================
  if (homeLayout === "codex") {
    const showRecentThreads = recentThreads.length > 0;
    const quickWorkflows = workflows.slice(0, 4);

    return (
      <div
        key="home-codex"
        className="ade-bottom-layout-stage layout-codex ade-home-stage-enter"
        data-testid="daily-home-stage"
        data-home-layout="codex"
      >
        <div className="ade-codex-upper-scroll">
          <div className="ade-codex-upper-inner">
            <div className="ade-codex-head">
              <div className="ade-codex-title-group">
                <div className="ade-codex-eyebrow">
                  <FolderGit2 size={12.5} />
                  <span className="ade-codex-eyebrow-name" title={activeProject?.path || t("daily.noProject")}>
                    {activeProject ? activeProject.name : t("daily.noProject")}
                  </span>
                  <span className="ade-codex-git-sep" aria-hidden="true">·</span>
                  <span className="mono">{shortProvider(defaultPid)}</span>
                </div>
                <h1 className="ade-hero-title is-codex">{pick("开始新编码任务", "Start a new engineering task")}</h1>
              </div>
              {activeProject?.is_git && (
                <button
                  type="button"
                  className={`ade-codex-git-pill ${diffFilesCount > 0 ? "has-changes" : ""}`}
                  title={t("daily.openDiff")}
                  onClick={onOpenDiffDrawer}
                >
                  <span className="ade-codex-git-dot" aria-hidden="true" />
                  <GitBranch size={12} />
                  <span className="mono">{diffCurrentBranch || "main"}</span>
                  <span className="ade-codex-git-sep" aria-hidden="true">·</span>
                  <span>
                    {diffFilesCount > 0 ? (
                      <>
                        <span className="mono">{diffFilesCount}</span> {pick("项变更", "changes")}
                      </>
                    ) : (
                      pick("无变更", "Clean")
                    )}
                  </span>
                </button>
              )}
            </div>

            {renderConnectError()}

            <div className="ade-codex-board">
              <section className="ade-codex-ledger" aria-label={pick("快捷任务", "Quick Tasks")}>
                <div className="ade-codex-ledger-head">
                  <span className="ade-codex-ledger-title">{pick("快捷任务", "Quick Tasks")}</span>
                  <span className="ade-codex-ledger-meta mono">{heroStarters.length}</span>
                </div>
                <div className="ade-codex-ledger-list">
                  {heroStarters.map((card) => (
                    <button
                      key={card.id}
                      type="button"
                      className="ade-codex-row"
                      disabled={connecting}
                      title={card.desc}
                      onClick={() => void onCreateAndSend(card.prompt, card.prompt, [])}
                    >
                      <span className={`ade-codex-row-ico is-${card.id}`}>
                        {renderStarterIcon(card.id, 14)}
                      </span>
                      <span className="ade-codex-row-main">
                        <span className="ade-codex-row-title" title={card.title}>
                          {card.title}
                        </span>
                        <span className="ade-codex-row-sub" title={card.desc}>
                          {card.desc}
                        </span>
                      </span>
                      <ChevronRight size={13} className="ade-codex-row-arrow" />
                    </button>
                  ))}
                </div>
              </section>

              <section
                className="ade-codex-ledger"
                aria-label={
                  showRecentThreads ? t("daily.recentChats") : quickWorkflows.length > 0 ? t("daily.quickWorkflows") : pick("快捷工具", "Quick Tools")
                }
              >
                <div className="ade-codex-ledger-head">
                  <span className="ade-codex-ledger-title">
                    {showRecentThreads
                      ? t("daily.recentChats")
                      : quickWorkflows.length > 0
                      ? t("daily.quickWorkflows")
                      : pick("快捷工作台", "Quick Tools")}
                  </span>
                  <span className="ade-codex-ledger-meta">
                    {showRecentThreads
                      ? recentScopeIsProject && activeProject
                        ? activeProject.name
                        : t("common.all")
                      : quickWorkflows.length > 0
                      ? `${workflows.length}`
                      : pick("本地", "Local")}
                  </span>
                </div>
                <div className="ade-codex-ledger-list">
                  {showRecentThreads ? (
                    recentThreads.map((tr) => {
                      const title = tr.title || pick("未命名会话", "Untitled Chat");
                      const ago = formatRelativeTimeI18n(tr.updated_at || tr.created_at, locale);
                      return (
                        <button
                          key={tr.session_id}
                          type="button"
                          className="ade-codex-row"
                          onClick={() => selectThread(tr.session_id)}
                        >
                          <span className="ade-codex-row-ico">
                            <MessageSquare size={13.5} />
                          </span>
                          <span className="ade-codex-row-main">
                            <span className="ade-codex-row-title" title={title}>
                              {title}
                            </span>
                            <span className="ade-codex-row-sub mono">
                              {shortProvider(tr.provider_id)}
                              {ago ? ` · ${ago}` : ""}
                            </span>
                          </span>
                          <ArrowUpRight size={13} className="ade-codex-row-arrow" />
                        </button>
                      );
                    })
                  ) : quickWorkflows.length > 0 ? (
                    quickWorkflows.map((wf) => (
                      <button
                        key={wf.id}
                        type="button"
                        className="ade-codex-row"
                        onClick={() => openLaunchModal(wf.id)}
                      >
                        <span className="ade-codex-row-ico">
                          <Play size={13} />
                        </span>
                        <span className="ade-codex-row-main">
                          <span className="ade-codex-row-title" title={wf.name || wf.id}>
                            {wf.name || wf.id}
                          </span>
                          <span className="ade-codex-row-sub mono" title={wf.description || wf.id}>
                            {wf.id}
                          </span>
                        </span>
                        <ChevronRight size={13} className="ade-codex-row-arrow" />
                      </button>
                    ))
                  ) : (
                    <>
                      <button
                        type="button"
                        className="ade-codex-row"
                        disabled={connecting}
                        onClick={() =>
                          void onCreateAndSend(
                            pick(
                              "请审阅当前工作区的未提交变更（git diff），指出潜在 Bug、并发或安全风险。",
                              "Review uncommitted workspace changes (git diff) and highlight potential bugs, concurrency, or security risks."
                            ),
                            pick("审阅当前工作区未提交变更", "Review uncommitted workspace changes"),
                            []
                          )
                        }
                      >
                        <span className="ade-codex-row-ico">
                          <ScanSearch size={13.5} />
                        </span>
                        <span className="ade-codex-row-main">
                          <span className="ade-codex-row-title">{pick("代码审阅", "Code Review")}</span>
                          <span className="ade-codex-row-sub mono">/review · git diff</span>
                        </span>
                        <ChevronRight size={13} className="ade-codex-row-arrow" />
                      </button>
                      <button
                        type="button"
                        className="ade-codex-row"
                        onClick={onToggleTerminal}
                      >
                        <span className="ade-codex-row-ico">
                          <SquareTerminal size={13.5} />
                        </span>
                        <span className="ade-codex-row-main">
                          <span className="ade-codex-row-title">{pick("打开本地终端", "Open Terminal")}</span>
                          <span className="ade-codex-row-sub mono">Ctrl+`</span>
                        </span>
                        <ChevronRight size={13} className="ade-codex-row-arrow" />
                      </button>
                      <button
                        type="button"
                        className="ade-codex-row"
                        onClick={() => setActiveTab("studio")}
                      >
                        <span className="ade-codex-row-ico">
                          <Workflow size={13.5} />
                        </span>
                        <span className="ade-codex-row-main">
                          <span className="ade-codex-row-title">{pick("打开工作流画布", "Open Workflow Studio")}</span>
                          <span className="ade-codex-row-sub mono">/studio · DAG</span>
                        </span>
                        <ChevronRight size={13} className="ade-codex-row-arrow" />
                      </button>
                    </>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>

        <div className="ade-composer-dock is-home-codex">
          <div className="ade-composer-dock-inner">
            {renderPinnedWidgets(false)}
            {renderIntegratedConsole(
              "codex",
              "main",
              t("daily.composerPlaceholder")
            )}
            <div className="ade-codex-foot-bar">
              <div className="ade-codex-foot-hints mono">
                <span>{sendHintLabel}</span>
                <span aria-hidden="true">·</span>
                <span>{pick("@ 引用文件", "@ mention files")}</span>
                <span aria-hidden="true">·</span>
                <span>{pick("/ 指令", "/ commands")}</span>
              </div>
            </div>
            {renderConnectingBar()}
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // Layout 1: Classic Centered (Centered Editorial Hero + Unified Console + 2x2 Cards)
  // =========================================================================
  return (
    <div
      key="home-classic"
      className="ade-hero-stage layout-classic ade-home-stage-enter"
      data-testid="daily-home-stage"
      data-home-layout="classic"
    >
      <div className="ade-hero-inner">
        <div className="ade-hero-head">
          {renderBrandGlyph(38, "ade-classic-brand-glyph")}
          <h1 className="ade-hero-title">{t("daily.greetingTitle")}</h1>
          <p className="ade-hero-sub">
            {activeProject ? (
              pick(
                `协作读写项目文件、${activeProject.is_git ? "按需切出独立分支、" : ""}调用本地工具与工作流`,
                `Collaborate on repo files, ${activeProject.is_git ? "spin up isolated branches, " : ""}and run local tools & workflows`
              )
            ) : (
              t("daily.greetingSub")
            )}
          </p>
        </div>

        {renderConnectError()}

        <div className="ade-hero-composer">
          {renderIntegratedConsole(
            "classic",
            "hero",
            t("daily.composerPlaceholder")
          )}
          {renderPinnedWidgets(true)}
          {renderConnectingBar()}
        </div>

        <div className="ade-starter-grid">
          {heroStarters.map((card) => (
            <button
              key={card.id}
              type="button"
              className="ade-starter-card"
              disabled={connecting}
              title={card.desc}
              onClick={() => void onCreateAndSend(card.prompt, card.prompt, [])}
            >
              <span className={`ade-starter-ico is-${card.id}`}>
                {renderStarterIcon(card.id, 15)}
              </span>
              <span className="ade-starter-body">
                <span className="ade-starter-title">{card.title}</span>
                <span className="ade-starter-desc">{card.desc}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
