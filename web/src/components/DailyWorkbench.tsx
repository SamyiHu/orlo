import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectPopover } from "./SelectPopover";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import { ProjectPickerPopover } from "./ProjectPickerPopover";
import { ContextUsageBar } from "./ContextUsagePopover";
import { AssistantMessageItem } from "./AssistantMessageItem";
import { VirtualizedDiffNavList } from "./VirtualizedDiffNavList";
import type { DiffFileDetail } from "./DiffReviewPane";
import { formatDiffCommentsMarkdown, type DiffInlineComment } from "../utils/diffComments";
import { WorktreeMergeModal } from "./WorktreeMergeModal";
import { MarkdownSplitPane, type SplitMarkdownDoc } from "./MarkdownSplitPane";
import { BackgroundTaskSplitPane } from "./BackgroundTaskSplitPane";
import { SubSessionView } from "./SubSessionView";
import { TurnTraceGroup, groupMessagesForRender } from "./TurnTraceGroup";
import type { CodePreviewTarget } from "./CodePreviewSplitPane";
import { UserMessageContextChips } from "./UserMessageContextChips";
import { HarnessAvatar } from "./HarnessAvatar";
import { contextItemsToChips, parseUserMessageContent } from "../utils/userMessageContext";

const DiffReviewPane = lazy(() =>
  import("./DiffReviewPane").then((m) => ({ default: m.DiffReviewPane }))
);
const CanvasSplitPane = lazy(() =>
  import("./CanvasSplitPane").then((m) => ({ default: m.CanvasSplitPane }))
);
const TerminalDrawer = lazy(() =>
  import("./TerminalDrawer").then((m) => ({ default: m.TerminalDrawer }))
);
const CodePreviewSplitPane = lazy(() =>
  import("./CodePreviewSplitPane").then((m) => ({ default: m.CodePreviewSplitPane }))
);
import { TurnMinimap, stripMarkdownForPreview, type TurnMinimapItem } from "../features/daily/TurnMinimap";
import {
  AlertCircle,
  ArrowUp,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ArrowRight,
  Edit3,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  KeyRound,
  Loader2,
  LogIn,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  Workflow,
  Wrench,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { notifyDesktop } from "../utils/desktopNotify";
import { hasBlockingOverlay, isEditableOrTerminalTarget } from "../utils/keyboard";
import { isRecordingShortcut, matchesShortcut } from "../utils/shortcuts";
import {
  applyActiveThemeFromBackend,
  loadUiPrefs,
  resolveActiveHoliday,
  saveUiPrefs,
  setHolidayTestMode,
  subscribeUiPrefs,
  type BusySendMode,
  type ChatWidthPreset,
  type HolidayThemeId,
  type HomeLayoutPreset,
  type SendShortcutMode,
  type TraceDisplayMode,
} from "../utils/uiPrefs";
import { HolidayComposerDecor } from "./HolidaySnowLayer";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { NO_PROJECT_ID, useWorkbenchStore } from "../stores/workbenchStore";
import type {
  BackgroundTaskItem,
  ChatAttachment,
  DelegationItem,
  McpServerConfig,
  OrchestratorProfile,
  SupervisorMessage,
  SupervisorPermission,
  SupervisorSessionDetail,
} from "../types";
import {
  eventsToMessages,
  mergeSupervisorMessage,
  rawEventToMessage,
} from "../utils/supervisorEvents";
import { computeLiveHandoffSeed, type LiveProgressSnapshot } from "../utils/markdownStream";
import {
  AgentComposer,
  type ConfigOptionItem,
  type ContextChip,
  type SlashCommandDef,
} from "./AgentComposer";
import { PermissionApprovalCard } from "./PermissionApprovalCard";
import { PluginDockBar, openPluginFloatingWindow } from "./PluginDockBar";
import { PluginWidgetCard } from "./PluginMiniWidget";
import {
  isPluginUiCapable,
  matchPluginForToolName,
  resolveBubbleEnabled,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { useWindowStore } from "../stores/windowStore";
import { useI18n } from "../i18n";

import {
  getPolicyOptions,
  THREAD_SLASH_COMMANDS,
  deriveTitle,
} from "../features/daily/constants";
import { DailyHomeStage } from "../features/daily/DailyHomeStage";
import { DiffColorized, ToolCallCard } from "../features/daily/DailyMessageParts";
import { GitContextDrawer } from "../features/daily/GitContextDrawer";
import { SystemSwitchDivider } from "../features/daily/SystemSwitchDivider";
import { WorkbenchHeader } from "../features/daily/WorkbenchHeader";
import { useSlashCommands } from "../features/daily/useSlashCommands";
import {
  applyQueuedStateUpdate,
  samePermissionList,
  threadPermissionsCache,
  useThreadStream,
} from "../features/daily/useThreadStream";


function formatCompactAgo(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export const DailyWorkbench: React.FC = () => {
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const selectRun = useRunStore((s) => s.selectRun);

  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const setMode = useGraphStore((s) => s.setMode);

  const projects = useWorkbenchStore((s) => s.projects);
  const threads = useWorkbenchStore((s) => s.threads);
  const delegations = useWorkbenchStore((s) => s.delegations);
  const activeSubSessionId = useWorkbenchStore((s) => s.activeSubSessionId);
  const refreshDelegations = useWorkbenchStore((s) => s.refreshDelegations);
  const openSubSession = useWorkbenchStore((s) => s.openSubSession);
  const closeSubSession = useWorkbenchStore((s) => s.closeSubSession);
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const setSelectedProjectId = useWorkbenchStore((s) => s.setSelectedProjectId);
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const refreshAll = useWorkbenchStore((s) => s.refreshAll);
  const refreshThreads = useWorkbenchStore((s) => s.refreshThreads);
  const renameThread = useWorkbenchStore((s) => s.renameThread);
  const softDeleteThread = useWorkbenchStore((s) => s.softDeleteThread);
  const undoLastThreadDelete = useWorkbenchStore((s) => s.undoLastThreadDelete);
  const hasPendingThreadDelete = useWorkbenchStore((s) => s.hasPendingThreadDelete);
  const patchThreadTitle = useWorkbenchStore((s) => s.patchThreadTitle);
  const drawerOpen = useWorkbenchStore((s) => s.drawerOpen);
  const setDrawerOpen = useWorkbenchStore((s) => s.setDrawerOpen);
  const drawerTab = useWorkbenchStore((s) => s.drawerTab);
  const setDrawerTab = useWorkbenchStore((s) => s.setDrawerTab);
  const preferredProviderId = useWorkbenchStore((s) => s.preferredProviderId);
  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const preferredPermissionPolicy = useWorkbenchStore((s) => s.preferredPermissionPolicy);
  const setPreferredPermissionPolicy = useWorkbenchStore((s) => s.setPreferredPermissionPolicy);
  const useWorktreeForNew = useWorkbenchStore((s) => s.useWorktreeForNew);
  const setUseWorktreeForNew = useWorkbenchStore((s) => s.setUseWorktreeForNew);

  const providers = overview?.acp_providers || [];
  const preferredAvail = providers.find(
    (p) => (p.provider_id || p.id) === preferredProviderId && p.available
  );
  const overviewDefaultAvail = providers.find(
    (p) => (p.provider_id || p.id) === overview?.default_provider_id && p.available
  );
  const defaultPid =
    preferredAvail?.provider_id ||
    preferredAvail?.id ||
    overviewDefaultAvail?.provider_id ||
    overviewDefaultAvail?.id ||
    providers.find((p) => p.available)?.provider_id ||
    overview?.default_provider_id ||
    "agy-acp";

  // Active thread live state
  const [detail, setDetail] = useState<SupervisorSessionDetail | null>(null);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [visibleBlockCount, setVisibleBlockCount] = useState(40);
  const [hasMoreEarlier, setHasMoreEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [streamNonce, setStreamNonce] = useState(0);
  const [streamBuf, setStreamBuf] = useState("");
  const [thoughtBuf, setThoughtBuf] = useState("");
  const streamPendingRef = useRef("");
  const thoughtPendingRef = useRef("");
  const streamRafRef = useRef<number | null>(null);
  const [permissions, setPermissions] = useState<SupervisorPermission[]>([]);

  const flushPendingDeltas = useCallback(() => {
    streamRafRef.current = null;
    if (streamPendingRef.current) {
      const chunk = streamPendingRef.current;
      streamPendingRef.current = "";
      setStreamBuf((prev) => prev + chunk);
    }
    if (thoughtPendingRef.current) {
      const chunk = thoughtPendingRef.current;
      thoughtPendingRef.current = "";
      setThoughtBuf((prev) => prev + chunk);
    }
  }, []);

  const resetLiveBuffers = useCallback(() => {
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current);
      streamRafRef.current = null;
    }
    streamPendingRef.current = "";
    thoughtPendingRef.current = "";
  }, []);

  const [traceDisplayMode, setTraceDisplayMode] = useState<TraceDisplayMode>(
    () => loadUiPrefs().traceDisplayMode || "segmented"
  );
  const groupedBlocks = useMemo(
    () => groupMessagesForRender(messages, detail?.provider_id || defaultPid, traceDisplayMode),
    [messages, detail?.provider_id, defaultPid, traceDisplayMode]
  );
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [turning, setTurning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const lastCancelAtRef = useRef<number>(0);
  const connectAbortRef = useRef<AbortController | null>(null);
  const [connectError, setConnectError] = useState("");
  const [lastUserPrompt, setLastUserPrompt] = useState("");
  const [openThoughts, setOpenThoughts] = useState<Record<number, boolean>>({});
  const [liveSpeedState, setLiveSpeedState] = useState<{
    tps: number | null;
    streaming: boolean;
  }>({ tps: null, streaming: false });
  const handleLiveSpeedUpdate = useCallback((tps: number | null, streaming: boolean) => {
    setLiveSpeedState((prev) =>
      prev.tps === tps && prev.streaming === streaming ? prev : { tps, streaming }
    );
  }, []);

  // Seamless live-to-finalized assistant output handoff:
  // historical messages loaded via snapshot/pagination render immediately, while live replies
  // stream character-by-character and hand off seamlessly at the exact revealed offset without flash.
  const historicalAssistantKeysRef = useRef<Set<string>>(new Set());
  const lastLiveMsgProgressRef = useRef<LiveProgressSnapshot>({ text: "", revealedLen: 0 });
  const msgHandoffMapRef = useRef<Map<string, { seedLen: number; fromLive: boolean }>>(new Map());

  const handleSnapshotMessages = useCallback((initialMsgs: SupervisorMessage[]) => {
    const nextSet = new Set<string>();
    for (let i = 0; i < initialMsgs.length; i += 1) {
      const m = initialMsgs[i];
      if (m.role === "assistant" && m.id !== undefined && m.id !== null) {
        nextSet.add(String(m.id));
      }
    }
    historicalAssistantKeysRef.current = nextSet;
    lastLiveMsgProgressRef.current = { text: "", revealedLen: 0 };
    msgHandoffMapRef.current.clear();
  }, []);

  const handleLiveMsgRevealProgress = useCallback((text: string, revealedLen: number) => {
    lastLiveMsgProgressRef.current = { text, revealedLen };
  }, []);

  const handleLiveRevealScrollTick = useCallback(() => {
    const el = scrollRef.current;
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleCopyAssistantContent = useCallback(
    (content: string) => {
      void navigator.clipboard?.writeText(content);
      showToast("已复制回复内容", "ok");
    },
    [showToast]
  );


  // Drawer & widescreen Diff review state
  const [worktrees, setWorktrees] = useState<Array<{ path: string; branch?: string }>>([]);
  const [diffFiles, setDiffFiles] = useState<
    Array<{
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
    }>
  >([]);
  const [diffCurrentBranch, setDiffCurrentBranch] = useState<string>("");
  const [bgTasks, setBgTasks] = useState<BackgroundTaskItem[]>([]);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [steeringQueueId, setSteeringQueueId] = useState<string | null>(null);
  const [removingQueueId, setRemovingQueueId] = useState<string | null>(null);
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [selectedBgTaskId, setSelectedBgTaskId] = useState<string | null>(null);
  const [bgTaskSplitOpen, setBgTaskSplitOpen] = useState(false);
  const [bgTaskLayoutMode, setBgTaskLayoutMode] = useState<"split" | "full">("split");
  const [diffComments, setDiffComments] = useState<DiffInlineComment[]>([]);
  const [stagingBusy, setStagingBusy] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [committing, setCommitting] = useState(false);
  const [suggestingCommit, setSuggestingCommit] = useState(false);
  const [mergeTargetWtPath, setMergeTargetWtPath] = useState<string | null>(null);
  const [terminalOpen, setTerminalOpen] = useState<boolean>(false);
  const [terminalHeight, setTerminalHeight] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem("wf_terminal_height");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 150 && n <= 540 ? n : 230;
    } catch {
      return 230;
    }
  });
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [activeDiffDetail, setActiveDiffDetail] = useState<DiffFileDetail | null>(null);
  const [loadingFileDiff, setLoadingFileDiff] = useState(false);
  const [diffLayoutMode, setDiffLayoutMode] = useState<"split" | "full">("split");
  const [selectedCanvasWfId, setSelectedCanvasWfId] = useState<string | null>(null);
  const [canvasLayoutMode, setCanvasLayoutMode] = useState<"split" | "full">("split");
  const [splitDocs, setSplitDocs] = useState<SplitMarkdownDoc[]>([]);
  const [activeSplitDocId, setActiveSplitDocId] = useState<string | null>(null);
  const [mdLayoutMode, setMdLayoutMode] = useState<"split" | "full">("split");
  const [previewFileTarget, setPreviewFileTarget] = useState<CodePreviewTarget | null>(null);
  const [codePreviewLayoutMode, setCodePreviewLayoutMode] = useState<"split" | "full">("split");
  const prevTermRef = useRef<{ open: boolean; height: number }>({ open: false, height: terminalHeight });
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const splitHostRef = useRef<HTMLDivElement | null>(null);
  const splitCloseTimerRef = useRef<number | null>(null);
  const prevSplitActiveRef = useRef<boolean>(false);
  const [splitAnimPhase, setSplitAnimPhase] = useState<"entering" | "open" | "closing">("open");
  const [frozenSplitWidth, setFrozenSplitWidth] = useState<number | null>(null);
  const [splitPaneWidth, setSplitPaneWidth] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem("wf_split_pane_width");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 320 && n <= 1200 ? n : null;
    } catch {
      return null;
    }
  });
  const [drawerWidth, setDrawerWidth] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem("wf_drawer_width");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n >= 220 && n <= 680 ? n : null;
    } catch {
      return null;
    }
  });
  const [resizingTarget, setResizingTarget] = useState<"split" | "drawer" | null>(null);

  const startPaneResize = useCallback(
    (target: "split" | "drawer", e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const wsRect = workspaceRef.current?.getBoundingClientRect();
      const wsWidth = wsRect?.width || window.innerWidth;
      const startX = e.clientX;
      const currentDrawerEl = drawerRef.current;
      const curDrawerW = drawerOpen ? currentDrawerEl?.getBoundingClientRect().width || drawerWidth || 320 : 0;
      const splitEl = workspaceRef.current?.querySelector(".ade-split-host.split, .ade-canvas-split.split, .ade-diff-review.split, .ade-code-preview.split") as HTMLElement | null;
      const startW = target === "drawer" ? curDrawerW : splitEl?.getBoundingClientRect().width || splitPaneWidth || 460;
      let latestW = startW;

      setResizingTarget(target);
      document.body.classList.add("ade-resizing");

      const splitActive =
        (Boolean(selectedDiffPath) && diffLayoutMode === "split") ||
        (Boolean(selectedCanvasWfId) && canvasLayoutMode === "split") ||
        (Boolean(activeSplitDocId) && splitDocs.length > 0 && mdLayoutMode === "split") ||
        (Boolean(previewFileTarget) && codePreviewLayoutMode === "split");

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        if (target === "drawer") {
          const minOthers = splitActive ? 260 + 280 : 320;
          const maxW = Math.min(680, Math.max(220, wsWidth - minOthers));
          latestW = Math.round(Math.min(maxW, Math.max(220, startW - dx)));
          setDrawerWidth(latestW);
          if (splitActive && splitPaneWidth !== null) {
            const maxSplitForDrawer = Math.max(280, wsWidth - latestW - 260);
            if (splitPaneWidth > maxSplitForDrawer) {
              setSplitPaneWidth(Math.round(maxSplitForDrawer));
            }
          }
        } else {
          const maxW = Math.max(280, wsWidth - curDrawerW - 260);
          latestW = Math.round(Math.min(maxW, Math.max(280, startW - dx)));
          setSplitPaneWidth(latestW);
        }
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        document.body.classList.remove("ade-resizing");
        setResizingTarget(null);
        try {
          window.localStorage.setItem(
            target === "drawer" ? "wf_drawer_width" : "wf_split_pane_width",
            String(latestW)
          );
        } catch {
          // ignore storage quota errors
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [drawerOpen, drawerWidth, splitPaneWidth, selectedDiffPath, diffLayoutMode, selectedCanvasWfId, canvasLayoutMode]
  );

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector(".modal-backdrop, .sp-popover, .model-picker-popover, .ade-qsearch-backdrop, .wf-switcher-popover")) {
        return;
      }
      setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, setDrawerOpen]);

  const [composerDraft, setComposerDraft] = useState("");
  const [composerDraftChips, setComposerDraftChips] = useState<ContextChip[]>([]);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [newWtTask, setNewWtTask] = useState("");
  const [creatingWt, setCreatingWt] = useState(false);
  const [qaOutput, setQaOutput] = useState<{ label: string; ok: boolean; text: string } | null>(null);
  const [runningQa, setRunningQa] = useState<string | null>(null);
  const [extractingMemory, setExtractingMemory] = useState(false);
  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(null);
  const [highlightedTurnKey, setHighlightedTurnKey] = useState<string | null>(null);
  const [orchProfiles, setOrchProfiles] = useState<OrchestratorProfile[]>([]);
  const [orchProfileId, setOrchProfileId] = useState<string>("single");
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [mcpPopoverOpen, setMcpPopoverOpen] = useState(false);
  const mcpPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api
      .listMcpServers()
      .then((res) => setMcpServers(res.servers || []))
      .catch(() => {});
  }, [activeThreadId]);

  useEffect(() => {
    if (!mcpPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (mcpPopoverRef.current && !mcpPopoverRef.current.contains(e.target as Node)) {
        setMcpPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMcpPopoverOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [mcpPopoverOpen]);

  const handleQuickToggleMcp = async (srv: McpServerConfig) => {
    if (srv.builtin) return;
    try {
      const res = await api.patchMcpServer(srv.name, { enabled: !srv.enabled });
      setMcpServers(res.servers || []);
      showToast(`MCP「${srv.label || srv.name}」已${!srv.enabled ? "启用" : "停用"}（新建/重连会话生效）`, "info");
    } catch (err: any) {
      showToast(err?.message || "切换 MCP 开关失败", "error");
    }
  };

  useEffect(() => {
    void api
      .getOrchestratorCatalog(activeThreadId || undefined)
      .then((cat) => {
        setOrchProfiles(cat.profiles || []);
        setOrchProfileId(cat.active_profile || cat.default_profile || "single");
      })
      .catch(() => {});
  }, [activeThreadId]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyRef = useRef(true);
  const turnElMapRef = useRef<Record<string, HTMLDivElement | null>>({});
  const pendingJumpKeyRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const flashTurn = useCallback((turnKey: string) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedTurnKey(turnKey);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnKey((cur) => (cur === turnKey ? null : cur));
      highlightTimerRef.current = null;
    }, 1300);
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const userTurns = useMemo<Array<TurnMinimapItem & { blockIndex: number }>>(() => {
    const list: Array<TurnMinimapItem & { blockIndex: number }> = [];
    for (let bIdx = 0; bIdx < groupedBlocks.length; bIdx++) {
      const blk = groupedBlocks[bIdx];
      if (blk.type !== "user") continue;
      const m = blk.msg;
      const key = String(m.id ?? blk.origIdx);
      const parsedUser = parseUserMessageContent(m.content || "");
      const firstLine =
        parsedUser.body.split(/\r?\n/).find((l) => l.trim())?.trim() ||
        (parsedUser.items.length > 0
          ? `[文件] ${parsedUser.items[0].label}`
          : m.attachments && m.attachments.length > 0
          ? `[图片] ${m.attachments[0].name}`
          : "空消息");
      const title = firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine;

      const replyParts: string[] = [];
      let toolCount = 0;
      let fallbackTime = "";
      for (let j = bIdx + 1; j < groupedBlocks.length; j++) {
        const next = groupedBlocks[j];
        if (next.type === "user") break;
        if (next.type === "assistant") {
          if (next.msg.role !== "thought" && next.msg.kind !== "thought") {
            const text = String(next.msg.content || "").trim();
            if (text) replyParts.push(text);
            if (!fallbackTime && next.msg.created_at) fallbackTime = next.msg.created_at;
          }
        } else if (next.type === "trace") {
          toolCount += next.items.filter(
            (it) => it.role === "tool" || it.kind === "tool_call"
          ).length;
          if (replyParts.length === 0 && next.segments) {
            for (const seg of next.segments) {
              if (seg.kind === "prose") {
                const text = String(seg.msg.content || "").trim();
                if (text) replyParts.push(text);
              }
            }
          }
          if (!fallbackTime && next.endTs) fallbackTime = next.endTs;
        }
      }

      const rawReply = replyParts.join(" ");
      let replyPreview = stripMarkdownForPreview(rawReply);
      const isLastBlock = bIdx === groupedBlocks.length - 1 || !groupedBlocks.slice(bIdx + 1).some((x) => x.type === "user");
      if (!replyPreview && isLastBlock && streamBuf) {
        replyPreview = stripMarkdownForPreview(streamBuf);
      }
      if (!replyPreview && toolCount > 0) {
        replyPreview = `已执行 ${toolCount} 项工具调用`;
      }

      list.push({
        key,
        index: list.length + 1,
        blockIndex: bIdx,
        title,
        replyPreview,
        createdAt: m.created_at || fallbackTime || undefined,
        isPending: isLastBlock && (turning || connecting),
      });
    }
    return list;
  }, [groupedBlocks, streamBuf, turning, connecting]);

  const syncActiveTurnFromScroll = useCallback(() => {
    const container = scrollRef.current;
    if (!container || userTurns.length < 2) return;
    if (container.scrollHeight - container.scrollTop - container.clientHeight < 24) {
      const lastKey = userTurns[userTurns.length - 1]?.key ?? null;
      if (lastKey) setActiveTurnKey((prev) => (prev === lastKey ? prev : lastKey));
      return;
    }
    const scrollTop = container.scrollTop;
    let currentKey = userTurns[0]?.key ?? null;
    for (const t of userTurns) {
      const node = turnElMapRef.current[t.key];
      if (!node) continue;
      if (node.offsetTop - 140 <= scrollTop) {
        currentKey = t.key;
      } else {
        break;
      }
    }
    setActiveTurnKey((prev) => (prev === currentKey ? prev : currentKey));
  }, [userTurns]);

  useEffect(() => {
    if (userTurns.length === 0) return;
    const exists = activeTurnKey ? userTurns.some((t) => t.key === activeTurnKey) : false;
    if (!exists || stickyRef.current) {
      const lastKey = userTurns[userTurns.length - 1].key;
      setActiveTurnKey((prev) => (prev === lastKey ? prev : lastKey));
    }
  }, [userTurns, activeTurnKey]);

  useEffect(() => {
    const targetKey = pendingJumpKeyRef.current;
    if (!targetKey) return;
    const node = turnElMapRef.current[targetKey];
    if (!node) return;
    pendingJumpKeyRef.current = null;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
    flashTurn(targetKey);
  }, [groupedBlocks.length, visibleBlockCount, flashTurn]);

  const handleJumpToTurn = useCallback(
    (turnKey: string) => {
      stickyRef.current = false;
      setActiveTurnKey(turnKey);
      const turn = userTurns.find((t) => t.key === turnKey);
      const hiddenCount = Math.max(0, groupedBlocks.length - visibleBlockCount);
      if (turn && turn.blockIndex < hiddenCount) {
        pendingJumpKeyRef.current = turnKey;
        setVisibleBlockCount(Math.max(visibleBlockCount, groupedBlocks.length - turn.blockIndex + 6));
        return;
      }
      const node = turnElMapRef.current[turnKey];
      if (!node) return;
      node.scrollIntoView({ behavior: "smooth", block: "start" });
      flashTurn(turnKey);
    },
    [userTurns, groupedBlocks.length, visibleBlockCount, flashTurn]
  );

  const [extractStatus, setExtractStatus] = useState<MorphButtonStatus>("idle");
  const extractTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (extractTimerRef.current !== null) window.clearTimeout(extractTimerRef.current);
    },
    []
  );

  const handleExtractMemory = useCallback(async () => {
    if (!activeThreadId || extractingMemory) return;
    setExtractingMemory(true);
    setExtractStatus("loading");
    if (extractTimerRef.current !== null) window.clearTimeout(extractTimerRef.current);
    try {
      const res = await api.extractMemoriesWithAgent({
        session_id: activeThreadId,
        project_id: detail?.project_id || undefined,
        allow_heuristic_fallback: true,
      });
      if (res.added > 0) {
        showToast(
          `Agent 已提炼 ${res.added} 条长期记忆${res.skipped > 0 ? `（去重 ${res.skipped} 条）` : ""}`,
          "ok"
        );
      } else if (res.skipped > 0) {
        showToast(`已检查当前会话，${res.skipped} 条记忆已在记忆库中（自动去重）`, "info");
      } else {
        showToast("当前会话暂未检测到新的可提炼长期记忆", "info");
      }
      setExtractStatus("done");
      extractTimerRef.current = window.setTimeout(() => setExtractStatus("idle"), 1600);
    } catch (err: any) {
      setExtractStatus("idle");
      showToast(err?.message || "提炼记忆失败", "error");
    } finally {
      setExtractingMemory(false);
    }
  }, [activeThreadId, detail?.project_id, extractingMemory, showToast]);

  // R2: MainChat reading width & home layout presets synced with UiPrefs
  const [chatWidth, setChatWidth] = useState<ChatWidthPreset>(() => loadUiPrefs().chatWidth || "standard");
  const [homeLayout, setHomeLayout] = useState<HomeLayoutPreset>(() => loadUiPrefs().homeLayout || "classic");
  const [sendShortcut, setSendShortcut] = useState<SendShortcutMode>(() => loadUiPrefs().sendShortcut || "enter");
  const [holidayTheme, setHolidayTheme] = useState<HolidayThemeId | null>(() =>
    resolveActiveHoliday(loadUiPrefs())
  );
  const mainColRef = useRef<HTMLDivElement | null>(null);
  const [mcpHoverPill, setMcpHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 36,
    visible: false,
    instant: true,
  });
  useEffect(() => {
    if (typeof overview?.test_mode === "boolean") {
      setHolidayTestMode(overview.test_mode);
      return;
    }
    let cancelled = false;
    void api
      .listAuthProviders()
      .then((res) => {
        if (!cancelled && typeof res?.test_mode === "boolean") {
          setHolidayTestMode(res.test_mode);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [overview?.test_mode]);

  useEffect(() => {
    return subscribeUiPrefs((next) => {
      setChatWidth(next.chatWidth || "standard");
      setHomeLayout(next.homeLayout || "classic");
      setTraceDisplayMode(next.traceDisplayMode || "segmented");
      setSendShortcut(next.sendShortcut || "enter");
      setHolidayTheme(resolveActiveHoliday(next));
    });
  }, []);

  // R5: Auto-apply fenced ```orlo_theme_spec``` JSON returned by Agent after /theme prompt
  const pendingThemeApplyRef = useRef(false);
  const appliedThemeMsgKeysRef = useRef<Set<string>>(new Set());

  const parseThemeSpecBlock = (content: string): Record<string, any> | null => {
    const m = content.match(/```orlo_theme_spec\s*([\s\S]*?)\s*```/i);
    if (!m) return null;
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      return null;
    }
    return null;
  };

  useEffect(() => {
    if (turning || !pendingThemeApplyRef.current) return;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role !== "assistant" || !m.content) continue;
      if (!m.content.includes("orlo_theme_spec")) break;
      const key = `${activeThreadId || "draft"}:${m.id ?? i}:${m.content.length}`;
      if (appliedThemeMsgKeysRef.current.has(key)) {
        pendingThemeApplyRef.current = false;
        break;
      }
      const spec = parseThemeSpecBlock(m.content);
      if (spec) {
        appliedThemeMsgKeysRef.current.add(key);
        pendingThemeApplyRef.current = false;
        void api
          .saveTheme({
            id: typeof spec.id === "string" ? spec.id : undefined,
            name: typeof spec.name === "string" && spec.name.trim() ? spec.name.trim() : "Agent 定制主题",
            description: typeof spec.description === "string" ? spec.description : "",
            base_style: spec.base_style || spec.style || "apple",
            mode: spec.mode === "light" ? "light" : "dark",
            custom_colors: spec.custom_colors,
            tokens: spec.tokens,
            apply: true,
            source: "agent",
          })
          .then((saved) => {
            if (saved?.active) {
              applyActiveThemeFromBackend(saved.active);
            }
            showToast(`已自动保存并应用定制主题「${saved?.theme?.name || spec.name || "定制主题"}」`, "ok");
          })
          .catch((err: any) => {
            showToast(err?.message || "自动应用主题失败", "error");
          });
      }
      break;
    }
  }, [messages, turning, activeThreadId, showToast]);

  const isAuthErrorText = (txt: string) =>
    /unauthorized|not authenticated|unauthenticated|login|authmethods|401|token expired|请登录|未登录/i.test(
      txt || ""
    );

  const handleQuickAuthLogin = async (pid: string) => {
    try {
      const res = await api.launchAuthLogin(pid);
      showToast(res.message || `已拉起 ${pid} 登录命令：${res.command_preview}`, "ok");
    } catch (err: any) {
      showToast(err?.message || `无法拉起 ${pid} 登录，请前往「引擎与插件」检查`, "error");
    }
  };

  const activeProject = useMemo(() => {
    if (activeThreadId) {
      if (detail && detail.session_id === activeThreadId) {
        if (!detail.project_id) return null;
        return projects.find((p) => p.id === detail.project_id) || null;
      }
      const threadSummary = threads.find((t) => t.session_id === activeThreadId);
      if (threadSummary) {
        if (!threadSummary.project_id) return null;
        return projects.find((p) => p.id === threadSummary.project_id) || null;
      }
    }
    if (selectedProjectId === NO_PROJECT_ID) return null;
    return projects.find((p) => p.id === selectedProjectId) || projects[0] || null;
  }, [activeThreadId, detail, projects, selectedProjectId, threads]);

  const handlePickNewProjectFolder = useCallback(() => {
    setAddProjectOpen(true);
  }, [setAddProjectOpen]);

  const effectiveWorktreePath = detail?.worktree_path || undefined;

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streamBuf, thoughtBuf, permissions, turning]);

  const openDiffFile = useCallback(
    async (relPath: string) => {
      if (!activeProject?.id) return;
      setSelectedCanvasWfId(null);
      setActiveSplitDocId(null);
      setPreviewFileTarget(null);
      setBgTaskSplitOpen(false);
      setSelectedDiffPath(relPath);
      setLoadingFileDiff(true);
      try {
        const detailRes = await api.getProjectDiffFile(activeProject.id, relPath, effectiveWorktreePath);
        setActiveDiffDetail(detailRes);
      } catch (err: any) {
        showToast(err?.message || `加载 ${relPath} Diff 失败`, "error");
      } finally {
        setLoadingFileDiff(false);
      }
    },
    [activeProject?.id, effectiveWorktreePath, showToast]
  );

  const openMarkdownInSplit = useCallback((id: string, content: string, subtitle?: string) => {
    const headingMatch = content.match(/^#{1,3}\s+(.+)$/m);
    const firstLine = (headingMatch?.[1] || content.split(/\r?\n/).find((l) => l.trim()) || "回复预览")
      .replace(/[*`#]/g, "")
      .trim();
    const title = firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine || "回复预览";
    setSelectedDiffPath(null);
    setActiveDiffDetail(null);
    setSelectedCanvasWfId(null);
    setPreviewFileTarget(null);
    setBgTaskSplitOpen(false);
    setSplitDocs((prev) => {
      const exists = prev.some((d) => d.id === id);
      return exists
        ? prev.map((d) => (d.id === id ? { ...d, title, subtitle, content } : d))
        : [...prev, { id, title, subtitle, content }];
    });
    setActiveSplitDocId(id);
    setMdLayoutMode("split");
  }, []);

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
    [diffLayoutMode, showToast]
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
    [activeProject?.id, diffFiles.length, effectiveWorktreePath, refreshProjectContext, showToast, stagingBusy]
  );

  const handleSuggestCommitMsg = useCallback(async () => {
    if (!activeProject?.id || suggestingCommit) return;
    setSuggestingCommit(true);
    try {
      const res = await api.gitSuggestCommitMessage(activeProject.id, effectiveWorktreePath);
      if (res.message) {
        setCommitMsg(res.message);
      } else {
        showToast("当前暂无可汇总的变更文件", "info");
      }
    } catch (err: any) {
      showToast(err?.message || "生成提交说明失败", "error");
    } finally {
      setSuggestingCommit(false);
    }
  }, [activeProject?.id, effectiveWorktreePath, showToast, suggestingCommit]);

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
    [diffLayoutMode, showToast]
  );

  // E5 + Global Ctrl+`: toggle or open the lazy on-demand ConPTY terminal drawer
  useEffect(() => {
    const onToggleTerm = (e: Event) => {
      const detail = (e as CustomEvent<{ forceOpen?: boolean }>).detail;
      setTerminalOpen((v) => (detail?.forceOpen ? true : !v));
    };
    window.addEventListener("wf:toggle-terminal", onToggleTerm);
    return () => window.removeEventListener("wf:toggle-terminal", onToggleTerm);
  }, []);

  // Keep latest assistant reply anchored in view when bottom terminal opens or grows
  useEffect(() => {
    const prev = prevTermRef.current;
    const openedNow = !prev.open && terminalOpen;
    const grewNow = prev.open && terminalOpen && terminalHeight > prev.height;
    const deltaH = openedNow ? terminalHeight : grewNow ? terminalHeight - prev.height : 0;
    prevTermRef.current = { open: terminalOpen, height: terminalHeight };
    if (deltaH <= 0) return;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      if (stickyRef.current) {
        el.scrollTop = el.scrollHeight;
      } else {
        el.scrollTop += deltaH;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [terminalOpen, terminalHeight]);

  // P2: Intercept clickable file:// chips in AgentMarkdown to preview inline with line highlighting
  useEffect(() => {
    const onPreviewFile = (e: Event) => {
      const ce = e as CustomEvent<CodePreviewTarget>;
      if (!ce.detail?.path) return;
      ce.preventDefault();
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
      setSelectedCanvasWfId(null);
      setActiveSplitDocId(null);
      setBgTaskSplitOpen(false);
      setPreviewFileTarget({
        path: ce.detail.path,
        label: ce.detail.label || ce.detail.path,
        lineTag: ce.detail.lineTag,
        href: ce.detail.href,
      });
      setCodePreviewLayoutMode("split");
    };
    window.addEventListener("wf:preview-local-file", onPreviewFile);
    return () => window.removeEventListener("wf:preview-local-file", onPreviewFile);
  }, []);

  const handleChangeTerminalHeight = useCallback((nextH: number) => {
    setTerminalHeight(nextH);
    try {
      window.localStorage.setItem("wf_terminal_height", String(nextH));
    } catch {
      // ignore
    }
  }, []);

  const handleQuoteTerminalOutput = useCallback(
    (snippet: string, cwd: string) => {
      const shortSnippet = snippet.slice(0, 1600).trim();
      const lineCount = shortSnippet ? shortSnippet.split(/\r?\n/).length : 0;
      const newChip: ContextChip = {
        id: `code:terminal:${Date.now()}`,
        kind: "code",
        label: `终端输出 · ${lineCount} 行`,
        value: "terminal",
        language: "text",
        snippet: shortSnippet,
      };
      setComposerDraftChips((prev) => [...prev, newChip]);
      showToast(`已添加终端输出引用片段（${cwd}）`, "ok");
    },
    [showToast]
  );

  const handleToggleDiffLayout = useCallback(() => {
    setDiffLayoutMode((m) => (m === "split" ? "full" : "split"));
  }, []);

  const handleRefreshActiveDiff = useCallback(() => {
    if (selectedDiffPath) void openDiffFile(selectedDiffPath);
  }, [selectedDiffPath, openDiffFile]);

  const cancelPendingSplitClose = useCallback(() => {
    if (splitCloseTimerRef.current !== null) {
      window.clearTimeout(splitCloseTimerRef.current);
      splitCloseTimerRef.current = null;
    }
    setFrozenSplitWidth(null);
  }, []);

  const requestCloseSplitPane = useCallback(
    (clearFn: () => void, isFullMode = false) => {
      cancelPendingSplitClose();
      const instant =
        typeof document !== "undefined" &&
        (document.documentElement.getAttribute("data-perf-mode") === "lite" ||
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
      if (instant || !splitHostRef.current) {
        clearFn();
        setSplitAnimPhase("open");
        return;
      }
      if (!isFullMode) {
        const curW = Math.round(splitHostRef.current.getBoundingClientRect().width || splitPaneWidth || 440);
        setFrozenSplitWidth(curW);
      }
      setSplitAnimPhase("closing");
      splitCloseTimerRef.current = window.setTimeout(() => {
        splitCloseTimerRef.current = null;
        clearFn();
        setFrozenSplitWidth(null);
        setSplitAnimPhase("open");
      }, isFullMode ? 145 : 175);
    },
    [cancelPendingSplitClose, splitPaneWidth]
  );

  useEffect(
    () => () => {
      if (splitCloseTimerRef.current !== null) {
        window.clearTimeout(splitCloseTimerRef.current);
      }
    },
    []
  );

  const handleCloseDiffPane = useCallback(() => {
    requestCloseSplitPane(() => {
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
    }, diffLayoutMode === "full");
  }, [requestCloseSplitPane, diffLayoutMode]);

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

  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const refreshProjectContextRef = useRef(refreshProjectContext);
  refreshProjectContextRef.current = refreshProjectContext;
  const refreshThreadsRef = useRef(refreshThreads);
  refreshThreadsRef.current = refreshThreads;

  const pendingRejectGuidanceRef = useRef<{ sessionId: string; text: string } | null>(null);

  const handleSelectPermissionOption = useCallback(
    (perm: SupervisorPermission, optionId: string, guidance?: string) => {
      const sid = activeThreadIdRef.current;
      if (!sid) return;
      const cleanGuide = (guidance || "").trim();
      if (cleanGuide) {
        pendingRejectGuidanceRef.current = { sessionId: sid, text: cleanGuide };
      }
      setPermissions((prev) => {
        const next = prev.filter((p) => p.request_id !== perm.request_id);
        threadPermissionsCache.set(sid, next);
        return next;
      });
      void api
        .resolvePermission(sid, perm.request_id, optionId)
        .then(() => {
          void refreshThreadsRef.current();
          if (cleanGuide) {
            showToast("已拒绝操作，本轮结束后将自动发送你的补充指令", "info");
          }
        })
        .catch((err: any) => {
          if (pendingRejectGuidanceRef.current?.sessionId === sid) {
            pendingRejectGuidanceRef.current = null;
          }
          setPermissions((prev) => {
            const next = [...prev.filter((p) => p.request_id !== perm.request_id), perm];
            threadPermissionsCache.set(sid, next);
            return next;
          });
          showToast(err?.message || "授权失败", "error");
        });
    },
    [showToast]
  );

  useEffect(() => {
    void refreshProjectContext();
  }, [refreshProjectContext]);

  // Automatically close the Git diff drawer when switching onto a non-Git folder
  useEffect(() => {
    if (drawerOpen && drawerTab === "diff" && !activeProject?.is_git && diffFiles.length === 0) {
      setDrawerOpen(false);
    }
  }, [activeProject?.is_git, diffFiles.length, drawerOpen, drawerTab, setDrawerOpen]);

  // Reset local view scroll/buffers and subscribe to thread SSE stream
  useEffect(() => {
    setConnectError("");
    resetLiveBuffers();
    setVisibleBlockCount(40);
    setActiveTurnKey(null);
    setHighlightedTurnKey(null);
    turnElMapRef.current = {};
    pendingJumpKeyRef.current = null;
    stickyRef.current = true;
    setStreamBuf("");
    setThoughtBuf("");
    setOpenThoughts({});
    setBgTaskSplitOpen(false);
    setSteeringQueueId(null);
    setRemovingQueueId(null);
    if (!activeThreadId) {
      setHasMoreEarlier(false);
    }
  }, [activeThreadId, streamNonce, resetLiveBuffers]);

  const selectedBgTaskIdRef = useRef<string | null>(selectedBgTaskId);
  selectedBgTaskIdRef.current = selectedBgTaskId;
  const refreshBgTasks = useCallback(async () => {
    try {
      const res = await api.listBackgroundTasks();
      const incoming = Array.isArray(res?.tasks) ? res.tasks : [];
      const incomingIds = new Set(incoming.map((t) => t.task_id));
      setBgTasks((prev) => {
        const keepHistorical = prev.filter(
          (t) =>
            t.source === "delegation" &&
            t.task_id === selectedBgTaskIdRef.current &&
            !incomingIds.has(t.task_id)
        );
        return [...keepHistorical, ...incoming];
      });
    } catch {
      // keep existing state when offline
    }
  }, []);

  const handleBgTaskUpdate = useCallback((task: BackgroundTaskItem) => {
    setBgTasks((prev) => {
      const idx = prev.findIndex((t) => t.task_id === task.task_id);
      const next =
        idx >= 0
          ? prev.map((t, i) =>
              i === idx
                ? {
                    ...t,
                    ...task,
                    title: task.title || t.title,
                    command: task.command || t.command,
                    sub_session_id: task.sub_session_id ?? t.sub_session_id,
                    provider_id: task.provider_id ?? t.provider_id,
                    model: task.model ?? t.model,
                    role: task.role ?? t.role,
                  }
                : t
            )
          : [task, ...prev];
      return [...next].sort((a, b) => {
        const ra = a.status === "running" ? 0 : 1;
        const rb = b.status === "running" ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return (b.started_at_ms || 0) - (a.started_at_ms || 0);
      });
    });
  }, []);

  const handleStopBgTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await api.stopBackgroundTask(taskId);
        if (res?.task) handleBgTaskUpdate(res.task);
        showToast("已停止后台任务", "info");
      } catch (err: any) {
        showToast(err?.message || "停止后台任务失败", "error");
      }
    },
    [handleBgTaskUpdate, showToast]
  );

  const handleRemoveBgTask = useCallback(
    async (taskId: string) => {
      try {
        await api.deleteBackgroundTask(taskId);
        setBgTasks((prev) => prev.filter((t) => t.task_id !== taskId));
      } catch (err: any) {
        showToast(err?.message || "移除任务失败", "error");
      }
    },
    [showToast]
  );

  const handleClearFinishedBgTasks = useCallback(
    async (sessionId?: string) => {
      try {
        await api.clearFinishedBackgroundTasks(sessionId);
        await refreshBgTasks();
      } catch (err: any) {
        showToast(err?.message || "清理已结束任务失败", "error");
      }
    },
    [refreshBgTasks, showToast]
  );

  const commandBgTasks = useMemo(
    () => bgTasks.filter((t) => t.kind !== "delegation" && t.source !== "delegation"),
    [bgTasks]
  );

  const handleOpenBgTasks = useCallback(
    (taskId?: string) => {
      if (taskId) {
        setSelectedBgTaskId(taskId);
      } else if (commandBgTasks.length > 0 && !selectedBgTaskId) {
        setSelectedBgTaskId(commandBgTasks[0].task_id);
      }
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
      setSelectedCanvasWfId(null);
      setActiveSplitDocId(null);
      setPreviewFileTarget(null);
      setOverviewOpen(false);
      setBgTaskSplitOpen(true);
      void refreshBgTasks();
    },
    [commandBgTasks, selectedBgTaskId, refreshBgTasks]
  );

  const handleOpenSubSession = useCallback(
    (dlg: DelegationItem) => {
      if (!dlg.sub_session_id) return;
      setOverviewOpen(false);
      setBgTaskSplitOpen(false);
      openSubSession(dlg.parent_session_id || activeThreadId, dlg.sub_session_id);
    },
    [activeThreadId, openSubSession]
  );

  const handleStopDelegation = useCallback(
    async (dlg: DelegationItem) => {
      try {
        await api.stopDelegation(dlg.delegation_id, dlg.sub_session_id || undefined);
        await refreshDelegations();
        showToast("已停止委派子会话", "info");
      } catch (err: any) {
        showToast(err?.message || "停止委派子会话失败", "error");
      }
    },
    [refreshDelegations, showToast]
  );

  const sessionBgTasks = useMemo(
    () =>
      activeThreadId
        ? commandBgTasks.filter((t) => !t.session_id || t.session_id === activeThreadId)
        : commandBgTasks,
    [commandBgTasks, activeThreadId]
  );

  const activeDelegation = useMemo(
    () =>
      activeSubSessionId
        ? delegations.find((d) => d.sub_session_id === activeSubSessionId) || null
        : null,
    [delegations, activeSubSessionId]
  );

  const activeSubParentId = activeDelegation?.parent_session_id || activeThreadId;
  const activeSubParentTitle = useMemo(() => {
    const t = activeSubParentId
      ? threads.find((item) => item.session_id === activeSubParentId)
      : null;
    return t?.title || detail?.title || "主会话";
  }, [activeSubParentId, threads, detail?.title]);

  const activeSubSiblings = useMemo(
    () =>
      activeSubParentId
        ? delegations.filter(
            (d) => d.parent_session_id === activeSubParentId && Boolean(d.sub_session_id)
          )
        : activeDelegation
          ? [activeDelegation]
          : [],
    [delegations, activeSubParentId, activeDelegation]
  );

  useEffect(() => {
    void refreshBgTasks();
    void refreshDelegations();
  }, [activeThreadId, turning, refreshBgTasks, refreshDelegations]);

  // Poll gently only while at least one background task is actively running (zero polling when idle)
  const hasRunningBgTask = useMemo(
    () => commandBgTasks.some((t) => t.status === "running"),
    [commandBgTasks]
  );
  useEffect(() => {
    if (!hasRunningBgTask) return;
    const timer = window.setInterval(() => {
      void refreshBgTasks();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasRunningBgTask, refreshBgTasks]);

  const hasRunningDelegation = useMemo(
    () => delegations.some((d) => d.status === "running"),
    [delegations]
  );
  const activeRunningSubagents = useMemo(
    () =>
      activeThreadId
        ? delegations.filter(
            (d) => d.parent_session_id === activeThreadId && d.status === "running"
          ).length
        : 0,
    [delegations, activeThreadId]
  );
  const queuedPromptCount = detail?.queued_prompts?.length || 0;
  useEffect(() => {
    if (queuedPromptCount === 0) setQueueCollapsed(false);
  }, [queuedPromptCount, activeThreadId]);
  useEffect(() => {
    if (!hasRunningDelegation) return;
    const timer = window.setInterval(() => {
      void refreshDelegations();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasRunningDelegation, refreshDelegations]);

  // Guarded Escape: return from child sub-session or exit maximized split pane
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        document.querySelector("dialog[open]") ||
        document.querySelector(".sp-popover") ||
        document.querySelector("[popover]:popover-open")
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (activeSubSessionId) {
        e.preventDefault();
        closeSubSession();
        return;
      }
      if (bgTaskSplitOpen && bgTaskLayoutMode === "full") {
        e.preventDefault();
        setBgTaskLayoutMode("split");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeSubSessionId, closeSubSession, bgTaskSplitOpen, bgTaskLayoutMode]);

  const queueRevRef = useRef<number>(0);

  useThreadStream({
    activeThreadId,
    streamNonce,
    queueRevRef,
    lastCancelAtRef,
    thoughtPendingRef,
    streamPendingRef,
    streamRafRef,
    flushPendingDeltas,
    refreshProjectContextRef,
    refreshThreadsRef,
    pendingRejectGuidanceRef,
    setDetail,
    setMessages,
    setHasMoreEarlier,
    setPermissions,
    setConfigOptions,
    setStreamBuf,
    setThoughtBuf,
    setTurning,
    setStopping,
    onSnapshotMessages: handleSnapshotMessages,
    onLiveSpeedUpdate: handleLiveSpeedUpdate,
    onBgTaskUpdate: handleBgTaskUpdate,
    patchThreadTitle,
    showToast,
  });

  const handleStop = () => {
    if (connectAbortRef.current) {
      connectAbortRef.current.abort();
      connectAbortRef.current = null;
      setConnecting(false);
      setTurning(false);
      setStopping(false);
      setConnectError("");
      showToast("已中止连接", "info");
      return;
    }
    if (!activeThreadId) {
      setTurning(false);
      setStopping(false);
      return;
    }
    const force = stopping;
    lastCancelAtRef.current = Date.now();
    setStopping(true);
    void api
      .cancelSession(activeThreadId, force)
      .then((res: any) => {
        if (res?.settled || res?.status === "READY" || res?.status === "CLOSED") {
          setTurning(false);
          setStopping(false);
          setStreamBuf("");
          setThoughtBuf("");
          if (res?.force_cancelled || res?.is_live === false) {
            setDetail((d) => (d ? { ...d, status: res.status || "READY", live: false } : d));
          } else if (res?.status) {
            setDetail((d) => (d ? { ...d, status: res.status } : d));
          }
          showToast(res?.force_cancelled ? "已强制中断当前生成" : "已停止生成", "info");
          void refreshThreads();
        } else {
          showToast("已发送中止指令，若无响应可再点一次强制中断", "info");
        }
      })
      .catch(() => {
        setTurning(false);
        setStopping(false);
      });
  };

  const handleCreateAndSend = async (
    composed: string,
    rawText: string,
    chips: ContextChip[],
    overridePid?: string,
    attachments: ChatAttachment[] = []
  ) => {
    const pid = overridePid || defaultPid;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    setLastUserPrompt(rawText);
    try {
      const title = rawText.trim()
        ? deriveTitle(rawText)
        : chips.length > 0
        ? `文件对话 · ${chips[0].label}`.slice(0, 38)
        : attachments.length > 0
        ? `图片对话 · ${attachments[0].name}`.slice(0, 38)
        : "日常会话";
      const res: any = await api.createThread(
        {
          provider_id: pid,
          title,
          project_id: activeProject?.id || undefined,
          create_worktree_task:
            activeProject?.is_git && useWorktreeForNew
              ? `task-${Date.now().toString(36).slice(-5)}`
              : undefined,
          permission_policy: preferredPermissionPolicy,
          supervision_mode: "dev",
          initial_prompt: composed,
          orchestrator_profile_id: orchProfileId,
          attachments: attachments.length > 0 ? attachments : undefined,
          auto_title: true,
        },
        { signal: ac.signal }
      );
      if (ac.signal.aborted) return;
      const sess = res.session || res;
      if (sess?.session_id) {
        queueRevRef.current = typeof sess.queue_rev === "number" ? sess.queue_rev : 0;
        setDetail({ ...sess, live: Boolean(sess.is_live ?? true) });
        setConfigOptions(sess.config_options || []);
        setMessages(res.events ? eventsToMessages(res.events) : []);
        setTurning(true);
        selectThread(sess.session_id);
        void refreshThreads();
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      const msg = err?.message || `启动 ${pid} 会话失败`;
      setConnectError(msg);
      showToast(msg, "error");
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const handleResume = async (): Promise<boolean> => {
    if (!activeThreadId) return false;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    try {
      const res: any = await api.resumeSession(activeThreadId, { signal: ac.signal });
      if (ac.signal.aborted) return false;
      const s = res.session || res;
      if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
        queueRevRef.current = s.queue_rev;
      }
      setDetail({ ...s, live: Boolean(s.is_live ?? true) });
      setConfigOptions(s.config_options || []);
      setMessages(res.events ? eventsToMessages(res.events) : messages);
      setHasMoreEarlier(Boolean(res.has_more_earlier));
      setStreamNonce((n) => n + 1);
      await refreshThreads();
      showToast("会话已恢复连接", "ok");
      return true;
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return false;
      const msg = err?.message || "恢复 ACP 会话失败";
      setConnectError(msg);
      showToast(msg, "error");
      return false;
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const runExplicitMultiAgentDispatch = async (
    rawUserText: string,
    tasks: Array<Record<string, any>>,
    maxConcurrency?: number
  ) => {
    let sid = activeThreadId;
    if (!sid) {
      setConnecting(true);
      try {
        const created: any = await api.createThread({
          provider_id: defaultPid,
          title: deriveTitle(rawUserText),
          project_id: activeProject?.id || undefined,
          permission_policy: preferredPermissionPolicy,
          supervision_mode: "dev",
          orchestrator_profile_id: orchProfileId,
          auto_title: true,
        });
        const sess = created.session || created;
        if (!sess?.session_id) throw new Error("创建会话失败");
        sid = sess.session_id;
        queueRevRef.current = typeof sess.queue_rev === "number" ? sess.queue_rev : 0;
        setDetail({ ...sess, live: Boolean(sess.is_live ?? true) });
        setConfigOptions(sess.config_options || []);
        setMessages(created.events ? eventsToMessages(created.events) : []);
        selectThread(sess.session_id);
        void refreshThreads();
      } catch (err: any) {
        showToast(err?.message || "创建多 Agent 协作会话失败", "error");
        setConnecting(false);
        return;
      } finally {
        setConnecting(false);
      }
    }

    if (!sid) return;
    setTurning(true);
    setConnectError("");
    try {
      const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
      const res = await api.orchestratorDispatch({
        parent_session_id: sid,
        raw_user_text: rawUserText,
        tasks,
        max_concurrency: maxConcurrency ?? activeProf?.max_concurrency ?? 4,
      });
      const fresh: any = await api.getSession(sid).catch(() => null);
      if (fresh?.events) {
        setMessages(eventsToMessages(fresh.events));
      }
      void refreshDelegations();
      showToast(
        `多 Agent 协作完成：${res.succeeded}/${res.count} 成功${res.warm_reused ? `（Warm 复用 ${res.warm_reused}）` : ""}`,
        res.ok ? "ok" : "error"
      );
    } catch (err: any) {
      const msg = err?.message || "多 Agent 派发失败";
      setConnectError(msg);
      showToast(msg, "error");
    } finally {
      setTurning(false);
    }
  };

  const handleSendInThread = async (
    composed: string,
    rawText: string,
    chips: ContextChip[],
    attachments: ChatAttachment[] = [],
    busyMode?: BusySendMode
  ) => {
    // Explicit single-session `@role <task>` or `@group <task>` deterministic dispatch
    const mentionMatch = rawText.trim().match(/^@([a-zA-Z0-9_\-\u4e00-\u9fa5]+)\s+([\s\S]+)$/);
    if (mentionMatch) {
      const token = mentionMatch[1];
      const taskBody = mentionMatch[2].trim();
      const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
      const matchedGroup = activeProf?.groups?.find((g) => g.id === token || g.name === token);
      const matchedRole = activeProf?.roles?.[token] ? token : null;
      if (matchedGroup || matchedRole) {
        const slices = taskBody
          .split(/\s*[;；]\s*/)
          .map((s) => s.trim())
          .filter(Boolean);
        const taskList = (slices.length > 1 ? slices : [taskBody]).map((pText, idx) => ({
          label: slices.length > 1 ? `${token}#${idx + 1}` : token,
          role: matchedRole || matchedGroup?.role || undefined,
          group_id: matchedGroup?.id || undefined,
          prompt: pText,
        }));
        await runExplicitMultiAgentDispatch(rawText.trim(), taskList, matchedGroup?.max_concurrency);
        return;
      }
    }

    if (!activeThreadId) {
      await handleCreateAndSend(composed, rawText, chips, undefined, attachments);
      return;
    }
    setLastUserPrompt(rawText);
    setConnectError("");
    if (!detail?.live) {
      const ok = await handleResume();
      if (!ok) return;
    }
    try {
      lastCancelAtRef.current = 0;
      const isBusy = turning;
      const effectiveBusyMode: BusySendMode = busyMode || "queue";
      if (!isBusy || effectiveBusyMode === "steer") {
        setStopping(false);
        setTurning(true);
      }
      const res: any = await api.sendPrompt(
        activeThreadId,
        composed,
        null,
        false,
        attachments.length > 0 ? attachments : undefined,
        isBusy ? effectiveBusyMode : undefined
      );
      if (isBusy && effectiveBusyMode === "steer") {
        showToast("已中断当前回复并直接发送", "info");
      } else if (res?.queued) {
        const incoming = Array.isArray(res.queued_prompts) ? res.queued_prompts : undefined;
        const qlen = Number(
          incoming?.length ??
            res.queued_count ??
            res.queue_position ??
            res.queue_len ??
            (detail?.queued_count || 0) + 1
        );
        const qid = String(res.queue_id || `q_${Date.now()}`);
        setDetail((d) =>
          applyQueuedStateUpdate(d, queueRevRef, {
            queueRev: typeof res.queue_rev === "number" ? res.queue_rev : undefined,
            queuedPrompts: incoming,
            queuedCount: qlen,
            fallbackAdd: incoming
              ? undefined
              : { id: qid, text: rawText || composed, preview: (rawText || composed).slice(0, 160) },
          })
        );
      }
    } catch (err: any) {
      if (!turning) setTurning(false);
      const msg = err?.message || "发送失败";
      setConnectError(msg);
      showToast(msg, "error");
    }
  };

  const handleSteerQueuedPrompt = async (queueId: string) => {
    if (!activeThreadId || steeringQueueId === queueId) return;
    setSteeringQueueId(queueId);
    setStopping(false);
    setTurning(true);
    try {
      const res: any = await api.steerQueuedPrompt(activeThreadId, queueId);
      const incoming = Array.isArray(res?.queued_prompts) ? res.queued_prompts : undefined;
      setDetail((d) =>
        applyQueuedStateUpdate(d, queueRevRef, {
          queueRev: typeof res?.queue_rev === "number" ? res.queue_rev : undefined,
          queuedPrompts: incoming,
          queuedCount: typeof res?.queued_count === "number" ? res.queued_count : undefined,
          fallbackRemoveId: incoming ? undefined : queueId,
        })
      );
    } catch (err: any) {
      showToast(err?.message || "插队发送失败", "error");
    } finally {
      setSteeringQueueId(null);
    }
  };

  const handleRemoveQueuedPrompt = async (queueId: string) => {
    if (!activeThreadId || removingQueueId === queueId) return;
    setRemovingQueueId(queueId);
    try {
      const res: any = await api.removeQueuedPrompt(activeThreadId, queueId);
      const incoming = Array.isArray(res?.queued_prompts) ? res.queued_prompts : undefined;
      setDetail((d) =>
        applyQueuedStateUpdate(d, queueRevRef, {
          queueRev: typeof res?.queue_rev === "number" ? res.queue_rev : undefined,
          queuedPrompts: incoming,
          queuedCount: typeof res?.queued_count === "number" ? res.queued_count : undefined,
          fallbackRemoveId: incoming ? undefined : queueId,
        })
      );
    } catch (err: any) {
      showToast(err?.message || "移出队列失败", "error");
    } finally {
      setRemovingQueueId(null);
    }
  };

  const handleEditQueuedPrompt = async (item: { id: string; text: string }) => {
    if (!activeThreadId || removingQueueId === item.id || steeringQueueId === item.id) return;
    setRemovingQueueId(item.id);
    try {
      const res: any = await api.removeQueuedPrompt(activeThreadId, item.id);
      const incoming = Array.isArray(res?.queued_prompts) ? res.queued_prompts : undefined;
      setDetail((d) =>
        applyQueuedStateUpdate(d, queueRevRef, {
          queueRev: typeof res?.queue_rev === "number" ? res.queue_rev : undefined,
          queuedPrompts: incoming,
          queuedCount: typeof res?.queued_count === "number" ? res.queued_count : undefined,
          fallbackRemoveId: incoming ? undefined : item.id,
        })
      );
      setComposerDraft((prev) => (prev.trim() ? `${item.text}\n${prev}` : item.text));
      requestAnimationFrame(() => {
        const ta = document.querySelector(
          ".ade-home-console.is-active-chat .composer-textarea"
        ) as HTMLTextAreaElement | null;
        if (ta) {
          ta.focus();
          const len = ta.value.length;
          ta.setSelectionRange(len, len);
        }
      });
    } catch (err: any) {
      showToast(err?.message || "移回输入框失败", "error");
    } finally {
      setRemovingQueueId(null);
    }
  };

  const handleCompactSession = async () => {
    if (!activeThreadId || compacting) return;
    setCompacting(true);
    try {
      const res = await api.compactSession(activeThreadId, { keep_recent_turns: 4 });
      if (res?.session) {
        const s = res.session;
        if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
          queueRevRef.current = s.queue_rev;
        }
        setDetail((d) => ({ ...(d || {}), ...s, live: Boolean(s.is_live ?? true) }));
      }
      if (Array.isArray(res?.events)) {
        setMessages(eventsToMessages(res.events));
      }
      setStreamNonce((n) => n + 1);
      showToast(
        `上下文已语义压缩：保留最近 ${res?.compaction?.kept_recent_turns ?? 4} 轮，历史要点已归档至记忆库`,
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || "压缩上下文失败", "error");
    } finally {
      setCompacting(false);
    }
  };

  const handleEvolveThread = async () => {
    if (!activeThreadId) return;
    try {
      const res = await api.evolveThread(activeThreadId);
      const title = res?.proposal?.title || res?.title || "会话演进提案";
      showToast(`已生成「${title}」，请在「待办审批」中审阅确认后生效`, "ok");
    } catch (err: any) {
      showToast(err?.message || "生成会话演进提案失败", "error");
    }
  };

  const handleSwitchProvider = async (nextPid: string, retryText?: string) => {
    setPreferredProviderId(nextPid);
    if (!activeThreadId) return;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    try {
      const res: any = await api.switchSessionProvider(activeThreadId, nextPid, {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      const s = res.session || res;
      if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
        queueRevRef.current = s.queue_rev;
      }
      setDetail({ ...s, live: Boolean(s.is_live ?? true) });
      setConfigOptions(s.config_options || []);
      const switchedPerms: SupervisorPermission[] = s.pending_permissions || [];
      threadPermissionsCache.set(activeThreadId, switchedPerms);
      setPermissions((prev) => (samePermissionList(prev, switchedPerms) ? prev : switchedPerms));
      if (Array.isArray(res.events)) {
        setMessages(eventsToMessages(res.events));
      }
      setHasMoreEarlier(Boolean(res.has_more_earlier));
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
      setStreamNonce((n) => n + 1);
      await refreshThreads();

      const switchEv = Array.isArray(res.events)
        ? [...res.events].reverse().find((e: any) => e?.kind === "provider_switched")
        : null;
      const handoffTurns = Number(switchEv?.payload?.handoff_turns || 0);
      showToast(
        handoffTurns > 0
          ? `已切换至 ${nextPid} · 已移交 ${handoffTurns} 轮脱敏上下文`
          : `当前会话已切换至 ${nextPid}`,
        "ok"
      );

      if (retryText && retryText.trim()) {
        setTurning(true);
        await api.sendPrompt(activeThreadId, retryText.trim(), null, false);
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      const msg = err?.message || `切换至 ${nextPid} 失败`;
      setConnectError(msg);
      showToast(msg, "error");
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const handleSwitchProviderAndRetry = async (nextPid: string, retryText?: string) => {
    await handleSwitchProvider(nextPid, retryText || lastUserPrompt || undefined);
  };

  const handleSwitchWorktree = async (opts: {
    worktree_path?: string | null;
    create_worktree_task?: string;
  }) => {
    if (!activeThreadId) return;
    connectAbortRef.current?.abort();
    const ac = new AbortController();
    connectAbortRef.current = ac;
    setConnecting(true);
    setConnectError("");
    try {
      const res: any = await api.switchSessionWorktree(activeThreadId, opts, {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      const s = res.session || res;
      const liveNow = Boolean(s.is_live ?? s.live ?? false);
      if (typeof s.queue_rev === "number" && s.queue_rev >= queueRevRef.current) {
        queueRevRef.current = s.queue_rev;
      }
      setDetail({ ...s, live: liveNow });
      if (Array.isArray(s.config_options)) {
        setConfigOptions(s.config_options);
      }
      if (Array.isArray(res.events)) {
        setMessages(eventsToMessages(res.events));
      }
      setHasMoreEarlier(Boolean(res.has_more_earlier));
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
      if (liveNow) {
        setStreamNonce((n) => n + 1);
      }
      await refreshThreads();
      const createdBr = res.created_branch || s.created_branch;
      if (createdBr) {
        showToast(`已切出并切换至 Worktree：${createdBr}`, "ok");
      } else if (s.worktree_path) {
        const tail = String(s.worktree_path).replace(/\\/g, "/").split("/").filter(Boolean).pop();
        showToast(`已切换工作区至 Worktree：${tail || s.worktree_path}`, "ok");
      } else {
        showToast("已切换工作区回项目主目录", "ok");
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || ac.signal.aborted) return;
      const msg = err?.message || "切换 Worktree 失败";
      showToast(msg, "error");
      throw err;
    } finally {
      if (connectAbortRef.current === ac) {
        connectAbortRef.current = null;
      }
      setConnecting(false);
    }
  };

  const handleLoadEarlierFromServer = async () => {
    if (!activeThreadId || loadingEarlier || !hasMoreEarlier) return;
    const seqs = messages
      .map((m) => (typeof m.id === "number" ? m.id : Number.NaN))
      .filter((n) => Number.isFinite(n));
    const earliestSeq = seqs.length > 0 ? Math.min(...seqs) : Number.MAX_SAFE_INTEGER;
    setLoadingEarlier(true);
    try {
      const res = await api.listSessionEarlierEvents(activeThreadId, earliestSeq, 400);
      const earlierMsgs = eventsToMessages(res?.events || []);
      if (earlierMsgs.length > 0) {
        for (const em of earlierMsgs) {
          if (em.role === "assistant" && em.id !== undefined && em.id !== null) {
            historicalAssistantKeysRef.current.add(String(em.id));
          }
        }
        setMessages((prev) => [...earlierMsgs, ...prev]);
        setVisibleBlockCount((c) => c + earlierMsgs.length);
      }
      setHasMoreEarlier(Boolean(res?.has_more_earlier));
    } catch (err: any) {
      showToast(err?.message || "加载更早历史失败", "error");
    } finally {
      setLoadingEarlier(false);
    }
  };

  const handleRewindToUserMessage = async (msg: SupervisorMessage, idx: number) => {
    const parsed = parseUserMessageContent(msg.content || "");
    if (activeThreadId && typeof msg.id === "number") {
      try {
        const res: any = await api.rewindSession(activeThreadId, msg.id);
        setMessages(res?.events ? eventsToMessages(res.events) : messages.slice(0, idx));
        setStreamBuf("");
        setThoughtBuf("");
        setTurning(false);
      } catch (err: any) {
        showToast(err?.message || "回退会话失败", "error");
        return;
      }
    } else {
      setMessages((prev) => prev.slice(0, idx));
      setStreamBuf("");
      setThoughtBuf("");
      setTurning(false);
    }
    setComposerDraft(parsed.body);
    setComposerDraftChips(contextItemsToChips(parsed.items));
    showToast("已回退到该消息，修改后按 Enter 重新发送", "info");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || isRecordingShortcut()) return;
      if (useGraphStore.getState().activeTab !== "threads") return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const kb = loadUiPrefs().keybindings;

      // Toggle Git diff / actions drawer (default Ctrl+Shift+D)
      if (matchesShortcut(e, "daily.toggleDiff", kb)) {
        if (hasBlockingOverlay()) return;
        e.preventDefault();
        if (activeProject?.is_git || diffFiles.length > 0 || Boolean(qaOutput)) {
          React.startTransition(() => {
            if (!drawerOpen && drawerTab === "actions" && !qaOutput) setDrawerTab("diff");
            setDrawerOpen(!drawerOpen);
          });
        } else {
          showToast("当前目录非 Git 仓库，暂无代码变更抽屉", "info");
        }
        return;
      }

      // Rewind last user message back to composer (default Alt+Z)
      if (matchesShortcut(e, "daily.rewindMessage", kb)) {
        if (hasBlockingOverlay()) return;
        const target = e.target as HTMLElement | null;
        const inTerminal = Boolean(target?.closest(".ade-term-xterm-host, .xterm"));
        const inNonComposerInput =
          isEditableOrTerminalTarget(e.target) && !Boolean(target?.closest(".composer-textarea"));
        if (inTerminal || inNonComposerInput) return;
        if (turning || connecting) {
          showToast("当前对话正在生成中，请先按 Esc 中止后再撤回", "info");
          return;
        }
        let lastUserIdx = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role === "user") {
            lastUserIdx = i;
            break;
          }
        }
        if (lastUserIdx !== -1) {
          e.preventDefault();
          void handleRewindToUserMessage(messages[lastUserIdx], lastUserIdx);
        } else {
          showToast("当前会话没有可撤回的消息", "info");
        }
        return;
      }

      // Soft-delete active thread with 5s undo (default Ctrl+Shift+Backspace)
      if (matchesShortcut(e, "daily.deleteThread", kb)) {
        if (hasBlockingOverlay() || isEditableOrTerminalTarget(e.target)) return;
        if (activeThreadId) {
          e.preventDefault();
          const removed = softDeleteThread(activeThreadId);
          if (removed) {
            showToast(`已删除会话「${removed.title || "未命名会话"}」`, "info", {
              actionLabel: "撤回",
              onAction: () => {
                const restored = undoLastThreadDelete();
                if (restored) {
                  showToast(`已撤回删除「${restored.title || "未命名会话"}」`, "ok");
                }
              },
            });
          }
        }
        return;
      }

      // Escape: stop in-flight generation/connection when no drawer or modal is open
      if (!mod && !e.altKey && !e.shiftKey && e.key === "Escape") {
        if (hasBlockingOverlay() || drawerOpen) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest(".ade-term-xterm-host, .xterm")) return;
        if (turning || connecting) {
          e.preventDefault();
          handleStop();
        }
        return;
      }

      // Ctrl+Z: undo pending thread soft-delete when not typing in a non-empty input
      if (mod && !e.shiftKey && !e.altKey && key === "z") {
        if (hasBlockingOverlay() || !hasPendingThreadDelete()) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest(".ade-term-xterm-host, .xterm")) return;
        const isComposerEmpty =
          target instanceof HTMLTextAreaElement &&
          target.classList.contains("composer-textarea") &&
          target.value.length === 0;
        if (isEditableOrTerminalTarget(e.target) && !isComposerEmpty) return;
        e.preventDefault();
        const restored = undoLastThreadDelete();
        if (restored) {
          showToast(`已撤回删除「${restored.title || "未命名会话"}」`, "ok");
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    activeProject?.is_git,
    activeThreadId,
    connecting,
    diffFiles.length,
    drawerOpen,
    drawerTab,
    hasPendingThreadDelete,
    messages,
    qaOutput,
    setDrawerOpen,
    setDrawerTab,
    showToast,
    softDeleteThread,
    turning,
    undoLastThreadDelete,
  ]);

  const handleRunQuickAction = async (actionId: string, label: string) => {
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
      showToast(res.ok ? `${label} 完成` : `${label} 退出码 ${res.exit_code}`, res.ok ? "ok" : "error");
    } catch (err: any) {
      setQaOutput({ label, ok: false, text: err?.message || "执行失败" });
      showToast(err?.message || "执行失败", "error");
    } finally {
      setRunningQa(null);
    }
  };

  const handleCreateWorktree = async () => {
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
  };

  const currentProviderId = detail?.provider_id || defaultPid;
  const fallbackProviders = providers
    .filter((p) => (p.provider_id || p.id) !== currentProviderId && p.available)
    .map((p) => p.provider_id || p.id || "");
  const isLive = Boolean(detail?.live);
  const workflows = overview?.workflows || [];

  const openWindow = useWindowStore((s) => s.openWindow);
  const openImageLightbox = useWindowStore((s) => s.openImageLightbox);
  const pinnedInThread = usePluginUiStore((s) => s.pinnedInThread);
  const bubbleEnabledMap = usePluginUiStore((s) => s.bubbleEnabled);
  const pinWidgetInThread = usePluginUiStore((s) => s.pinWidgetInThread);
  const unpinWidgetInThread = usePluginUiStore((s) => s.unpinWidgetInThread);
  const setBubbleEnabled = usePluginUiStore((s) => s.setBubbleEnabled);
  const setOpenDockPopoverId = usePluginUiStore((s) => s.setOpenDockPopoverId);
  const { locale, t, pick } = useI18n();
  const policyOptions = getPolicyOptions(locale);

  const currentPermissionPolicy = detail?.permission_policy || preferredPermissionPolicy;
  const currentPolicyMeta = policyOptions.find((p) => p.value === currentPermissionPolicy);
  const permissionControl = (
    <SelectPopover
      size="pill"
      preferDirection="up"
      minMenuWidth={260}
      maxMenuWidth={296}
      leadingIcon={<Shield size={13} />}
      className="composer-perm-pill"
      title={`${currentPolicyMeta?.label || pick("权限闸门", "Permission Gate")} · ${pick("Workflow 工作台权限闸门（兜底拦截所有 ACP 引擎的敏感路径与越界操作）", "Orlo permission guard for all ACP tool calls")}`}
      value={currentPermissionPolicy}
      options={policyOptions.map((p) => ({
        value: p.value,
        label: p.label,
        subtitle: p.description,
        badge: p.badge,
      }))}
      onChange={(val) => {
        const nextPol = val as
          | "auto_all"
          | "auto_workspace_edit"
          | "auto_safe_all"
          | "auto_wf_read"
          | "ask_all";
        setPreferredPermissionPolicy(nextPol);
        if (activeThreadId) {
          void api
            .setSessionPolicy(activeThreadId, nextPol)
            .then(() => {
              setDetail((d) => (d ? { ...d, permission_policy: nextPol } : d));
              showToast(
                nextPol === "auto_all"
                  ? pick("已切换为完全放行（仍保留隐私模式与关键流程人工确认）", "Switched to Allow All (privacy & L2 gates remain active)")
                  : pick("已更新操作审批策略", "Permission policy updated"),
                nextPol === "auto_all" ? "info" : "ok"
              );
            })
            .catch((err: any) => showToast(err?.message || t("common.opFailed"), "error"));
        }
      }}
    />
  );

  const activeSplitKey = selectedDiffPath
    ? `diff:${selectedDiffPath}`
    : selectedCanvasWfId
    ? `canvas:${selectedCanvasWfId}`
    : activeSplitDocId && splitDocs.length > 0
    ? `md:${activeSplitDocId}`
    : previewFileTarget
    ? `code:${previewFileTarget.path}:${previewFileTarget.lineTag || ""}`
    : bgTaskSplitOpen
    ? "bg-tasks"
    : "";

  const activeSplitIsFull =
    (Boolean(selectedDiffPath) && diffLayoutMode === "full") ||
    (Boolean(selectedCanvasWfId) && canvasLayoutMode === "full") ||
    (Boolean(activeSplitDocId) && splitDocs.length > 0 && mdLayoutMode === "full") ||
    (Boolean(previewFileTarget) && codePreviewLayoutMode === "full") ||
    (bgTaskSplitOpen && bgTaskLayoutMode === "full");

  const hasAnySplitMounted = Boolean(activeSplitKey);
  const hasSplitPane = hasAnySplitMounted && !activeSplitIsFull && splitAnimPhase !== "closing";

  useEffect(() => {
    const isNowActive = Boolean(activeSplitKey);
    const wasActive = prevSplitActiveRef.current;
    prevSplitActiveRef.current = isNowActive;
    if (!isNowActive) {
      cancelPendingSplitClose();
      setSplitAnimPhase("open");
      return;
    }
    cancelPendingSplitClose();
    const instant =
      typeof document !== "undefined" &&
      (document.documentElement.getAttribute("data-perf-mode") === "lite" ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    if (!wasActive && !instant) {
      setSplitAnimPhase("entering");
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setSplitAnimPhase("open");
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }
    setSplitAnimPhase("open");
  }, [activeSplitKey, cancelPendingSplitClose]);

  const splitPaneStyle: React.CSSProperties | undefined = splitPaneWidth
    ? { flex: `0 0 ${splitPaneWidth}px`, width: splitPaneWidth }
    : undefined;
  const drawerStyle: React.CSSProperties | undefined =
    drawerOpen && drawerWidth ? { width: drawerWidth } : undefined;

  const threadKey = activeThreadId || "__draft__";
  const uiPlugins = useMemo(
    () => (overview?.plugins || []).filter((p) => isPluginUiCapable(p)),
    [overview?.plugins]
  );
  const pinnedPlugins = useMemo(() => {
    const ids = pinnedInThread[threadKey] || [];
    return ids
      .map((id) => uiPlugins.find((p) => (p.tool_id || p.id) === id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
  }, [pinnedInThread, threadKey, uiPlugins]);

  const { enrichedSlashCommands, handleSlashCommand } = useSlashCommands({
    activeThreadId,
    threadKey,
    messagesCount: messages.length,
    orchProfiles,
    orchProfileId,
    workflows,
    uiPlugins,
    overview,
    pendingThemeApplyRef,
    startNewThreadDraft,
    setDrawerTab,
    setDrawerOpen,
    setActiveTab,
    pinWidgetInThread,
    setOpenDockPopoverId,
    setComposerDraft,
    handleExtractMemory,
    handleCompactSession,
    handleEvolveThread,
    handleSendInThread,
    runExplicitMultiAgentDispatch,
    handleResume,
    openLaunchModal,
    showToast,
  });

  return (
    <div ref={workspaceRef} className="ade-workspace">
      <div ref={mainColRef} className="ade-main-column">
        {activeSubSessionId ? (
          <SubSessionView
            parentSessionId={activeSubParentId}
            parentTitle={activeSubParentTitle}
            subSessionId={activeSubSessionId}
            delegation={activeDelegation}
            siblings={activeSubSiblings}
            traceDisplayMode={traceDisplayMode}
            onBack={closeSubSession}
            onSelectSibling={(nextSubId) => openSubSession(activeSubParentId, nextSubId)}
            onStopDelegation={handleStopDelegation}
            showToast={showToast}
          />
        ) : (
        <>
        <WorkbenchHeader
          activeThreadId={activeThreadId}
          detail={detail}
          setDetail={setDetail}
          turning={turning}
          isLive={isLive}
          connecting={connecting}
          projects={projects}
          activeProject={activeProject}
          currentBranch={diffCurrentBranch}
          useWorktreeForNew={useWorktreeForNew}
          setUseWorktreeForNew={setUseWorktreeForNew}
          onBranchChanged={() => void refreshProjectContext()}
          onSwitchWorktree={handleSwitchWorktree}
          setSelectedProjectId={setSelectedProjectId}
          onPickNewProjectFolder={handlePickNewProjectFolder}
          onRenameThread={renameThread}
          onResume={() => void handleResume()}
          runningQa={runningQa}
          onRunQuickAction={(id, label) => void handleRunQuickAction(id, label)}
          orchProfiles={orchProfiles}
          orchProfileId={orchProfileId}
          setOrchProfileId={setOrchProfileId}
          messagesCount={messages.length}
          extractStatus={extractStatus}
          extractingMemory={extractingMemory}
          onExtractMemory={() => void handleExtractMemory()}
          chatWidth={chatWidth}
          setChatWidth={setChatWidth}
          homeLayout={homeLayout}
          setHomeLayout={setHomeLayout}
          traceDisplayMode={traceDisplayMode}
          setTraceDisplayMode={setTraceDisplayMode}
          diffFilesCount={diffFiles.length}
          hasQaOutput={Boolean(qaOutput)}
          drawerOpen={drawerOpen}
          drawerTab={drawerTab}
          setDrawerOpen={setDrawerOpen}
          setDrawerTab={setDrawerTab}
          terminalOpen={terminalOpen}
          onToggleTerminal={() => setTerminalOpen((v) => !v)}
          overviewOpen={overviewOpen}
          onOverviewOpenChange={(nextOpen) => {
            setOverviewOpen(nextOpen);
            if (nextOpen) {
              void refreshBgTasks();
              void refreshDelegations();
            }
          }}
          bgTasks={commandBgTasks}
          onSelectBgTask={(taskId) => handleOpenBgTasks(taskId)}
          onStopBgTask={handleStopBgTask}
          onRemoveBgTask={handleRemoveBgTask}
          onClearFinishedBgTasks={handleClearFinishedBgTasks}
          delegations={delegations}
          activeSubSessionId={activeSubSessionId}
          onOpenSubSession={handleOpenSubSession}
          onStopDelegation={handleStopDelegation}
          showToast={showToast}
        />

        {/* Main Center: Hero New-Thread (4 Selectable Layouts) OR Active Editorial Conversation */}
        {!activeThreadId ? (
          <DailyHomeStage
            homeLayout={homeLayout}
            holidayTheme={holidayTheme}
            sendShortcut={sendShortcut}
            activeProject={activeProject}
            projects={projects}
            setSelectedProjectId={setSelectedProjectId}
            onPickNewProjectFolder={handlePickNewProjectFolder}
            useWorktreeForNew={useWorktreeForNew}
            setUseWorktreeForNew={setUseWorktreeForNew}
            orchProfiles={orchProfiles}
            orchProfileId={orchProfileId}
            setOrchProfileId={setOrchProfileId}
            mcpServers={mcpServers}
            mcpPopoverOpen={mcpPopoverOpen}
            setMcpPopoverOpen={setMcpPopoverOpen}
            mcpPopoverRef={mcpPopoverRef}
            mcpHoverPill={mcpHoverPill}
            setMcpHoverPill={setMcpHoverPill}
            onQuickToggleMcp={handleQuickToggleMcp}
            connectError={connectError}
            setConnectError={setConnectError}
            defaultPid={defaultPid}
            setPreferredProviderId={setPreferredProviderId}
            fallbackProviders={fallbackProviders}
            isAuthErrorText={isAuthErrorText}
            onQuickAuthLogin={handleQuickAuthLogin}
            setActiveTab={setActiveTab}
            effectiveWorktreePath={effectiveWorktreePath}
            permissionControl={permissionControl}
            connecting={connecting}
            composerDraft={composerDraft}
            setComposerDraft={setComposerDraft}
            composerDraftChips={composerDraftChips}
            setComposerDraftChips={setComposerDraftChips}
            enrichedSlashCommands={enrichedSlashCommands}
            onSlashCommand={handleSlashCommand}
            onCreateAndSend={handleCreateAndSend}
            onStop={handleStop}
            uiPlugins={uiPlugins}
            threadKey={threadKey}
            pinnedPlugins={pinnedPlugins}
            bubbleEnabledMap={bubbleEnabledMap}
            unpinWidgetInThread={unpinWidgetInThread}
            setBubbleEnabled={setBubbleEnabled}
            showToast={showToast}
            threads={threads}
            workflows={workflows}
            selectThread={selectThread}
            openLaunchModal={openLaunchModal}
            diffFilesCount={diffFiles.length}
            diffCurrentBranch={diffCurrentBranch}
            onOpenDiffDrawer={() => {
              setDrawerTab("diff");
              setDrawerOpen(true);
            }}
            onToggleTerminal={() => setTerminalOpen((v) => !v)}
          />
        ) : (
          <>
            {/* Active Conversation Stream + Left Turn Minimap */}
            <div className="ade-chat-stage-wrap">
              <TurnMinimap
                turns={userTurns}
                activeTurnKey={activeTurnKey}
                threadTitle={detail?.title}
                onJumpToTurn={handleJumpToTurn}
              />
            <div
              ref={scrollRef}
              className={`ade-chat-scroll ${userTurns.length >= 2 ? "has-minimap" : ""}`}
              onScroll={() => {
                const el = scrollRef.current;
                if (!el) return;
                stickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                syncActiveTurnFromScroll();
              }}
            >
              <div className="ade-chat-column">
                {connectError && (
                  <div className="agent-error-card">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                      <AlertCircle size={14} />
                      <span>ACP 连接异常 ({currentProviderId})</span>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", wordBreak: "break-all" }}>
                      {connectError}
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button type="button" className="btn btn-xs" onClick={() => void handleResume()}>
                        <RotateCcw size={11} />
                        <span>重试连接</span>
                      </button>
                      {fallbackProviders.slice(0, 2).map((alt) => (
                        <button
                          key={alt}
                          type="button"
                          className="btn btn-xs btn-tinted"
                          onClick={() => void handleSwitchProviderAndRetry(alt)}
                        >
                          <RefreshCw size={11} />
                          <span>用 {alt} 新建接力</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}


                {messages.length === 0 && !turning && !connecting && (
                  <div className="ade-chat-empty">
                    <Sparkles size={18} style={{ color: "var(--accent)" }} />
                    <div>会话已就绪，在下方输入指令即可开始协作。</div>
                  </div>
                )}

                {(() => {
                  const totalBlocks = groupedBlocks.length;
                  const hiddenCount = Math.max(0, totalBlocks - visibleBlockCount);
                  const blocks = hiddenCount > 0 ? groupedBlocks.slice(-visibleBlockCount) : groupedBlocks;
                  const lastBlock = blocks[blocks.length - 1];
                  const attachLiveToLastTrace =
                    Boolean(connecting || turning) && lastBlock?.type === "trace" && !streamBuf;
                  const showLiveAssistant = Boolean((connecting || turning) && streamBuf);
                  let lastAssistantBlockIdx = -1;
                  for (let i = blocks.length - 1; i >= 0; i -= 1) {
                    if (blocks[i]?.type === "assistant") {
                      lastAssistantBlockIdx = i;
                      break;
                    }
                  }
                  const hasLiveAfterLastBlock = Boolean(
                    (connecting || turning) && (!attachLiveToLastTrace || showLiveAssistant)
                  );
                  const liveTurnHasPriorBlock =
                    lastBlock?.type === "trace" || lastBlock?.type === "assistant";

                  return (
                    <>
                      {(hiddenCount > 0 || hasMoreEarlier) && (
                        <div className="ade-history-load-more">
                          <span>
                            {hiddenCount > 0
                              ? `已折叠更早的 ${hiddenCount} 条对话记录以保持流畅`
                              : "服务器还有更早的会话历史记录"}
                          </span>
                          {hiddenCount > 0 ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-xs btn-secondary"
                                onClick={() => setVisibleBlockCount((c) => c + 40)}
                              >
                                加载更早 40 条
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs btn-ghost"
                                onClick={() => setVisibleBlockCount(totalBlocks)}
                              >
                                展开全部
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              disabled={loadingEarlier}
                              onClick={() => void handleLoadEarlierFromServer()}
                            >
                              {loadingEarlier ? "正在加载…" : "从历史库加载更早记录"}
                            </button>
                          )}
                        </div>
                      )}
                      {blocks.map((block, bIdx) => {
                        if (block.type === "user") {
                          const m = block.msg;
                          const turnKey = String(m.id ?? block.origIdx);
                          const parsedUser = parseUserMessageContent(m.content || "");
                          return (
                            <div
                              key={turnKey}
                              ref={(el) => {
                                turnElMapRef.current[turnKey] = el;
                              }}
                              data-turn-key={turnKey}
                              className={`ade-msg-user ${highlightedTurnKey === turnKey ? "is-turn-flash" : ""}`}
                            >
                              <div className="ade-msg-user-wrap">
                                {m.attachments && m.attachments.length > 0 && (
                                  <div className="ade-msg-user-images">
                                    {m.attachments.map((att, attIdx) => {
                                      const imgUrl = appendAuthToken(att.url);
                                      return (
                                        <button
                                          key={att.id || att.url}
                                          type="button"
                                          className="ade-msg-user-img-btn"
                                          title={`预览 ${att.name}`}
                                          onClick={() => {
                                            const gallery = (m.attachments || []).map((item) => {
                                              const url = appendAuthToken(item.url);
                                              return {
                                                id: item.id,
                                                src: url,
                                                title: item.name,
                                                mimeType: item.mime_type,
                                                externalUrl: url,
                                              };
                                            });
                                            openImageLightbox(gallery, attIdx);
                                          }}
                                        >
                                          <img src={imgUrl} alt={att.name} className="ade-msg-user-img" />
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                                <UserMessageContextChips
                                  items={parsedUser.items}
                                  onShowToast={showToast}
                                />
                                {parsedUser.body.trim() && (
                                  <div className="ade-msg-user-bubble">{parsedUser.body}</div>
                                )}
                                <div className="ade-msg-user-actions">
                                  <button
                                    type="button"
                                    className="ade-msg-action-btn"
                                    title="复制消息"
                                    aria-label="复制消息"
                                    onClick={() => {
                                      void navigator.clipboard?.writeText(parsedUser.body || m.content);
                                      showToast("已复制消息", "ok");
                                    }}
                                  >
                                    <Copy size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    className="ade-msg-action-btn"
                                    title="撤回并重新编辑 (Alt+Z 撤回最近一条)"
                                    aria-label="撤回并重新编辑"
                                    onClick={() => void handleRewindToUserMessage(m, block.origIdx)}
                                  >
                                    <RotateCcw size={13} />
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        }

                        if (block.type === "trace") {
                          const isActiveTail = attachLiveToLastTrace && bIdx === blocks.length - 1;
                          const matchedToolPlugins: typeof uiPlugins = [];
                          const seenToolPids = new Set<string>();
                          for (const it of block.items) {
                            const tName = it.toolCall?.title || "";
                            const matched = matchPluginForToolName(tName, uiPlugins);
                            if (matched) {
                              const pid = matched.tool_id || matched.id || "";
                              if (pid && !seenToolPids.has(pid)) {
                                seenToolPids.add(pid);
                                matchedToolPlugins.push(matched);
                              }
                            }
                          }
                          return (
                            <React.Fragment key={block.id}>
                              {block.isTurnStart && (
                                <div className="ade-turn-provider-eyebrow" data-testid="turn-provider-eyebrow">
                                  <span className="ade-ai-avatar">
                                    <HarnessAvatar providerId={block.providerId || currentProviderId} size={14} />
                                  </span>
                                  <span className="mono">{block.providerId || currentProviderId}</span>
                                </div>
                              )}
                              <TurnTraceGroup
                                items={block.items}
                                startTs={block.startTs}
                                endTs={block.endTs}
                                isLive={isActiveTail}
                                isContinuation={Boolean(block.isTurnContinuation)}
                                unified={block.unified}
                                segments={block.segments}
                                hasFinalReply={block.hasFinalReply}
                                wasCancelled={block.wasCancelled}
                                liveThought={isActiveTail ? thoughtBuf : ""}
                                providerLabel={block.providerId || currentProviderId}
                              />
                              {matchedToolPlugins.length > 0 && (
                                <div className="ade-trace-plugin-widgets">
                                  {matchedToolPlugins.map((p) => {
                                    const pid = p.tool_id || p.id || "";
                                    const isPinned = (pinnedInThread[threadKey] || []).includes(pid);
                                    const isBubbleOn = resolveBubbleEnabled(p, bubbleEnabledMap);
                                    return (
                                      <PluginWidgetCard
                                        key={`${block.id}-${pid}`}
                                        plugin={p}
                                        mode="inline"
                                        defaultCollapsed
                                        isPinned={isPinned}
                                        isBubbleOn={isBubbleOn}
                                        onTogglePin={() =>
                                          isPinned
                                            ? unpinWidgetInThread(threadKey, pid)
                                            : pinWidgetInThread(threadKey, pid)
                                        }
                                        onToggleBubble={() => setBubbleEnabled(pid, !isBubbleOn)}
                                        onOpenFloating={() => openPluginFloatingWindow(p)}
                                        onShowToast={showToast}
                                      />
                                    );
                                  })}
                                </div>
                              )}
                            </React.Fragment>
                          );
                        }

                        if (block.type === "switch_group") {
                          return <SystemSwitchDivider key={block.id} block={block} />;
                        }

                        if (block.type === "system") {
                          const m = block.msg;
                          if (m.kind === "workflow_milestone") {
                            const meta = (m.meta || {}) as Record<string, any>;
                            const wfId = String(meta.workflow_id || "");
                            const runId = String(meta.run_id || "");
                            const statusRaw = String(meta.status || "").toUpperCase();
                            const stepId = String(meta.step_id || "");
                            const rawSummary = String(meta.summary || "");
                            const wfName =
                              workflows.find((w) => w.id === wfId)?.name || wfId || "工作流";
                            const statusMeta =
                              statusRaw === "WAITING_HUMAN"
                                ? { label: "待人工审批", badge: "badge-amber", tone: "tone-amber" }
                                : statusRaw === "WAITING_AI"
                                  ? { label: "待 AI 处理", badge: "badge-violet", tone: "" }
                                  : statusRaw === "RUNNING"
                                    ? { label: "运行中", badge: "badge-accent", tone: "" }
                                    : statusRaw === "SUCCEEDED" || statusRaw === "COMPLETED"
                                      ? { label: "已完成", badge: "badge-emerald", tone: "tone-emerald" }
                                      : statusRaw === "FAILED"
                                        ? { label: "执行失败", badge: "badge-danger", tone: "tone-danger" }
                                        : statusRaw === "CANCELLED"
                                          ? { label: "已取消", badge: "badge-muted", tone: "" }
                                          : { label: statusRaw || "进度更新", badge: "badge-muted", tone: "" };
                            const friendlySummary = rawSummary
                              .replace(/^Awaiting human L2 approval at gate\s+'([^']+)'\.?/i, "等待人工确认节点「$1」批准继续")
                              .replace(/^Waiting AI resolution at\s+'([^']+)'\.?/i, "等待 AI 处理节点「$1」");
                            const stepLabel = stepId ? `节点 ${stepId}` : "";
                            return (
                              <div
                                key={m.id ?? block.origIdx}
                                className={`ade-wf-milestone-card ${statusMeta.tone}`}
                              >
                                <div className="ade-wf-milestone-main">
                                  <div className="ade-wf-milestone-head">
                                    <Workflow size={13.5} className="ade-wf-milestone-ico" />
                                    <span className="ade-wf-milestone-title" title={wfName}>
                                      {wfName}
                                    </span>
                                    <span className={`badge ${statusMeta.badge}`}>{statusMeta.label}</span>
                                    {stepLabel && (
                                      <span className="badge badge-muted mono">{stepLabel}</span>
                                    )}
                                  </div>
                                  {friendlySummary && (
                                    <div className="ade-wf-milestone-summary">{friendlySummary}</div>
                                  )}
                                </div>
                                {(wfId || runId) && (
                                  <div className="ade-wf-milestone-actions">
                                    {statusRaw === "WAITING_HUMAN" && (
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-primary"
                                        onClick={() => {
                                          if (runId) void selectRun(runId);
                                          setActiveTab("inbox");
                                        }}
                                      >
                                        <span>去审批</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn btn-xs btn-secondary"
                                      onClick={() => {
                                        if (wfId) void loadGraph(wfId);
                                        if (runId) void selectRun(runId);
                                        setMode("run");
                                        setActiveTab("studio");
                                      }}
                                    >
                                      <span>查看画布</span>
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          }
                          const isBreaker = m.kind === "storm_breaker";
                          return (
                            <div
                              key={m.id ?? block.origIdx}
                              className={`ade-chat-system-divider ${isBreaker ? "is-warn" : ""}`}
                            >
                              {isBreaker ? <Shield size={12} /> : <RefreshCw size={11.5} />}
                              <span>{m.content}</span>
                            </div>
                          );
                        }

                        if (block.type === "error") {
                          const m = block.msg;
                          const errProviderId = block.providerId || currentProviderId;
                          return (
                            <div key={m.id ?? block.origIdx} className="agent-error-card">
                              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                                <AlertCircle size={14} />
                                <span>{errProviderId} 执行异常</span>
                              </div>
                              <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                                {m.content}
                              </div>
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                {isAuthErrorText(m.content) && (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-primary"
                                    onClick={() => void handleQuickAuthLogin(errProviderId)}
                                  >
                                    <KeyRound size={11} />
                                    <span>检查登录 / 去登录</span>
                                  </button>
                                )}
                                {lastUserPrompt && (
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => void handleSendInThread(lastUserPrompt, lastUserPrompt, [])}
                                  >
                                    <RotateCcw size={11} />
                                    <span>重试上条</span>
                                  </button>
                                )}
                                {fallbackProviders.slice(0, 2).map((alt) => (
                                  <button
                                    key={alt}
                                    type="button"
                                    className="btn btn-xs btn-tinted"
                                    onClick={() => void handleSwitchProviderAndRetry(alt, lastUserPrompt)}
                                  >
                                    <RefreshCw size={11} />
                                    <span>切换至 {alt} 接力</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        }

                        const m = block.msg;
                        const msgKey = String(m.id ?? block.origIdx);
                        const relTime = formatCompactAgo(m.created_at);
                        const isHistorical =
                          m.id !== undefined &&
                          m.id !== null &&
                          historicalAssistantKeysRef.current.has(String(m.id));
                        let handoff = msgHandoffMapRef.current.get(msgKey);
                        if (!handoff) {
                          if (isHistorical) {
                            handoff = { seedLen: m.content.length, fromLive: false };
                          } else {
                            handoff = computeLiveHandoffSeed(m.content, lastLiveMsgProgressRef.current);
                            if (handoff.fromLive) {
                              lastLiveMsgProgressRef.current = { text: "", revealedLen: 0 };
                            }
                          }
                          msgHandoffMapRef.current.set(msgKey, handoff);
                        }
                        const effIsIntermediate = Boolean(
                          block.isIntermediate ||
                            (hasLiveAfterLastBlock && bIdx === blocks.length - 1)
                        );
                        const effHideHeader = Boolean(block.isTurnContinuation || effIsIntermediate);
                        return (
                          <AssistantMessageItem
                            key={msgKey}
                            msgKey={`${activeThreadId || "msg"}-${msgKey}`}
                            providerId={block.providerId || currentProviderId}
                            content={m.content}
                            relTime={relTime}
                            smoothReveal={!isHistorical}
                            initialRevealLen={handoff.seedLen}
                            skipEnterAnim={handoff.fromLive}
                            isIntermediate={effIsIntermediate}
                            hideHeader={effHideHeader}
                            onRevealTick={handleLiveRevealScrollTick}
                            onCopy={handleCopyAssistantContent}
                            onOpenSplit={openMarkdownInSplit}
                            backgroundTasks={
                              !showLiveAssistant && !effIsIntermediate && bIdx === lastAssistantBlockIdx
                                ? sessionBgTasks
                                : undefined
                            }
                            onOpenBackgroundTasks={handleOpenBgTasks}
                            onStopBackgroundTask={handleStopBgTask}
                            changedFiles={
                              !showLiveAssistant &&
                              !effIsIntermediate &&
                              bIdx === lastAssistantBlockIdx &&
                              activeProject?.is_git &&
                              diffFiles.length > 0
                                ? diffFiles
                                : undefined
                            }
                            onReviewChanges={() => {
                              setDrawerTab("diff");
                              setDrawerOpen(true);
                            }}
                            onSelectChangedFile={handleSelectDiffNav}
                            onExpandArtifact={(art) =>
                              openWindow({
                                id: `artifact-${msgKey}-${art.id}`,
                                kind: "artifact_preview",
                                title: art.title,
                                runId: activeThreadId || "",
                                artifact: art,
                                w: 880,
                                h: 600,
                              })
                            }
                          />
                        );
                      })}

                      {/* Live Thinking Trace (keeps trace indent when not attached to last trace) */}
                      {(connecting || turning) && !attachLiveToLastTrace && !streamBuf && (
                        <div className="ade-live-turn">
                          {!liveTurnHasPriorBlock && (
                            <div className="ade-turn-provider-eyebrow">
                              <span className="ade-ai-avatar">
                                <HarnessAvatar providerId={currentProviderId} size={14} />
                              </span>
                              <span className="mono">{currentProviderId}</span>
                            </div>
                          )}
                          <TurnTraceGroup
                            items={[]}
                            isLive
                            isContinuation={liveTurnHasPriorBlock}
                            unified={traceDisplayMode === "unified"}
                            liveThought={thoughtBuf}
                            providerLabel={currentProviderId}
                          />
                        </div>
                      )}

                      {/* Live Streaming Assistant Reply (direct sibling of finalized AssistantMessageItem -> 0px shift on handoff) */}
                      {showLiveAssistant && (
                        <AssistantMessageItem
                          key="live-assistant-stream"
                          msgKey="live-assistant-stream"
                          providerId={currentProviderId}
                          content={streamBuf}
                          isLive
                          hideHeader={liveTurnHasPriorBlock}
                          backgroundTasks={sessionBgTasks}
                          onOpenBackgroundTasks={handleOpenBgTasks}
                          onStopBackgroundTask={handleStopBgTask}
                          onRevealProgress={handleLiveMsgRevealProgress}
                          onRevealTick={handleLiveRevealScrollTick}
                        />
                      )}
                    </>
                  );
                })()}

              </div>
            </div>
            </div>

            {/* Bottom Unified ADE Composer + Docked Quick Permission Approval */}
            <div className="ade-composer-dock">
              <div className="ade-composer-dock-inner">
                {permissions.length > 0 && (
                  <div
                    className={`ade-perm-dock ${permissions.length > 1 ? "is-multi" : ""}`}
                    role="region"
                    aria-label={t("nav.inbox")}
                  >
                    {permissions.length > 1 && (
                      <div className="ade-perm-dock-summary">
                        <Shield size={12} className="ade-perm-dock-ico" />
                        <span>{t("daily.pendingPermsCount", { n: permissions.length })}</span>
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-tinted"
                          onClick={() => {
                            if (!activeThreadId) return;
                            const batch = [...permissions];
                            threadPermissionsCache.set(activeThreadId, []);
                            setPermissions([]);
                            for (const p of batch) {
                              const rejectOpt = (p.options || []).find((o) =>
                                String(o.kind || "").toLowerCase().includes("reject")
                              );
                              void api
                                .resolvePermission(
                                  activeThreadId,
                                  p.request_id,
                                  rejectOpt?.optionId,
                                  !rejectOpt
                                )
                                .catch(() => {});
                            }
                            void refreshThreads();
                            showToast(
                              pick(`已批量拒绝 ${batch.length} 项权限请求`, `Rejected ${batch.length} permission requests`),
                              "info"
                            );
                          }}
                        >
                          {t("daily.batchRejectAll")}
                        </button>
                      </div>
                    )}
                    {permissions.map((perm, idx) => (
                      <PermissionApprovalCard
                        key={perm.request_id}
                        perm={perm}
                        enableHotkeys={idx === 0}
                        onSelectPermOption={handleSelectPermissionOption}
                      />
                    ))}
                  </div>
                )}
                {pinnedPlugins.length > 0 && (
                  <div className="ade-pinned-widgets-stack">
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
                )}
                {(detail?.queued_prompts || []).length > 0 && (() => {
                  const queuedList = detail?.queued_prompts || [];
                  const waitStatus =
                    activeRunningSubagents > 0
                      ? `正在等待 ${activeRunningSubagents} 个子智能体`
                      : turning
                        ? "正在等待当前回复完成"
                        : "";
                  return (
                    <div
                      className={`ade-queue-dock${queueCollapsed ? " is-collapsed" : ""}`}
                      data-testid="composer-queue-dock"
                      role="region"
                      aria-label="排队消息"
                    >
                      <div className="ade-queue-header">
                        <div
                          className="ade-queue-header-meta"
                          onClick={() => setQueueCollapsed((v) => !v)}
                        >
                          <span className="ade-queue-title">排队消息</span>
                          <span className="ade-queue-count mono">{queuedList.length}</span>
                          {waitStatus && <span className="ade-queue-status">{waitStatus}</span>}
                        </div>
                        <button
                          type="button"
                          className="ade-queue-collapse-btn"
                          data-testid="composer-queue-toggle-btn"
                          aria-expanded={!queueCollapsed}
                          aria-label={queueCollapsed ? "展开排队消息" : "收起排队消息"}
                          onClick={() => setQueueCollapsed((v) => !v)}
                        >
                          <ChevronDown size={15} strokeWidth={1.9} />
                        </button>
                      </div>
                      {!queueCollapsed && (
                        <div className="ade-queue-list">
                          {queuedList.map((q) => {
                            const isSteering = steeringQueueId === q.id;
                            const isRemoving = removingQueueId === q.id;
                            const busyItem = isSteering || isRemoving;
                            return (
                              <div
                                key={q.id}
                                className="ade-queue-item"
                                data-testid={`queued-prompt-row-${q.id}`}
                              >
                                <span className="ade-queue-text" title={q.text}>
                                  {q.preview || q.text}
                                </span>
                                {(q.attachments_count || 0) > 0 && (
                                  <span className="ade-queue-att-tag mono">
                                    {q.attachments_count} 附件
                                  </span>
                                )}
                                <div className="ade-queue-actions">
                                  <button
                                    type="button"
                                    className="ade-queue-icon-btn is-steer"
                                    data-testid={`queued-prompt-steer-${q.id}`}
                                    title="立即发送（插队）"
                                    aria-label="立即发送（插队）"
                                    disabled={busyItem}
                                    onClick={() => void handleSteerQueuedPrompt(q.id)}
                                  >
                                    {isSteering ? (
                                      <Loader2 size={14} className="spin" />
                                    ) : (
                                      <ArrowRight size={15} strokeWidth={1.85} />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    className="ade-queue-icon-btn is-edit"
                                    data-testid={`queued-prompt-edit-${q.id}`}
                                    title="编辑（移回输入框）"
                                    aria-label="编辑（移回输入框）"
                                    disabled={busyItem}
                                    onClick={() => void handleEditQueuedPrompt(q)}
                                  >
                                    <Pencil size={14} strokeWidth={1.85} />
                                  </button>
                                  <button
                                    type="button"
                                    className="ade-queue-icon-btn is-remove"
                                    data-testid={`queued-prompt-remove-${q.id}`}
                                    title="删除排队消息"
                                    aria-label="删除排队消息"
                                    disabled={busyItem}
                                    onClick={() => void handleRemoveQueuedPrompt(q.id)}
                                  >
                                    <Trash2 size={14} strokeWidth={1.85} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
                <div
                  className="ade-home-console is-active-chat"
                  data-holiday-frame={holidayTheme || undefined}
                >
                  {holidayTheme && <HolidayComposerDecor theme={holidayTheme} />}
                  <div className="ade-home-console-composer">
                    <AgentComposer
                      variant="main"
                  contextMode="thread"
                  projectId={activeProject?.id}
                  worktreePath={effectiveWorktreePath}
                  autoAttachSelectedNode={false}
                  placeholder={t("daily.composerPlaceholder")}
                  providerId={currentProviderId}
                  onChangeProvider={(nextPid) => {
                    if (nextPid !== currentProviderId) {
                      void handleSwitchProvider(nextPid);
                    }
                  }}
                  configOptions={configOptions}
                  loadingModels={connecting}
                  extraFooterLeft={permissionControl}
                  onChangeConfig={(cid, val, label) => {
                    if (!activeThreadId || !isLive) {
                      showToast("请先恢复连接后再切换模型或思考深度", "info");
                      return;
                    }
                    void api
                      .setSessionConfig(activeThreadId, cid, val)
                      .then((updated: any) => {
                        if (Array.isArray(updated?.config_options)) {
                          setConfigOptions(updated.config_options);
                        }
                        showToast(
                          cid === "model" ? `已切换模型：${label || val}` : `已切换 ${cid}：${label || val}`,
                          "ok"
                        );
                      })
                      .catch((err: any) => showToast(err?.message || "切换配置失败", "error"));
                  }}
                  turning={turning || connecting}
                  stopping={stopping}
                  allowQueueWhileTurning={Boolean(activeThreadId && isLive && !connecting)}
                  queuedCount={detail?.queued_count || 0}
                  disabled={connecting}
                  draftText={composerDraft}
                  onDraftTextChange={setComposerDraft}
                  draftChips={composerDraftChips}
                  onDraftChipsChange={setComposerDraftChips}
                  slashCommands={enrichedSlashCommands}
                  onSlashCommand={handleSlashCommand}
                    onSend={(composed, raw, chips, attachments, busyMode) => {
                      setComposerDraft("");
                      setComposerDraftChips([]);
                      void handleSendInThread(composed, raw, chips, attachments, busyMode);
                    }}
                    onStop={handleStop}
                  />
                  </div>
                </div>
                <ContextUsageBar
                  providerId={currentProviderId}
                  modelName={
                    configOptions.find((o) => o.id === "model")?.currentValue ||
                    configOptions.find((o) => o.id === "model")?.options?.[0]?.name ||
                    undefined
                  }
                  usage={detail?.usage}
                  messages={messages}
                  toolCallCount={(detail?.tool_calls || []).length}
                  isLive={isLive}
                  liveTokPerSec={liveSpeedState.tps}
                  isStreaming={turning || liveSpeedState.streaming}
                  canCompact={Boolean(activeThreadId && messages.length >= 2)}
                  compacting={compacting}
                  onCompactSession={handleCompactSession}
                  centerSlot={<PluginDockBar threadKey={threadKey} onShowToast={showToast} />}
                  onShowToast={showToast}
                />
              </div>
            </div>
          </>
        )}

        {terminalOpen && (
          <Suspense
            fallback={
              <section
                className="ade-term-drawer"
                style={{ height: terminalHeight, alignItems: "center", justifyContent: "center" }}
              >
                <span className="wf-muted">正在按需加载本地终端模块...</span>
              </section>
            }
          >
            <TerminalDrawer
              projectId={activeProject?.id}
              projectName={activeProject?.name}
              worktreePath={effectiveWorktreePath}
              height={terminalHeight}
              onChangeHeight={handleChangeTerminalHeight}
              onQuoteOutputToChat={handleQuoteTerminalOutput}
              onClose={() => setTerminalOpen(false)}
            />
          </Suspense>
        )}
        </>
        )}
      </div>

      {hasSplitPane && (
        <div
          className={`ade-resize-handle ${resizingTarget === "split" ? "active" : ""}`}
          title="左右拖动调整分屏宽度（双击恢复默认）"
          onPointerDown={(e) => startPaneResize("split", e)}
          onDoubleClick={() => {
            setSplitPaneWidth(null);
            try {
              window.localStorage.removeItem("wf_split_pane_width");
            } catch {
              // ignore
            }
          }}
        />
      )}

      {hasAnySplitMounted && (
        <div
          ref={splitHostRef}
          className={`ade-split-host ${activeSplitIsFull ? "full" : "split"} is-${splitAnimPhase} ${
            resizingTarget === "split" ? "is-resizing" : ""
          }`}
          style={!activeSplitIsFull && splitAnimPhase === "open" ? splitPaneStyle : undefined}
          data-testid="workspace-split-host"
          data-split-phase={splitAnimPhase}
        >
          <div
            className="ade-split-host-inner"
            style={
              !activeSplitIsFull && frozenSplitWidth
                ? { width: frozenSplitWidth, minWidth: frozenSplitWidth }
                : undefined
            }
          >
            {selectedDiffPath && (
              <Suspense
                fallback={
                  <section className="ade-canvas-split split" style={{ alignItems: "center", justifyContent: "center" }}>
                    <span className="wf-muted">正在加载代码对比视图...</span>
                  </section>
                }
              >
                <DiffReviewPane
                  fileDetail={activeDiffDetail}
                  loading={loadingFileDiff}
                  layoutMode={diffLayoutMode}
                  comments={diffComments}
                  onAddComment={handleAddDiffComment}
                  onRemoveComment={handleRemoveDiffComment}
                  onClearComments={handleClearDiffComments}
                  onSendCommentsToChat={handleSendDiffCommentsToChat}
                  onToggleLayout={handleToggleDiffLayout}
                  onRefresh={handleRefreshActiveDiff}
                  onRevert={handleRevertDiffNav}
                  onQuoteToChat={handleQuoteDiffToChat}
                  onClose={handleCloseDiffPane}
                />
              </Suspense>
            )}

            {selectedCanvasWfId && (
              <Suspense
                fallback={
                  <section className="ade-canvas-split split" style={{ alignItems: "center", justifyContent: "center" }}>
                    <span className="wf-muted">正在加载分屏画布...</span>
                  </section>
                }
              >
                <CanvasSplitPane
                  workflowId={selectedCanvasWfId}
                  workflowName={workflows.find((w) => w.id === selectedCanvasWfId)?.name}
                  layoutMode={canvasLayoutMode}
                  onToggleLayout={() => setCanvasLayoutMode((m) => (m === "split" ? "full" : "split"))}
                  onOpenFullStudio={() => {
                    const targetId = selectedCanvasWfId;
                    setSelectedCanvasWfId(null);
                    void loadGraph(targetId);
                    setActiveTab("studio");
                  }}
                  onRun={() => {
                    void loadGraph(selectedCanvasWfId);
                    openLaunchModal(selectedCanvasWfId);
                  }}
                  onClose={() =>
                    requestCloseSplitPane(() => setSelectedCanvasWfId(null), canvasLayoutMode === "full")
                  }
                />
              </Suspense>
            )}

            {activeSplitDocId && splitDocs.length > 0 && (
              <MarkdownSplitPane
                docs={splitDocs}
                activeDocId={activeSplitDocId}
                layoutMode={mdLayoutMode}
                onSelectDoc={(id) => setActiveSplitDocId(id)}
                onCloseDoc={(id) => {
                  const remaining = splitDocs.filter((d) => d.id !== id);
                  if (remaining.length === 0) {
                    requestCloseSplitPane(() => {
                      setSplitDocs([]);
                      setActiveSplitDocId(null);
                    }, mdLayoutMode === "full");
                    return;
                  }
                  setSplitDocs(remaining);
                  if (activeSplitDocId === id) {
                    setActiveSplitDocId(remaining[remaining.length - 1]?.id || null);
                  }
                }}
                onCopyDoc={(doc) => {
                  void navigator.clipboard?.writeText(doc.content);
                  showToast(`已复制「${doc.title}」Markdown`, "ok");
                }}
                onToggleLayout={() => setMdLayoutMode((m) => (m === "split" ? "full" : "split"))}
                onCloseAll={() =>
                  requestCloseSplitPane(() => {
                    setSplitDocs([]);
                    setActiveSplitDocId(null);
                  }, mdLayoutMode === "full")
                }
              />
            )}

            {previewFileTarget && (
              <Suspense
                fallback={
                  <section className="ade-canvas-split split" style={{ alignItems: "center", justifyContent: "center" }}>
                    <span className="wf-muted">正在加载代码预览…</span>
                  </section>
                }
              >
                <CodePreviewSplitPane
                  target={previewFileTarget}
                  layoutMode={codePreviewLayoutMode}
                  onToggleLayout={() => setCodePreviewLayoutMode((m) => (m === "split" ? "full" : "split"))}
                  onQuoteToChat={(payload) => {
                    const chipId = `code:${payload.path}#${payload.lineRange}`;
                    const newChip: ContextChip = {
                      id: chipId,
                      kind: "code",
                      label: `${payload.fileName} · ${payload.lineRange}`,
                      value: `${payload.path}#${payload.lineRange}`,
                      path: payload.path,
                      lineRange: payload.lineRange,
                      language: payload.language,
                      snippet: payload.snippet,
                    };
                    setComposerDraftChips((prev) =>
                      prev.some((c) => c.id === chipId)
                        ? prev.map((c) => (c.id === chipId ? newChip : c))
                        : [...prev, newChip]
                    );
                    if (codePreviewLayoutMode === "full") setCodePreviewLayoutMode("split");
                  }}
                  onClose={() =>
                    requestCloseSplitPane(
                      () => setPreviewFileTarget(null),
                      codePreviewLayoutMode === "full"
                    )
                  }
                />
              </Suspense>
            )}

            {bgTaskSplitOpen &&
              !selectedDiffPath &&
              !selectedCanvasWfId &&
              !(activeSplitDocId && splitDocs.length > 0) &&
              !previewFileTarget && (
                <BackgroundTaskSplitPane
                  tasks={commandBgTasks}
                  activeTaskId={selectedBgTaskId}
                  layoutMode={bgTaskLayoutMode}
                  onSelectTask={setSelectedBgTaskId}
                  onStopTask={handleStopBgTask}
                  onRemoveTask={handleRemoveBgTask}
                  onClearFinished={() => handleClearFinishedBgTasks()}
                  onTaskSnapshot={handleBgTaskUpdate}
                  onToggleLayout={() =>
                    setBgTaskLayoutMode((m) => (m === "split" ? "full" : "split"))
                  }
                  onClose={() =>
                    requestCloseSplitPane(
                      () => setBgTaskSplitOpen(false),
                      bgTaskLayoutMode === "full"
                    )
                  }
                />
              )}
          </div>
        </div>
      )}

      {drawerOpen && (
        <div
          className={`ade-resize-handle ${resizingTarget === "drawer" ? "active" : ""}`}
          title="左右拖动调整右侧面板宽度（双击恢复默认）"
          onPointerDown={(e) => startPaneResize("drawer", e)}
          onDoubleClick={() => {
            setDrawerWidth(null);
            try {
              window.localStorage.removeItem("wf_drawer_width");
            } catch {
              // ignore
            }
          }}
        />
      )}

      {drawerOpen && (
        <div
          className="ade-drawer-scrim"
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      )}

      <GitContextDrawer
        drawerRef={drawerRef}
        drawerOpen={drawerOpen}
        resizing={resizingTarget === "drawer"}
        drawerStyle={drawerStyle}
        drawerTab={drawerTab}
        setDrawerTab={setDrawerTab}
        setDrawerOpen={setDrawerOpen}
        activeProject={activeProject}
        effectiveWorktreePath={effectiveWorktreePath}
        diffFiles={diffFiles}
        diffCurrentBranch={diffCurrentBranch}
        stagedFilesCount={stagedFilesCount}
        stagingBusy={stagingBusy}
        loadingDiff={loadingDiff}
        selectedDiffPath={selectedDiffPath}
        diffComments={diffComments}
        diffCommentCountsByPath={diffCommentCountsByPath}
        commitMsg={commitMsg}
        setCommitMsg={setCommitMsg}
        committing={committing}
        suggestingCommit={suggestingCommit}
        worktrees={worktrees}
        newWtTask={newWtTask}
        setNewWtTask={setNewWtTask}
        creatingWt={creatingWt}
        runningQa={runningQa}
        qaOutput={qaOutput}
        setQaOutput={setQaOutput}
        onRefreshProjectContext={() => void refreshProjectContext()}
        onRefreshAll={() => void refreshAll()}
        onToggleStageAll={(next) => void handleToggleStageAll(next)}
        onToggleStageFile={(relPath, next) => void handleToggleStageFile(relPath, next)}
        onSelectDiffFile={handleSelectDiffNav}
        onRevertDiffFile={handleRevertDiffNav}
        onSendDiffCommentsToChat={handleSendDiffCommentsToChat}
        onClearDiffComments={handleClearDiffComments}
        onSuggestCommitMsg={() => void handleSuggestCommitMsg()}
        onGitCommit={() => void handleGitCommit()}
        onOpenMergeWorktree={(wtPath) => setMergeTargetWtPath(wtPath)}
        onCreateWorktree={() => void handleCreateWorktree()}
        onRunQuickAction={(id, label) => void handleRunQuickAction(id, label)}
      />

      {activeProject?.id && mergeTargetWtPath && (
        <WorktreeMergeModal
          open={Boolean(mergeTargetWtPath)}
          projectId={activeProject.id}
          worktreePath={mergeTargetWtPath}
          defaultTargetBranch={activeProject.default_branch || "main"}
          onClose={() => setMergeTargetWtPath(null)}
          onMerged={(res) => {
            showToast(
              `已将 ${res.source_branch} 合入 ${res.target_branch}${res.commit_hash ? ` (${res.commit_hash})` : ""}${
                res.removed_worktree ? " · 已清理 Worktree" : ""
              }`,
              "ok"
            );
            if (res.cleanup_warning) {
              showToast(res.cleanup_warning, "info");
            }
            setSelectedDiffPath(null);
            setActiveDiffDetail(null);
            void refreshProjectContext();
          }}
        />
      )}
    </div>
  );
};
