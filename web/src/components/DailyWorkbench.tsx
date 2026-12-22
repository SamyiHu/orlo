import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectPopover } from "./SelectPopover";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import { ProjectPickerPopover } from "./ProjectPickerPopover";
import { ContextUsageBar } from "./ContextUsagePopover";
import { HarnessAvatar } from "./HarnessAvatar";
import { LiveElapsedBadge } from "./LiveElapsedBadge";
import { VirtualizedDiffNavList } from "./VirtualizedDiffNavList";
import type { DiffFileDetail } from "./DiffReviewPane";
import { MarkdownSplitPane, type SplitMarkdownDoc } from "./MarkdownSplitPane";
import { TurnTraceGroup, groupMessagesForRender } from "./TurnTraceGroup";

const DiffReviewPane = lazy(() =>
  import("./DiffReviewPane").then((m) => ({ default: m.DiffReviewPane }))
);
const CanvasSplitPane = lazy(() =>
  import("./CanvasSplitPane").then((m) => ({ default: m.CanvasSplitPane }))
);
import { TurnMinimap, stripMarkdownForPreview, type TurnMinimapItem } from "../features/daily/TurnMinimap";
import {
  AlertCircle,
  AlertTriangle,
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
  GitFork,
  KeyRound,
  Loader2,
  LogIn,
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


export const DailyWorkbench: React.FC = () => {
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const openFsPicker = useRunStore((s) => s.openFsPicker);

  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const loadGraph = useGraphStore((s) => s.loadGraph);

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
  const [cmdMenuOpen, setCmdMenuOpen] = useState(false);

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
  const cmdMenuRef = useRef<HTMLDivElement | null>(null);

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
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [turning, setTurning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const lastCancelAtRef = useRef<number>(0);
  const connectAbortRef = useRef<AbortController | null>(null);
  const [connectError, setConnectError] = useState("");
  const [lastUserPrompt, setLastUserPrompt] = useState("");
  const [openThoughts, setOpenThoughts] = useState<Record<number, boolean>>({});

  // Title inline editing
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

  // Drawer & widescreen Diff review state
  const [worktrees, setWorktrees] = useState<Array<{ path: string; branch?: string }>>([]);
  const [diffFiles, setDiffFiles] = useState<
    Array<{
      path: string;
      status: "M" | "A" | "D" | "R" | "?";
      language: string;
      additions: number;
      deletions: number;
      is_binary: boolean;
      is_lockfile: boolean;
      file_size: number;
    }>
  >([]);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [activeDiffDetail, setActiveDiffDetail] = useState<DiffFileDetail | null>(null);
  const [loadingFileDiff, setLoadingFileDiff] = useState(false);
  const [diffLayoutMode, setDiffLayoutMode] = useState<"split" | "full">("split");
  const [selectedCanvasWfId, setSelectedCanvasWfId] = useState<string | null>(null);
  const [canvasLayoutMode, setCanvasLayoutMode] = useState<"split" | "full">("split");
  const [splitDocs, setSplitDocs] = useState<SplitMarkdownDoc[]>([]);
  const [activeSplitDocId, setActiveSplitDocId] = useState<string | null>(null);
  const [mdLayoutMode, setMdLayoutMode] = useState<"split" | "full">("split");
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
      const splitEl = workspaceRef.current?.querySelector(".ade-canvas-split.split, .ade-diff-review.split") as HTMLElement | null;
      const startW = target === "drawer" ? curDrawerW : splitEl?.getBoundingClientRect().width || splitPaneWidth || 460;
      let latestW = startW;

      setResizingTarget(target);
      document.body.classList.add("ade-resizing");

      const splitActive =
        (Boolean(selectedDiffPath) && diffLayoutMode === "split") ||
        (Boolean(selectedCanvasWfId) && canvasLayoutMode === "split");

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

  // R2: MainChat reading width preset synced with UiPrefs (sleek icon popover in header)
  const [chatWidth, setChatWidth] = useState<ChatWidthPreset>(() => loadUiPrefs().chatWidth || "standard");
  const [widthMenuOpen, setWidthMenuOpen] = useState(false);
  const [widthHoverPill, setWidthHoverPill] = useState<{ y: number; h: number; visible: boolean }>({
    y: 0,
    h: 30,
    visible: false,
  });
  const widthMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    return subscribeUiPrefs((next) => setChatWidth(next.chatWidth || "standard"));
  }, []);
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
  const renderWidthGlyph = (preset: ChatWidthPreset, size = 14) => {
    const barX = preset === "narrow" ? 4.5 : preset === "standard" ? 3 : 1.5;
    const barW = preset === "narrow" ? 5 : preset === "standard" ? 8 : 11;
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <path d="M1.25 2.5V11.5M12.75 2.5V11.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity={preset === "wide" ? 0.35 : 0.45} />
        <rect x={barX} y="3.2" width={barW} height="1.5" rx="0.75" fill="currentColor" />
        <rect x={barX} y="6.25" width={barW} height="1.5" rx="0.75" fill="currentColor" />
        <rect x={barX} y="9.3" width={Math.max(3.5, barW * 0.72)} height="1.5" rx="0.75" fill="currentColor" opacity="0.75" />
      </svg>
    );
  };

  // R5: Auto-apply fenced ```wf_theme_spec``` JSON returned by Agent after /theme prompt
  const pendingThemeApplyRef = useRef(false);
  const appliedThemeMsgKeysRef = useRef<Set<string>>(new Set());

  const parseThemeSpecBlock = (content: string): Record<string, any> | null => {
    const m = content.match(/```wf_theme_spec\s*([\s\S]*?)\s*```/i);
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
      if (!m.content.includes("wf_theme_spec")) break;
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

  const openSplitCanvas = useCallback(
    (wfId: string) => {
      setSelectedDiffPath(null);
      setActiveDiffDetail(null);
      setActiveSplitDocId(null);
      setSelectedCanvasWfId(wfId);
      void loadGraph(wfId);
    },
    [loadGraph]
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
    } catch {
      setWorktrees([]);
      setDiffFiles([]);
    } finally {
      setLoadingDiff(false);
    }
  }, [activeProject?.id, effectiveWorktreePath]);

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

  useEffect(() => {
    void refreshProjectContext();
  }, [refreshProjectContext]);

  // Subscribe to SSE stream when activeThreadId changes
  useEffect(() => {
    setConnectError("");
    setEditingTitle(false);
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
      setDetail(null);
      setMessages([]);
      setHasMoreEarlier(false);
      setPermissions([]);
      setConfigOptions([]);
      setTurning(false);
      setStopping(false);
      return;
    }

    const es = new EventSource(appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(activeThreadId)}/stream`));
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          const s = msg.session || msg;
          setDetail({ ...s, live: Boolean(s.is_live ?? s.live) });
          setMessages(msg.events ? eventsToMessages(msg.events) : msg.messages || []);
          setHasMoreEarlier(Boolean(msg.has_more_earlier));
          setPermissions(s.pending_permissions || msg.pending_permissions || []);
          setConfigOptions(s.config_options || []);
          setTurning(s.status === "RUNNING" || Boolean(msg.turning));
          setStopping(false);
          setStreamBuf(typeof msg.live_message === "string" ? msg.live_message : "");
          setThoughtBuf(typeof msg.live_thought === "string" ? msg.live_thought : "");
          return;
        }
        if (msg.type === "delta" && msg.text) {
          if (Date.now() - lastCancelAtRef.current > 3500) {
            setTurning(true);
          }
          if (msg.channel === "thought") {
            thoughtPendingRef.current += String(msg.text);
          } else {
            streamPendingRef.current += String(msg.text);
          }
          if (streamRafRef.current === null) {
            streamRafRef.current = requestAnimationFrame(flushPendingDeltas);
          }
          return;
        }
        if (msg.type === "event" && msg.event) {
          const parsed = rawEventToMessage(msg.event);
          if (msg.event.kind === "assistant_message") {
            streamPendingRef.current = "";
            setStreamBuf("");
          }
          if (msg.event.kind === "assistant_thought") {
            thoughtPendingRef.current = "";
            setThoughtBuf("");
          }
          if (
            msg.event.kind === "permission_request" &&
            msg.event.payload?.request_id &&
            !msg.event.payload?.auto_approved
          ) {
            const perm = msg.event.payload as SupervisorPermission;
            setPermissions((prev) => [
              ...prev.filter((p) => p.request_id !== perm.request_id),
              perm,
            ]);
            void notifyDesktop(
              "Orlo · 需要授权审批",
              `Agent 请求执行：${perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作"}`
            );
          }
          if (msg.event.kind === "permission_decision" && msg.event.payload?.request_id) {
            setPermissions((prev) =>
              prev.filter((p) => p.request_id !== msg.event.payload.request_id)
            );
          }
          if (msg.event.kind === "provider_switched" && msg.event.payload?.to_provider) {
            const nextPid = String(msg.event.payload.to_provider);
            setDetail((d) => (d ? { ...d, provider_id: nextPid, live: true } : d));
            void refreshThreads();
          }
          if (msg.event.kind === "turn_end") {
            setTurning(false);
            setStopping(false);
            void refreshProjectContext();
            if (typeof document !== "undefined" && document.hidden) {
              void notifyDesktop("Orlo · 回复已完成", "Agent 已完成当前任务，点击返回查看结果。");
            }
          }
          if (parsed && (parsed.content || (parsed.attachments && parsed.attachments.length > 0))) {
            setMessages((prev) => mergeSupervisorMessage(prev, parsed));
          }
          return;
        }
        if (msg.type === "permission_request" && msg.permission && !msg.permission.auto_approved) {
          const perm = msg.permission as SupervisorPermission;
          setPermissions((prev) => [
            ...prev.filter((p) => p.request_id !== perm.request_id),
            perm,
          ]);
          void notifyDesktop(
            "Orlo · 需要授权审批",
            `Agent 请求执行：${perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作"}`
          );
          return;
        }
        if (msg.type === "config_options" && Array.isArray(msg.config_options)) {
          setConfigOptions(msg.config_options);
          return;
        }
        if (msg.type === "usage" && msg.usage) {
          setDetail((d) => (d ? { ...d, usage: msg.usage } : d));
          return;
        }
        if (msg.type === "policy" && msg.permission_policy) {
          setDetail((d) => (d ? { ...d, permission_policy: msg.permission_policy } : d));
          return;
        }
        if (msg.type === "title" && msg.title) {
          setDetail((d) => (d ? { ...d, title: msg.title } : d));
          return;
        }
        if (msg.type === "cancel_requested") {
          setStopping(true);
          return;
        }
        if (msg.type === "cancel_slow") {
          setStopping(true);
          showToast(
            msg.message || "引擎仍在执行中，再点一次红色停止按钮可强制中断",
            "info"
          );
          return;
        }
        if (msg.type === "status") {
          const nextRunning = msg.status === "RUNNING";
          setTurning(nextRunning);
          if (!nextRunning) setStopping(false);
          setDetail((d) =>
            d
              ? {
                  ...d,
                  status: msg.status,
                  ...(typeof msg.live === "boolean" ? { live: msg.live } : {}),
                }
              : d
          );
          if (msg.status === "WAITING_PERMISSION") {
            void refreshThreads();
          }
          if (msg.status === "READY") {
            setStreamBuf("");
            setThoughtBuf("");
            void refreshThreads();
          }
          if (msg.status === "CLOSED" || msg.status === "ERROR") {
            setDetail((d) =>
              d ? { ...d, live: false, status: msg.status, error: msg.error || d.error } : d
            );
            void refreshThreads();
          }
          return;
        }
        if (msg.type === "closed") {
          setTurning(false);
          setStopping(false);
          setStreamBuf("");
          setThoughtBuf("");
          setDetail((d) => (d ? { ...d, live: false, status: "CLOSED" } : d));
          void refreshThreads();
          es.close();
        }
      } catch {
        // ignore keepalive
      }
    };
    return () => es.close();
  }, [activeThreadId, streamNonce, refreshProjectContext, refreshThreads]);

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
      setPermissions(s.pending_permissions || []);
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
                  ? "已切换为完全放行（仍保留隐私门禁与 L2 人工门）"
                  : "已更新权限与沙箱策略",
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
    (Boolean(activeSplitDocId) && splitDocs.length > 0 && mdLayoutMode === "split");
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

  const handleSlashCommand = (cmd: string, args: string, chips: ContextChip[]): boolean => {
    switch (cmd) {
      case "new":
        startNewThreadDraft();
        showToast("已新建空白会话", "ok");
        return true;
      case "diff":
        setDrawerTab("diff");
        setDrawerOpen(true);
        return true;
      case "studio":
        setActiveTab("studio");
        return true;
      case "plugin": {
        const q = (args || "").trim().toLowerCase();
        if (uiPlugins.length === 0) {
          showToast("当前暂无可用 UI 插件，可先在「引擎与插件」启用", "info");
          return true;
        }
        const matched = q
          ? uiPlugins.find((p) => {
              const pid = (p.tool_id || p.id || "").toLowerCase();
              const lbl = (p.label || "").toLowerCase();
              return pid === q || pid.includes(q) || lbl.includes(q);
            })
          : uiPlugins.find((p) => (p.tool_id || p.id) === "serialkit" && p.enabled) ||
            uiPlugins.find((p) => p.enabled) ||
            uiPlugins[0];
        if (!matched) {
          showToast(`未匹配到插件「${args}」`, "info");
          return true;
        }
        const pid = matched.tool_id || matched.id || "";
        if (q) {
          pinWidgetInThread(threadKey, pid);
          showToast(`已在当前对话载入「${matched.label || pid}」小窗`, "ok");
        } else {
          setOpenDockPopoverId(pid);
        }
        return true;
      }
      case "clear":
        setComposerDraft("");
        return true;
      case "memory":
        if (!activeThreadId || messages.length < 2) {
          showToast("当前会话消息不足，暂无法提炼记忆", "info");
          return true;
        }
        void handleExtractMemory();
        return true;
      case "theme": {
        const rawArg = (args || "").trim();
        const lower = rawArg.toLowerCase();
        if (!rawArg || lower === "list") {
          void api
            .listThemes()
            .then((res) => {
              const cur = res.active;
              const customNames = (res.custom_themes || []).map((t) => `${t.id}(${t.name})`).join("、");
              showToast(
                `当前主题：${cur.mode} / ${cur.style}${cur.custom_theme_id ? ` · 自定义 ${cur.custom_theme_id}` : ""}${customNames ? ` | 已保存：${customNames}` : ""}（支持 /theme dark|light|apple|google|soft|graphite|reset|apply <id>|<定制描述>）`,
                "info"
              );
            })
            .catch((err: any) => showToast(err?.message || "读取主题列表失败", "error"));
          return true;
        }
        if (lower === "dark" || lower === "light") {
          void api
            .applyTheme({ mode: lower })
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast(`已切换为${lower === "dark" ? "深色" : "浅色"}主题`, "ok");
            })
            .catch((err: any) => showToast(err?.message || "切换主题失败", "error"));
          return true;
        }
        if (lower === "apple" || lower === "google" || lower === "soft" || lower === "graphite") {
          void api
            .applyTheme({ style: lower })
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast(`已切换视觉风格：${lower}`, "ok");
            })
            .catch((err: any) => showToast(err?.message || "切换视觉风格失败", "error"));
          return true;
        }
        if (lower === "reset") {
          void api
            .resetTheme()
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast("已重置为默认主题（Dark · Apple HIG）", "ok");
            })
            .catch((err: any) => showToast(err?.message || "重置主题失败", "error"));
          return true;
        }
        if (lower.startsWith("apply ")) {
          const tid = rawArg.slice(6).trim();
          if (!tid) {
            showToast("请指定要应用的主题 ID，例如 /theme apply forest-focus", "info");
            return true;
          }
          void api
            .applyTheme({ custom_theme_id: tid })
            .then((res) => {
              if (res?.active) applyActiveThemeFromBackend(res.active);
              showToast(`已应用自定义主题：${tid}`, "ok");
            })
            .catch((err: any) => showToast(err?.message || `应用主题 ${tid} 失败`, "error"));
          return true;
        }
        // Natural-language theme customization via active Agent (supports wf_theme MCP tool & wf_theme_spec auto-apply)
        pendingThemeApplyRef.current = true;
        const themePrompt = `请为当前工作台定制并应用「${rawArg}」主题（优先调用 wf_theme 工具直接保存应用，并在回复中附带 \`\`\`wf_theme_spec\`\`\` JSON 配色规范；THEME_REQUEST: ${rawArg}）。`;
        void handleSendInThread(themePrompt, `/theme ${rawArg}`, chips);
        return true;
      }
      case "swarm": {
        const body = (args || "").trim();
        if (!body) {
          showToast("用法：/swarm 4 分析任务 或 /swarm 组名 任务1;任务2", "info");
          return true;
        }
        const activeProf = orchProfiles.find((p) => p.id === orchProfileId);
        const allGroups = activeProf?.groups || [];
        const allRoles = Object.keys(activeProf?.roles || {});
        const parts = body.split(/\s+/);
        const first = parts[0];
        const rest = parts.slice(1).join(" ").trim();

        let tasks: Array<Record<string, any>> = [];
        let concOverride: number | undefined = activeProf?.max_concurrency;

        // Pattern A: /swarm <N> <task> (1..128 parallel slices)
        if (/^\d+$/.test(first) && rest) {
          const n = Math.max(1, Math.min(128, Number(first)));
          const explicitSlices = rest.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
          for (let i = 0; i < n; i++) {
            const grp = allGroups.length > 0 ? allGroups[i % allGroups.length] : undefined;
            const role = !grp && allRoles.length > 0 ? allRoles[i % allRoles.length] : undefined;
            const slicePrompt =
              explicitSlices.length >= n
                ? explicitSlices[i]
                : `【并行分片 ${i + 1}/${n}】${rest}`;
            tasks.push({
              label: grp ? `${grp.name}#${i + 1}` : role ? `${role}#${i + 1}` : `worker_${i + 1}`,
              group_id: grp?.id,
              role,
              prompt: slicePrompt,
            });
          }
        } else {
          // Pattern B: /swarm <group_or_role> <task1; task2; ...>
          const matchedGroup = allGroups.find((g) => g.id === first || g.name === first);
          const matchedRole = allRoles.includes(first) ? first : null;
          if ((matchedGroup || matchedRole) && rest) {
            const slices = rest.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
            concOverride = matchedGroup?.max_concurrency ?? concOverride;
            tasks = (slices.length > 0 ? slices : [rest]).map((s, idx) => ({
              label: `${first}#${idx + 1}`,
              group_id: matchedGroup?.id,
              role: matchedRole || matchedGroup?.role,
              prompt: s,
            }));
          } else {
            // Pattern C: /swarm <task1; task2; ...> OR broadcast across all configured roles/groups
            const slices = body.split(/\s*[;；]\s*/).map((s) => s.trim()).filter(Boolean);
            if (slices.length > 1) {
              tasks = slices.map((s, idx) => {
                const grp = allGroups.length > 0 ? allGroups[idx % allGroups.length] : undefined;
                const role = !grp && allRoles.length > 0 ? allRoles[idx % allRoles.length] : undefined;
                return { label: `slice_${idx + 1}`, group_id: grp?.id, role, prompt: s };
              });
            } else if (allGroups.length > 0) {
              tasks = allGroups.map((g) => ({
                label: g.name,
                group_id: g.id,
                prompt: `【分组：${g.name}】${body}`,
              }));
            } else if (allRoles.length > 0) {
              tasks = allRoles.map((r) => ({
                label: r,
                role: r,
                prompt: `【角色：${r}】${body}`,
              }));
            } else {
              tasks = [
                { label: "worker_1", role: "researcher", prompt: `【视角 1：现状与风险分析】${body}` },
                { label: "worker_2", role: "reviewer", prompt: `【视角 2：可行方案与验证建议】${body}` },
              ];
            }
          }
        }

        void runExplicitMultiAgentDispatch(`/swarm ${body}`, tasks, concOverride);
        return true;
      }
      case "reconnect":
        if (!activeThreadId) {
          showToast("请先选择一个已有会话再重连", "info");
          return true;
        }
        void handleResume();
        return true;
      case "run": {
        const wfChip = chips.find((c) => c.kind === "workflow");
        const q = (args || wfChip?.value || "").trim().toLowerCase();
        const allWfs = overview?.workflows || [];
        const hit = q
          ? allWfs.find((w) => w.id.toLowerCase() === q || w.id.toLowerCase().includes(q) || w.name.toLowerCase().includes(q))
          : null;
        if (hit) {
          openLaunchModal(hit.id);
        } else {
          setDrawerTab("workflows");
          setDrawerOpen(true);
          showToast(q ? `未匹配到工作流「${args}」，已打开工作流列表` : "已打开右侧工作流列表，可一键启动运行", "info");
        }
        return true;
      }
      default:
        return false;
    }
  };

  return (
    <div ref={workspaceRef} className="ade-workspace">
      <div className="ade-main-column">
        {/* Clean Minimal Workspace Header (44px, zero crowding) */}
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
                      void renameThread(activeThreadId, clean).then((ok) => {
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
                  <span
                    className={`dot ${turning ? "running" : isLive ? "online" : ""}`}
                    title={
                      turning
                        ? "运行中 — AI 正在生成回复或调用工具"
                        : isLive
                          ? "ACP 会话进程在线待命"
                          : "ACP 会话进程休眠（待连接）"
                    }
                  />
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
                  onPickNewFolder={handlePickNewProjectFolder}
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

                {activeThreadId && detail && (
                  isLive ? (
                    <span
                      className="ade-status-pill mono live"
                      title={`ACP 会话已在线 (${detail.provider_id})`}
                    >
                      {detail.provider_id} · {turning ? "生成中" : "在线"}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="ade-status-pill mono is-actionable"
                      title="当前会话进程尚未唤醒，发消息或点击立即连接"
                      disabled={connecting}
                      onClick={() => void handleResume()}
                    >
                      <span>{detail.provider_id} · {connecting ? "连接中…" : "待连接"}</span>
                      <RefreshCw size={10.5} className={`ade-status-pill-ico ${connecting ? "spin" : ""}`} />
                    </button>
                  )
                )}
              </div>
            )}
          </div>

          <div className="ade-header-right">

            {activeProject && (activeProject.quick_actions || []).length > 0 && (
              <div className="ade-cmd-menu-wrap" ref={cmdMenuRef}>
                <button
                  type="button"
                  className={`btn btn-xs btn-ghost ${cmdMenuOpen ? "ade-header-toggle-active" : ""}`}
                  title="运行项目快捷命令"
                  onClick={() => setCmdMenuOpen((v) => !v)}
                >
                  <Terminal size={13} />
                  <span>命令</span>
                  <ChevronDown size={11} style={{ opacity: 0.6 }} />
                </button>
                {cmdMenuOpen && (
                  <div className="ade-cmd-popover">
                    <div className="ade-cmd-popover-head">
                      <span>快捷命令 · {activeProject.name}</span>
                    </div>
                    <div className="ade-cmd-popover-list">
                      {(activeProject.quick_actions || []).map((act: any) => (
                        <button
                          key={act.id}
                          type="button"
                          className="ade-cmd-popover-item"
                          disabled={Boolean(runningQa)}
                          onClick={() => {
                            setCmdMenuOpen(false);
                            setDrawerTab("actions");
                            setDrawerOpen(true);
                            void handleRunQuickAction(act.id, act.label);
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
                    subtitle: p.description,
                  }))}
                  onChange={(val) => {
                    setOrchProfileId(val);
                    void api
                      .setSessionOrchestratorProfile(activeThreadId, val)
                      .then(() => showToast(`已切换编排模式：${orchProfiles.find((p) => p.id === val)?.name || val}`, "ok"))
                      .catch(() => {});
                  }}
                />
              </div>
            )}

            {activeThreadId && messages.length >= 2 && (
              <MorphActionButton
                status={extractStatus}
                idleLabel="提炼记忆"
                loadingLabel="提炼中…"
                doneLabel="已提炼"
                idleIcon={<Brain size={13} />}
                className="btn btn-xs btn-ghost"
                title="从当前会话提炼长期记忆与阶段摘要到记忆库"
                disabled={extractingMemory}
                onClick={() => void handleExtractMemory()}
              />
            )}

            <span className="ade-header-sep" aria-hidden="true" />

            <div className="ade-width-menu-wrap" ref={widthMenuRef}>
              <button
                type="button"
                className={`btn btn-xs btn-ghost ade-width-trigger ${widthMenuOpen ? "ade-header-toggle-active" : ""}`}
                aria-haspopup="menu"
                aria-expanded={widthMenuOpen}
                aria-label="调节对话页面阅读宽度"
                data-testid="chat-width-selector"
                title={`阅读宽度：${chatWidth === "narrow" ? "窄屏精读 (680px)" : chatWidth === "wide" ? "宽屏展示" : "标准宽度"}（点击切换）`}
                onClick={() => {
                  setWidthHoverPill((prev) => ({ ...prev, visible: false }));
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
                      className="ade-width-hover-pill"
                      style={{
                        opacity: widthHoverPill.visible ? 1 : 0,
                        height: widthHoverPill.h,
                        transform: `translate3d(0, ${widthHoverPill.y}px, 0)`,
                      }}
                    />
                    {([
                      { id: "narrow" as ChatWidthPreset, label: "窄屏精读", meta: "680px" },
                      { id: "standard" as ChatWidthPreset, label: "标准宽度", meta: "自适应" },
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
                            setWidthHoverPill({ y: el.offsetTop, h: el.offsetHeight, visible: true });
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

            <button
              type="button"
              className={`btn btn-xs ade-header-drawer-btn ${drawerOpen ? "ade-header-toggle-active" : ""}`}
              title="切换右侧变更与工作流面板"
              onClick={() => {
                React.startTransition(() => {
                  if (!drawerOpen && drawerTab === "actions") setDrawerTab("diff");
                  setDrawerOpen(!drawerOpen);
                });
              }}
            >
              {drawerOpen ? <PanelRightClose size={13} /> : <PanelRightOpen size={13} />}
              <span>变更</span>
              {diffFiles.length > 0 && (
                <span className="ade-diff-badge mono">{diffFiles.length}</span>
              )}
            </button>
          </div>
        </header>

        {/* Main Center: Hero New-Thread OR Active Editorial Conversation */}
        {!activeThreadId ? (
          <div className="ade-hero-stage">
            <div className="ade-hero-inner">
              <div className="ade-hero-badge">
                <Sparkles size={12} />
                <span>Orlo · 本地智能工作台</span>
              </div>
              <h1 className="ade-hero-title">今天想一起完成什么任务？</h1>
              <p className="ade-hero-sub">
                {activeProject ? (
                  <>
                    直接输入想法即可启动本机 <span className="mono">{defaultPid}</span> 会话：协作处理项目文件与文档、
                    {activeProject.is_git ? "支持独立分支隔离、" : ""}
                    调用扩展插件与多步骤自动化工作流。
                  </>
                ) : (
                  <>
                    直接输入想法即可启动本机 <span className="mono">{defaultPid}</span> 自由对话：无需绑定目录，支持调用本地插件、记忆库与可复用工作流，也可随时在下方关联工作目录。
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
                    title="开启后会自动切出独立 Git Worktree 分支，避免污染主工作区"
                    onClick={() => setUseWorktreeForNew(!useWorktreeForNew)}
                  >
                    <GitBranch size={12} />
                    <span>{useWorktreeForNew ? "独立 Worktree 分支" : "当前目录工作"}</span>
                  </button>
                )}

                {orchProfiles.length > 0 && (
                  <div className="ade-opt-chip" style={{ padding: "0 4px 0 8px" }} title="选择多 ACP 模型编排模式（支持 agy-acp 委派 dsh-acp 等）">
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
                      className={`ade-opt-chip toggle ${mcpPopoverOpen ? "active" : ""}`}
                      data-testid="daily-mcp-toggle-chip"
                      title="按需开关挂载给 Agent 的 MCP 服务"
                      onClick={() => setMcpPopoverOpen((v) => !v)}
                    >
                      <Server size={12} />
                      <span>
                        MCP {mcpServers.filter((s) => s.enabled).length}/{mcpServers.length}
                      </span>
                    </button>
                    {mcpPopoverOpen && (
                      <div className="ade-mcp-popover" data-testid="daily-mcp-popover">
                        <div className="ade-mcp-popover-head">
                          <strong>MCP 工具挂载开关</strong>
                          <span>新会话与重连时生效</span>
                        </div>
                        <div className="ade-mcp-popover-list">
                          {mcpServers.map((srv) => (
                            <div key={srv.name} className="ade-mcp-popover-row">
                              <div style={{ minWidth: 0 }}>
                                <div className="ade-mcp-popover-name" title={srv.label || srv.name}>
                                  {srv.label || srv.name}
                                </div>
                                <div className="ade-mcp-popover-cmd mono">{srv.name}</div>
                              </div>
                              {srv.builtin ? (
                                <span className="ade-dir-tag accent">核心必选</span>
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
                  slashCommands={THREAD_SLASH_COMMANDS}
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
                                    {m.attachments.map((att) => {
                                      const imgUrl = appendAuthToken(att.url);
                                      return (
                                        <button
                                          key={att.id || att.url}
                                          type="button"
                                          className="ade-msg-user-img-btn"
                                          title={`预览 ${att.name}`}
                                          onClick={() =>
                                            openWindow({
                                              id: `img:${att.id || att.url}`,
                                              kind: "artifact_preview",
                                              title: `图片预览 · ${att.name}`,
                                              runId: activeThreadId || "chat",
                                              artifact: {
                                                id: att.id,
                                                title: att.name,
                                                kind: "image",
                                                content: imgUrl,
                                                mimeType: att.mime_type,
                                                externalUrl: imgUrl,
                                              },
                                              w: 820,
                                              h: 600,
                                            })
                                          }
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
                                    title="回退编辑"
                                    aria-label="回退编辑"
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
                        return (
                          <div key={m.id ?? block.origIdx} className="ade-msg-ai">
                            <div className="ade-msg-ai-head">
                              <span className="ade-ai-avatar">
                                <HarnessAvatar providerId={currentProviderId} size={14} />
                              </span>
                              <span className="mono">{currentProviderId}</span>
                              <div className="ade-msg-head-actions">
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost ade-msg-copy-btn"
                                  title="在右侧分屏常驻阅读"
                                  onClick={() =>
                                    openMarkdownInSplit(
                                      `${activeThreadId || "msg"}-${m.id ?? block.origIdx}`,
                                      m.content,
                                      currentProviderId
                                    )
                                  }
                                >
                                  <PanelRightOpen size={11} />
                                  <span>分屏阅读</span>
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost ade-msg-copy-btn"
                                  title="复制回复内容"
                                  onClick={() => {
                                    void navigator.clipboard?.writeText(m.content);
                                    showToast("已复制回复内容", "ok");
                                  }}
                                >
                                  复制
                                </button>
                              </div>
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
                  <div className="ade-perm-dock" role="region" aria-label="待审批操作">
                    {permissions.length > 1 && (
                      <div className="ade-perm-dock-summary">
                        <Shield size={12} className="ade-perm-dock-ico" />
                        <span>当前有 {permissions.length} 项待审批请求</span>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost ade-perm-reject"
                          onClick={() => {
                            if (!activeThreadId) return;
                            const batch = [...permissions];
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
                    {permissions.map((perm) => {
                      const permTitle = perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作";
                      const raw = perm.raw_input || {};
                      const previewCmd =
                        typeof raw.command === "string"
                          ? raw.command
                          : typeof raw.path === "string"
                            ? raw.path
                            : typeof raw.file_path === "string"
                              ? raw.file_path
                              : Object.keys(raw).length > 0
                                ? JSON.stringify(raw, null, 2)
                                : "";
                      return (
                        <div
                          key={perm.request_id}
                          className={`ade-perm-dock-card ${perm.privacy_warning ? "privacy-danger" : ""}`}
                        >
                          <div className="ade-perm-dock-head">
                            <div className="ade-perm-dock-title">
                              <Shield size={13} className="ade-perm-dock-ico" />
                              <span>请求授权</span>
                              <span className="ade-perm-dock-name">{permTitle}</span>
                            </div>
                            <div className="ade-perm-dock-actions">
                              {(perm.options || []).map((opt) => {
                                const optKind = String(opt.kind || "").toLowerCase();
                                const isReject = optKind.includes("reject");
                                const isAllowAlways = optKind === "allow_always";
                                return (
                                  <button
                                    key={opt.optionId}
                                    type="button"
                                    className={`btn btn-xs ${
                                      isReject
                                        ? "btn-ghost ade-perm-reject"
                                        : isAllowAlways
                                          ? "btn-tinted"
                                          : "btn-primary"
                                    }`}
                                    onClick={() => {
                                      if (!activeThreadId) return;
                                      setPermissions((prev) =>
                                        prev.filter((p) => p.request_id !== perm.request_id)
                                      );
                                      void api
                                        .resolvePermission(activeThreadId, perm.request_id, opt.optionId)
                                        .then(() => void refreshThreads())
                                        .catch((err: any) => {
                                          setPermissions((prev) => [...prev, perm]);
                                          showToast(err?.message || "授权失败", "error");
                                        });
                                    }}
                                  >
                                    {opt.name}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                          {perm.privacy_warning && (
                            <div className="ade-perm-dock-warn">
                              <AlertTriangle size={12} />
                              <span>{perm.privacy_warning}</span>
                            </div>
                          )}
                          {previewCmd && (
                            <pre className="mono ade-perm-dock-cmd">{previewCmd}</pre>
                          )}
                        </div>
                      );
                    })}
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
                  slashCommands={THREAD_SLASH_COMMANDS}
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

      {/* Collapsible Right Context Drawer */}
      <aside
        ref={drawerRef}
        className={`ade-drawer ${drawerOpen ? "open" : "closed"} ${resizingTarget === "drawer" ? "is-resizing" : ""}`}
        style={drawerStyle}
        aria-hidden={!drawerOpen}
      >
        <div className="ade-drawer-inner">
          <div className="ade-drawer-head">
            <div className="ade-drawer-tabs">
              <button
                type="button"
                className={`ade-drawer-tab ${drawerTab === "diff" ? "active" : ""}`}
                onClick={() => setDrawerTab("diff")}
              >
                <FileDiff size={13} />
                <span>变更</span>
                {diffFiles.length > 0 && <span className="ade-nav-count">{diffFiles.length}</span>}
              </button>
              {drawerTab === "actions" && (
                <button
                  type="button"
                  className="ade-drawer-tab active"
                  onClick={() => setDrawerTab("actions")}
                >
                  <Terminal size={13} />
                  <span>输出</span>
                </button>
              )}
              <button
                type="button"
                className={`ade-drawer-tab ${drawerTab === "workflows" ? "active" : ""}`}
                onClick={() => setDrawerTab("workflows")}
              >
                <Workflow size={13} />
                <span>工作流</span>
              </button>
            </div>
            <button
              type="button"
              className="ade-icon-btn sm"
              title="关闭侧边抽屉"
              onClick={() => setDrawerOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <div className="ade-drawer-body">
            {drawerTab === "diff" && (
              <div className="ade-drawer-stack">
                <div className="ade-drawer-sec-head">
                  <span>Git 变更（{diffFiles.length} 个文件）</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    disabled={loadingDiff}
                    onClick={() => void refreshProjectContext()}
                  >
                    <RefreshCw size={11} className={loadingDiff ? "spin" : ""} />
                    <span>刷新</span>
                  </button>
                </div>

                {diffFiles.length === 0 ? (
                  <div className="ade-diff-empty-nav">
                    当前工作区干净，暂无未提交变更。
                  </div>
                ) : (
                  <VirtualizedDiffNavList
                    files={diffFiles}
                    selectedPath={selectedDiffPath}
                    onSelect={handleSelectDiffNav}
                    onRevert={handleRevertDiffNav}
                  />
                )}

                {/* Worktree Manager */}
                <div className="ade-drawer-divider" />
                <div className="ade-drawer-sec-head">
                  <span>Git Worktrees（{worktrees.length}）</span>
                </div>
                <div className="ade-wt-list">
                  {worktrees.map((w) => (
                    <div key={w.path} className="ade-wt-row mono">
                      <GitBranch size={11} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <span className="ade-wt-branch">{w.branch || "detached"}</span>
                      <span className="ade-wt-path" title={w.path}>
                        {w.path.split("/").slice(-2).join("/")}
                      </span>
                    </div>
                  ))}
                </div>
                {activeProject?.is_git && (
                  <div className="ade-wt-create">
                    <input
                      className="input"
                      style={{ height: 28, fontSize: 12 }}
                      placeholder="新分支任务名（如 fix-spi-clk）"
                      value={newWtTask}
                      onChange={(e) => setNewWtTask(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleCreateWorktree();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={creatingWt || !newWtTask.trim()}
                      onClick={() => void handleCreateWorktree()}
                    >
                      <Plus size={12} />
                      <span>创建</span>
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
                    onClick={() => void refreshAll()}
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
                        onClick={() => void handleRunQuickAction(act.id, act.label)}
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

            {drawerTab === "workflows" && (
              <div className="ade-drawer-stack">
                <div className="ade-drawer-sec-head">
                  <span>固化工作流（{workflows.length}）</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => setActiveTab("studio")}
                  >
                    <span>打开画布</span>
                  </button>
                </div>
                <div className="ade-wf-quick-list">
                  {workflows.map((wf) => {
                    const isSplitOpen = selectedCanvasWfId === wf.id;
                    return (
                      <div
                        key={wf.id}
                        className={`ade-wf-quick-card ${isSplitOpen ? "active" : ""}`}
                        onClick={() => openSplitCanvas(wf.id)}
                        style={{ cursor: "pointer" }}
                      >
                        <div className="ade-wf-quick-title">{wf.name}</div>
                        <div className="ade-wf-quick-desc">{wf.description}</div>
                        <div className="ade-wf-quick-actions">
                          <button
                            type="button"
                            className="btn btn-xs btn-tinted"
                            onClick={(e) => {
                              e.stopPropagation();
                              void loadGraph(wf.id);
                              openLaunchModal(wf.id);
                            }}
                          >
                            <Play size={11} />
                            <span>运行</span>
                          </button>
                          <button
                            type="button"
                            className={`btn btn-xs ${isSplitOpen ? "btn-tinted" : "btn-secondary"}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isSplitOpen) {
                                setSelectedCanvasWfId(null);
                              } else {
                                openSplitCanvas(wf.id);
                              }
                            }}
                          >
                            <Workflow size={11} />
                            <span>{isSplitOpen ? "收起分屏" : "分屏画布"}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs btn-ghost"
                            title="在完整工作流画布中编辑"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedCanvasWfId(null);
                              void loadGraph(wf.id);
                              setActiveTab("studio");
                            }}
                          >
                            <span>全屏</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
};
