import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectPopover } from "./SelectPopover";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import { ProjectPickerPopover } from "./ProjectPickerPopover";
import { ContextUsageBar } from "./ContextUsagePopover";
import { HarnessAvatar } from "./HarnessAvatar";
import { LiveElapsedBadge } from "./LiveElapsedBadge";
import { VirtualizedDiffNavList } from "./VirtualizedDiffNavList";
import type { DiffFileDetail } from "./DiffReviewPane";
import { formatDiffCommentsMarkdown, type DiffInlineComment } from "../utils/diffComments";
import { WorktreeMergeModal } from "./WorktreeMergeModal";
import { MarkdownSplitPane, type SplitMarkdownDoc } from "./MarkdownSplitPane";
import { TurnTraceGroup, groupMessagesForRender } from "./TurnTraceGroup";
import type { CodePreviewTarget } from "./CodePreviewSplitPane";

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
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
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
  Play,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Workflow,
  Wrench,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { notifyDesktop } from "../utils/desktopNotify";
import { hasBlockingOverlay, isEditableOrTerminalTarget } from "../utils/keyboard";
import {
  applyActiveThemeFromBackend,
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type ChatWidthPreset,
} from "../utils/uiPrefs";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { NO_PROJECT_ID, useWorkbenchStore } from "../stores/workbenchStore";
import type {
  ChatAttachment,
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
import {
  AgentComposer,
  type ConfigOptionItem,
  type ContextChip,
  type SlashCommandDef,
} from "./AgentComposer";
import { AgentMarkdown } from "./AgentMarkdown";
import { ArtifactPreviewPane, extractInlineArtifacts } from "./ArtifactPreviewPane";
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

import {
  HERO_STARTERS,
  POLICY_OPTIONS,
  THREAD_SLASH_COMMANDS,
  deriveTitle,
} from "../features/daily/constants";
import { DiffColorized, ToolCallCard } from "../features/daily/DailyMessageParts";
import { GitContextDrawer } from "../features/daily/GitContextDrawer";
import { WorkbenchHeader } from "../features/daily/WorkbenchHeader";
import { useSlashCommands } from "../features/daily/useSlashCommands";
import { samePermissionList, threadPermissionsCache, useThreadStream } from "../features/daily/useThreadStream";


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
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const setSelectedProjectId = useWorkbenchStore((s) => s.setSelectedProjectId);
  const addProject = useWorkbenchStore((s) => s.addProject);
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

  const groupedBlocks = useMemo(() => groupMessagesForRender(messages), [messages]);
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [turning, setTurning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const lastCancelAtRef = useRef<number>(0);
  const connectAbortRef = useRef<AbortController | null>(null);
  const [connectError, setConnectError] = useState("");
  const [lastUserPrompt, setLastUserPrompt] = useState("");
  const [openThoughts, setOpenThoughts] = useState<Record<number, boolean>>({});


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
      const splitEl = workspaceRef.current?.querySelector(".ade-canvas-split.split, .ade-diff-review.split, .ade-code-preview.split") as HTMLElement | null;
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
      const firstLine =
        (m.content || "").split(/\r?\n/).find((l) => l.trim())?.trim() ||
        (m.attachments && m.attachments.length > 0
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

  // R2: MainChat reading width preset synced with UiPrefs
  const [chatWidth, setChatWidth] = useState<ChatWidthPreset>(() => loadUiPrefs().chatWidth || "standard");
  const [mcpHoverPill, setMcpHoverPill] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 36,
    visible: false,
    instant: true,
  });
  useEffect(() => {
    return subscribeUiPrefs((next) => setChatWidth(next.chatWidth || "standard"));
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
    if (activeThreadId && detail) {
      if (!detail.project_id) return null;
      return projects.find((p) => p.id === detail.project_id) || null;
    }
    if (selectedProjectId === NO_PROJECT_ID) return null;
    return projects.find((p) => p.id === selectedProjectId) || projects[0] || null;
  }, [activeThreadId, detail, projects, selectedProjectId]);

  const handlePickNewProjectFolder = useCallback(() => {
    openFsPicker({
      title: "选择新文件夹作为会话工作目录",
      mode: "dir",
      initialPath: activeProject?.path,
      onPick: async (pickedPath) => {
        const norm = pickedPath.replace(/\\/g, "/");
        const name = norm.split("/").filter(Boolean).pop() || "Local Project";
        const created = await addProject({ path: pickedPath, name });
        if (created) {
          setSelectedProjectId(created.id);
          if (!created.is_git) {
            setUseWorktreeForNew(false);
          }
          showToast(`已切换工作目录：${created.name}`, "ok");
        } else {
          showToast("添加目录失败，请确认文件夹存在", "error");
        }
      },
    });
  }, [activeProject?.path, addProject, openFsPicker, setSelectedProjectId, setUseWorktreeForNew, showToast]);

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
    if (!activeProject?.id) return;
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
  }, [activeProject?.id, effectiveWorktreePath]);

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
      const excerpt = (fileDetail.patch || "").slice(0, 1600).trim();
      const fence = "```";
      const block = `请审阅变更文件 ${fileDetail.path} (+${fileDetail.additions} / -${fileDetail.deletions})：\n${fence}diff\n${excerpt}\n${fence}\n`;
      setComposerDraft((prev) => (prev ? `${prev}\n\n${block}` : block));
      if (diffLayoutMode === "full") {
        setDiffLayoutMode("split");
      }
      showToast(`已将 ${fileDetail.path} 的 Diff 引用到对话输入框`, "ok");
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
      const fence = "```";
      const block = `以下是我本地终端（\`${cwd}\`）的输出，请帮我分析排查：\n${fence}text\n${snippet}\n${fence}\n`;
      setComposerDraft((prev) => (prev ? `${prev}\n\n${block}` : block));
      showToast("已将终端输出引用到对话输入框", "ok");
    },
    [showToast]
  );

  const handleToggleDiffLayout = useCallback(() => {
    setDiffLayoutMode((m) => (m === "split" ? "full" : "split"));
  }, []);

  const handleRefreshActiveDiff = useCallback(() => {
    if (selectedDiffPath) void openDiffFile(selectedDiffPath);
  }, [selectedDiffPath, openDiffFile]);

  const handleCloseDiffPane = useCallback(() => {
    setSelectedDiffPath(null);
    setActiveDiffDetail(null);
  }, []);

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
    if (!activeThreadId) {
      setHasMoreEarlier(false);
    }
  }, [activeThreadId, streamNonce, resetLiveBuffers]);

  useThreadStream({
    activeThreadId,
    streamNonce,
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
    _chips: ContextChip[],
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
    attachments: ChatAttachment[] = []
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
      setStopping(false);
      setTurning(true);
      await api.sendPrompt(
        activeThreadId,
        composed,
        null,
        false,
        attachments.length > 0 ? attachments : undefined
      );
    } catch (err: any) {
      setTurning(false);
      const msg = err?.message || "发送失败";
      setConnectError(msg);
      showToast(msg, "error");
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
    const text = msg.content || "";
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
    setComposerDraft(text);
    showToast("已回退到该消息，修改后按 Enter 重新发送", "info");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (useGraphStore.getState().activeTab !== "threads") return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      // Ctrl+Shift+D: toggle Git diff / actions drawer
      if (mod && e.shiftKey && !e.altKey && key === "d") {
        if (hasBlockingOverlay()) return;
        if (activeProject?.is_git || diffFiles.length > 0 || Boolean(qaOutput)) {
          e.preventDefault();
          React.startTransition(() => {
            if (!drawerOpen && drawerTab === "actions" && !qaOutput) setDrawerTab("diff");
            setDrawerOpen(!drawerOpen);
          });
        }
        return;
      }

      // Alt+Z: rewind last user message back to composer
      if (e.altKey && !mod && !e.shiftKey && key === "z") {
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

      // Ctrl+Shift+Backspace / Ctrl+Shift+Delete: soft-delete active thread with 5s undo
      if (mod && e.shiftKey && !e.altKey && (e.key === "Backspace" || e.key === "Delete")) {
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

  const permissionControl = (
    <SelectPopover
      size="pill"
      preferDirection="up"
      minMenuWidth={244}
      maxMenuWidth={276}
      leadingIcon={<Shield size={13} />}
      style={{ maxWidth: 132 }}
      title="Workflow 工作台权限闸门（兜底拦截所有 ACP 引擎的敏感路径与越界操作）"
      value={detail?.permission_policy || preferredPermissionPolicy}
      options={POLICY_OPTIONS.map((p) => ({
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
                  ? "已切换为完全放行（仍保留隐私模式与关键流程人工确认）"
                  : "已更新操作审批策略",
                nextPol === "auto_all" ? "info" : "ok"
              );
            })
            .catch((err: any) => showToast(err?.message || "更新失败", "error"));
        }
      }}
    />
  );

  const hasSplitPane =
    (Boolean(selectedDiffPath) && diffLayoutMode === "split") ||
    (Boolean(selectedCanvasWfId) && canvasLayoutMode === "split") ||
    (Boolean(activeSplitDocId) && splitDocs.length > 0 && mdLayoutMode === "split") ||
    (Boolean(previewFileTarget) && codePreviewLayoutMode === "split");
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
    handleSendInThread,
    runExplicitMultiAgentDispatch,
    handleResume,
    openLaunchModal,
    showToast,
  });

  return (
    <div ref={workspaceRef} className="ade-workspace">
      <div className="ade-main-column">
        <WorkbenchHeader
          activeThreadId={activeThreadId}
          detail={detail}
          setDetail={setDetail}
          turning={turning}
          isLive={isLive}
          connecting={connecting}
          projects={projects}
          activeProject={activeProject}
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
          diffFilesCount={diffFiles.length}
          hasQaOutput={Boolean(qaOutput)}
          drawerOpen={drawerOpen}
          drawerTab={drawerTab}
          setDrawerOpen={setDrawerOpen}
          setDrawerTab={setDrawerTab}
          terminalOpen={terminalOpen}
          onToggleTerminal={() => setTerminalOpen((v) => !v)}
          showToast={showToast}
        />

        {/* Main Center: Hero New-Thread OR Active Editorial Conversation */}
        {!activeThreadId ? (
          <div className="ade-hero-stage">
            <div className="ade-hero-inner">
              <div className="ade-hero-badge">
                <Sparkles size={12} />
                <span>Orlo</span>
              </div>
              <h1 className="ade-hero-title">今天要处理什么？</h1>
              <p className="ade-hero-sub">
                {activeProject ? (
                  <>
                    直接描述任务，协作读写项目文件、
                    {activeProject.is_git ? "按需切出独立分支修改、" : ""}
                    调用本地工具与工作流。
                  </>
                ) : (
                  <>
                    直接开始自由对话，无需绑定目录；可随时调用本地记忆、工具与工作流，或关联项目目录。
                  </>
                )}
              </p>

              {/* Workspace Scope Controls */}
              <div className="ade-hero-options">
                <div className="ade-opt-chip" style={{ padding: "0 4px" }} title="选择会话绑定的工作目录、新建文件夹或无项目模式">
                  <ProjectPickerPopover
                    size="pill"
                    preferDirection="down"
                    style={{ border: "none", background: "transparent", boxShadow: "none", height: 22, padding: "0 4px" }}
                    projects={projects}
                    selectedProjectId={activeProject?.id || NO_PROJECT_ID}
                    onSelectProject={(val) => setSelectedProjectId(val)}
                    onPickNewFolder={handlePickNewProjectFolder}
                  />
                </div>

                {activeProject?.is_git && (
                  <button
                    type="button"
                    className={`ade-opt-chip toggle ${useWorktreeForNew ? "active" : ""}`}
                    title="开启后切出独立 Git Worktree 分支修改，不改动主工作区"
                    onClick={() => setUseWorktreeForNew(!useWorktreeForNew)}
                  >
                    <GitBranch size={12} />
                    <span>{useWorktreeForNew ? "独立 Worktree 分支" : "当前目录工作"}</span>
                  </button>
                )}

                {orchProfiles.length > 0 && (
                  <div className="ade-opt-chip" style={{ padding: "0 4px 0 8px" }} title="选择多 ACP 模型编排模式">
                    <GitFork size={12} style={{ color: orchProfileId !== "single" ? "var(--accent)" : undefined }} />
                    <SelectPopover
                      size="pill"
                      preferDirection="down"
                      minMenuWidth={280}
                      maxMenuWidth={380}
                      ariaLabel="选择模型编排模式"
                      style={{ border: "none", background: "transparent", boxShadow: "none", height: 22, padding: "0 4px" }}
                      value={orchProfileId}
                      options={orchProfiles.map((p) => ({
                        value: p.id,
                        label: p.name,
                        shortLabel: p.name.replace(/[（(][^）)]*[）)]/g, "").trim() || p.name,
                        subtitle: p.description,
                      }))}
                      onChange={(val) => setOrchProfileId(val)}
                    />
                  </div>
                )}

                {mcpServers.length > 0 && (
                  <div ref={mcpPopoverRef} style={{ position: "relative" }}>
                    <button
                      type="button"
                      className={`ade-opt-chip toggle ${mcpPopoverOpen ? "is-open" : ""}`}
                      data-testid="daily-mcp-toggle-chip"
                      aria-expanded={mcpPopoverOpen}
                      aria-haspopup="menu"
                      title="按需开关挂载给 Agent 的 MCP 服务"
                      onClick={() => {
                        setMcpHoverPill((p) => ({ ...p, visible: false, instant: true }));
                        setMcpPopoverOpen((v) => !v);
                      }}
                    >
                      <Server size={12} />
                      <span>
                        MCP {mcpServers.filter((s) => s.enabled).length}/{mcpServers.length}
                      </span>
                      <ChevronDown size={11} className="sp-chevron" />
                    </button>
                    {mcpPopoverOpen && (
                      <div className="ade-mcp-popover" data-testid="daily-mcp-popover" role="menu">
                        <div className="ade-mcp-popover-head">
                          <strong>MCP 工具挂载开关</strong>
                          <span>新会话与重连时生效</span>
                        </div>
                        <div
                          className="ade-mcp-popover-list"
                          onMouseLeave={() => setMcpHoverPill((p) => (p.visible ? { ...p, visible: false } : p))}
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
                                const el = e.currentTarget;
                                setMcpHoverPill((prev) => ({
                                  y: el.offsetTop,
                                  h: el.offsetHeight,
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
                                <span className="ade-dir-tag accent">内置</span>
                              ) : (
                                <label className="ade-switch" title={srv.enabled ? "已启用" : "已停用"}>
                                  <input
                                    type="checkbox"
                                    data-testid={`daily-mcp-switch-${srv.name}`}
                                    checked={srv.enabled}
                                    onChange={() => void handleQuickToggleMcp(srv)}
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

              {connectError && (
                <div className="agent-error-card" style={{ width: "100%", textAlign: "left" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                    <AlertCircle size={14} />
                    <span>连接 {defaultPid} 失败</span>
                  </div>
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", wordBreak: "break-all" }}>
                    {connectError}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {isAuthErrorText(connectError) && (
                      <button
                        type="button"
                        className="btn btn-xs btn-primary"
                        onClick={() => void handleQuickAuthLogin(defaultPid)}
                      >
                        <LogIn size={11} />
                        <span>检查登录 / 一键登录</span>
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
                        <span>切换至 {alt}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setActiveTab("plugins")}
                    >
                      <span>前往引擎诊断</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Hero Centered Composer */}
              <div className="ade-hero-composer">
                <AgentComposer
                  variant="hero"
                  contextMode="thread"
                  projectId={activeProject?.id}
                  worktreePath={effectiveWorktreePath}
                  autoAttachSelectedNode={false}
                  placeholder="发消息或创建任务，/ 调用指令，@ 引用上下文"
                  providerId={defaultPid}
                  onChangeProvider={(pid) => {
                    setPreferredProviderId(pid);
                    setConnectError("");
                  }}
                  extraFooterLeft={permissionControl}
                  turning={connecting}
                  disabled={connecting}
                  draftText={composerDraft}
                  onDraftTextChange={setComposerDraft}
                  slashCommands={enrichedSlashCommands}
                  onSlashCommand={handleSlashCommand}
                  onSend={(composed, raw, chips, attachments) => {
                    setComposerDraft("");
                    void handleCreateAndSend(composed, raw, chips, undefined, attachments);
                  }}
                  onStop={handleStop}
                />
                {uiPlugins.length > 0 && (
                  <div className="ade-home-dock-row">
                    <PluginDockBar threadKey={threadKey} onShowToast={showToast} />
                  </div>
                )}
                {pinnedPlugins.length > 0 && (
                  <div className="ade-pinned-widgets-stack is-home">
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
                {connecting && (
                  <div className="agent-thinking-bar" style={{ marginTop: 10 }}>
                    <Loader2 size={13} className="spin" style={{ color: "var(--accent)", flexShrink: 0 }} />
                    <span>正在连接本机 {defaultPid} 并初始化工作区会话…</span>
                    <LiveElapsedBadge
                      active={connecting}
                      className="mono"
                      style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-subtle)" }}
                    />
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      style={{ marginLeft: 8, color: "var(--danger)" }}
                      onClick={handleStop}
                    >
                      取消连接
                    </button>
                  </div>
                )}
              </div>

              {/* Actionable Starter Cards */}
              <div className="ade-starter-grid">
                {HERO_STARTERS.map((card) => (
                  <button
                    key={card.title}
                    type="button"
                    className="ade-starter-card"
                    disabled={connecting}
                    onClick={() => void handleCreateAndSend(card.prompt, card.prompt, [])}
                  >
                    <div className="ade-starter-title">{card.title}</div>
                    <div className="ade-starter-desc">{card.desc}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>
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
                                {m.content.trim() && (
                                  <div className="ade-msg-user-bubble">{m.content}</div>
                                )}
                                <div className="ade-msg-user-actions">
                                  <button
                                    type="button"
                                    className="ade-msg-action-btn"
                                    title="复制消息"
                                    aria-label="复制消息"
                                    onClick={() => {
                                      void navigator.clipboard?.writeText(m.content);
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
                              <TurnTraceGroup
                                items={block.items}
                                startTs={block.startTs}
                                endTs={block.endTs}
                                isLive={isActiveTail}
                                liveThought={isActiveTail ? thoughtBuf : ""}
                                providerLabel={currentProviderId}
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
                          return (
                            <div key={m.id ?? block.origIdx} className="agent-error-card">
                              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                                <AlertCircle size={14} />
                                <span>{currentProviderId} 执行异常</span>
                              </div>
                              <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                                {m.content}
                              </div>
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                {isAuthErrorText(m.content) && (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-primary"
                                    onClick={() => void handleQuickAuthLogin(currentProviderId)}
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
                        const inlineArtifacts = extractInlineArtifacts(m.content);
                        const relTime = formatCompactAgo(m.created_at);
                        return (
                          <div key={m.id ?? block.origIdx} className="ade-msg-ai">
                            <div className="ade-msg-ai-head">
                              <span className="ade-ai-avatar">
                                <HarnessAvatar providerId={currentProviderId} size={14} />
                              </span>
                              <span className="mono">{currentProviderId}</span>
                            </div>
                            <div className="ade-msg-ai-body">
                              <AgentMarkdown content={m.content} />
                            </div>
                            {inlineArtifacts.length > 0 && (
                              <div className="ade-inline-artifacts">
                                {inlineArtifacts.map((art) => (
                                  <ArtifactPreviewPane
                                    key={`${m.id ?? block.origIdx}-${art.id}`}
                                    artifact={art}
                                    compact
                                    onExpandWindow={() =>
                                      openWindow({
                                        id: `artifact-${m.id ?? block.origIdx}-${art.id}`,
                                        kind: "artifact_preview",
                                        title: art.title,
                                        runId: activeThreadId || "",
                                        artifact: art,
                                        w: 880,
                                        h: 600,
                                      })
                                    }
                                  />
                                ))}
                              </div>
                            )}
                            <div className="ade-msg-ai-foot">
                              <button
                                type="button"
                                className="ade-msg-action-btn"
                                title="复制回复内容"
                                aria-label="复制回复内容"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(m.content);
                                  showToast("已复制回复内容", "ok");
                                }}
                              >
                                <Copy size={13} />
                              </button>
                              <button
                                type="button"
                                className="ade-msg-action-btn"
                                title="在右侧分屏常驻阅读"
                                aria-label="在右侧分屏常驻阅读"
                                onClick={() =>
                                  openMarkdownInSplit(
                                    `${activeThreadId || "msg"}-${m.id ?? block.origIdx}`,
                                    m.content,
                                    currentProviderId
                                  )
                                }
                              >
                                <PanelRightOpen size={13} />
                              </button>
                              {relTime && <span className="ade-msg-ai-time">{relTime}</span>}
                            </div>
                          </div>
                        );
                      })}

                      {/* Live Streaming Output */}
                      {(connecting || turning) && (!attachLiveToLastTrace || streamBuf) && (
                        <div className="ade-live-turn">
                          {!attachLiveToLastTrace && !streamBuf && (
                            <TurnTraceGroup
                              items={[]}
                              isLive
                              liveThought={thoughtBuf}
                              providerLabel={currentProviderId}
                            />
                          )}
                          {streamBuf && (
                            <div className="ade-msg-ai is-streaming">
                              <div className="ade-msg-ai-head">
                                <span className="ade-ai-avatar">
                                  <HarnessAvatar providerId={currentProviderId} size={14} />
                                </span>
                                <span className="mono">{currentProviderId}</span>
                                <LiveElapsedBadge
                                  active={connecting || turning}
                                  className="mono"
                                  style={{ fontSize: 11, color: "var(--text-subtle)", marginLeft: 4 }}
                                />
                              </div>
                              <div className="ade-msg-ai-body">
                                <AgentMarkdown content={streamBuf} />
                              </div>
                            </div>
                          )}
                        </div>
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
                    aria-label="待审批操作"
                  >
                    {permissions.length > 1 && (
                      <div className="ade-perm-dock-summary">
                        <Shield size={12} className="ade-perm-dock-ico" />
                        <span>当前有 {permissions.length} 项待审批请求</span>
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
                            showToast(`已批量拒绝 ${batch.length} 项权限请求`, "info");
                          }}
                        >
                          全部拒绝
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
                <AgentComposer
                  variant="main"
                  contextMode="thread"
                  projectId={activeProject?.id}
                  worktreePath={effectiveWorktreePath}
                  autoAttachSelectedNode={false}
                  placeholder="发消息或指派任务，/ 调用指令，@ 引用上下文"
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
                  disabled={connecting}
                  draftText={composerDraft}
                  onDraftTextChange={setComposerDraft}
                  slashCommands={enrichedSlashCommands}
                  onSlashCommand={handleSlashCommand}
                  onSend={(composed, raw, chips, attachments) => {
                    setComposerDraft("");
                    void handleSendInThread(composed, raw, chips, attachments);
                  }}
                  onStop={handleStop}
                />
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

      {selectedDiffPath && (
        <Suspense
          fallback={
            <section className="ade-canvas-split split" style={{ ...splitPaneStyle, alignItems: "center", justifyContent: "center" }}>
              <span className="wf-muted">正在加载代码对比视图...</span>
            </section>
          }
        >
          <DiffReviewPane
            fileDetail={activeDiffDetail}
            loading={loadingFileDiff}
            layoutMode={diffLayoutMode}
            style={splitPaneStyle}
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
            <section className="ade-canvas-split split" style={{ ...splitPaneStyle, alignItems: "center", justifyContent: "center" }}>
              <span className="wf-muted">正在加载分屏画布...</span>
            </section>
          }
        >
          <CanvasSplitPane
            workflowId={selectedCanvasWfId}
            workflowName={workflows.find((w) => w.id === selectedCanvasWfId)?.name}
            layoutMode={canvasLayoutMode}
            style={splitPaneStyle}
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
            onClose={() => setSelectedCanvasWfId(null)}
          />
        </Suspense>
      )}

      {activeSplitDocId && splitDocs.length > 0 && (
        <MarkdownSplitPane
          docs={splitDocs}
          activeDocId={activeSplitDocId}
          layoutMode={mdLayoutMode}
          style={splitPaneStyle}
          onSelectDoc={(id) => setActiveSplitDocId(id)}
          onCloseDoc={(id) => {
            setSplitDocs((prev) => {
              const next = prev.filter((d) => d.id !== id);
              if (activeSplitDocId === id) {
                setActiveSplitDocId(next[next.length - 1]?.id || null);
              }
              return next;
            });
          }}
          onCopyDoc={(doc) => {
            void navigator.clipboard?.writeText(doc.content);
            showToast(`已复制「${doc.title}」Markdown`, "ok");
          }}
          onToggleLayout={() => setMdLayoutMode((m) => (m === "split" ? "full" : "split"))}
          onCloseAll={() => {
            setSplitDocs([]);
            setActiveSplitDocId(null);
          }}
        />
      )}

      {previewFileTarget && (
        <Suspense
          fallback={
            <section className="ade-canvas-split split" style={{ ...splitPaneStyle, alignItems: "center", justifyContent: "center" }}>
              <span className="wf-muted">正在加载代码预览…</span>
            </section>
          }
        >
          <CodePreviewSplitPane
            target={previewFileTarget}
            layoutMode={codePreviewLayoutMode}
            style={splitPaneStyle}
            onToggleLayout={() => setCodePreviewLayoutMode((m) => (m === "split" ? "full" : "split"))}
            onQuoteToChat={(block) => {
              setComposerDraft((prev) => (prev ? `${prev}\n\n${block}` : block));
              if (codePreviewLayoutMode === "full") setCodePreviewLayoutMode("split");
            }}
            onClose={() => setPreviewFileTarget(null)}
          />
        </Suspense>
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
