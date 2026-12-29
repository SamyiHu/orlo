import React, { useEffect } from "react";
import type { ContextChip } from "../../components/AgentComposer";
import { useGraphStore } from "../../stores/graphStore";
import { useNavHistoryStore } from "../../stores/navHistoryStore";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import type { BackgroundTaskItem, SupervisorMessage, SwarmBoardSummary } from "../../types";
import { hasBlockingOverlay, isEditableOrTerminalTarget } from "../../utils/keyboard";
import { isRecordingShortcut, matchesShortcut } from "../../utils/shortcuts";
import { loadUiPrefs } from "../../utils/uiPrefs";

export interface UseWorkbenchShellSyncParams {
  workspaceRef: React.RefObject<HTMLDivElement | null>;
  setComposerDraftChips: React.Dispatch<React.SetStateAction<ContextChip[]>>;
  activeProjectIsGit: boolean;
  activeThreadId: string | null;
  connecting: boolean;
  turning: boolean;
  messages: SupervisorMessage[];
  diffFilesCount: number;
  hasQaOutput: boolean;
  drawerOpen: boolean;
  drawerTab: "diff" | "actions";
  setDrawerOpen: (open: boolean) => void;
  setDrawerTab: (tab: "diff" | "actions") => void;
  onRewindToUserMessage: (msg: SupervisorMessage, idx: number) => Promise<void>;
  onStop: () => void;
  isSwarmPanelOpen: boolean;
  hasSwarmOrCollab: boolean;
  isSwarmBoardProfile: boolean;
  swarmBoards: SwarmBoardSummary[];
  activeSwarmScopeId: string | null;
  commandBgTasks: BackgroundTaskItem[];
  bgTaskLayoutMode: "split" | "full";
  setBgTaskSplitOpen: React.Dispatch<React.SetStateAction<boolean>>;
  activeSplitPluginId: string | null;
  pluginSplitLayoutMode: "split" | "full";
  setPluginSplitLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  openPluginSplitPane: (pluginId: string) => void;
  closePluginSplitPane: (preserveSession?: boolean) => void;
  requestCloseSplitPane: (commitClose: () => void, isFull?: boolean) => void;
  onOpenSwarmBoard: (tab?: "overview" | "graph" | "board" | "roster", scopeId?: string) => void;
  showToast: (
    msg: string,
    tone?: "ok" | "error" | "info",
    opts?: { actionLabel?: string; onAction?: () => void }
  ) => void;
}

export function useWorkbenchShellSync({
  workspaceRef,
  setComposerDraftChips,
  activeProjectIsGit,
  activeThreadId,
  connecting,
  turning,
  messages,
  diffFilesCount,
  hasQaOutput,
  drawerOpen,
  drawerTab,
  setDrawerOpen,
  setDrawerTab,
  onRewindToUserMessage,
  onStop,
  isSwarmPanelOpen,
  hasSwarmOrCollab,
  isSwarmBoardProfile,
  swarmBoards,
  activeSwarmScopeId,
  commandBgTasks,
  bgTaskLayoutMode,
  setBgTaskSplitOpen,
  activeSplitPluginId,
  pluginSplitLayoutMode,
  setPluginSplitLayoutMode,
  openPluginSplitPane,
  closePluginSplitPane,
  requestCloseSplitPane,
  onOpenSwarmBoard,
  showToast,
}: UseWorkbenchShellSyncParams) {
  const pendingComposerChips = useWorkbenchStore((s) => s.pendingComposerChips);
  const drainComposerChips = useWorkbenchStore((s) => s.drainComposerChips);
  const registerComposerConsumer = useWorkbenchStore((s) => s.registerComposerConsumer);
  const softDeleteThread = useWorkbenchStore((s) => s.softDeleteThread);
  const undoLastThreadDelete = useWorkbenchStore((s) => s.undoLastThreadDelete);
  const hasPendingThreadDelete = useWorkbenchStore((s) => s.hasPendingThreadDelete);

  useEffect(() => registerComposerConsumer(), [registerComposerConsumer]);

  useEffect(() => {
    if (pendingComposerChips.length === 0) return;
    const incoming = drainComposerChips();
    if (incoming.length === 0) return;
    setComposerDraftChips((prev) => {
      const next = [...prev];
      for (const raw of incoming) {
        const chip: ContextChip = {
          id: raw.id,
          kind: raw.kind === "file" || raw.kind === "code" ? raw.kind : "browser",
          label: raw.label,
          value: raw.value,
          ...(raw.snippet !== undefined ? { snippet: raw.snippet } : {}),
          ...(raw.language ? { language: raw.language } : {}),
        };
        const idx = next.findIndex((c) => c.id === chip.id);
        if (idx >= 0) {
          next[idx] = chip;
        } else {
          next.push(chip);
        }
      }
      return next;
    });
    window.requestAnimationFrame(() => {
      const ta = workspaceRef.current?.querySelector<HTMLTextAreaElement>(
        "textarea.composer-textarea"
      );
      ta?.focus();
    });
  }, [pendingComposerChips, drainComposerChips, setComposerDraftChips, workspaceRef]);

  // Daily workbench global shortcuts (diff drawer, rewind, soft-delete, Escape stop, Ctrl+Z undo)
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
        if (activeProjectIsGit || diffFilesCount > 0 || hasQaOutput) {
          React.startTransition(() => {
            if (!drawerOpen && drawerTab === "actions" && !hasQaOutput) setDrawerTab("diff");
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
          void onRewindToUserMessage(messages[lastUserIdx], lastUserIdx);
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
          onStop();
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
    activeProjectIsGit,
    activeThreadId,
    connecting,
    diffFilesCount,
    drawerOpen,
    drawerTab,
    hasPendingThreadDelete,
    hasQaOutput,
    messages,
    onRewindToUserMessage,
    onStop,
    setDrawerOpen,
    setDrawerTab,
    showToast,
    softDeleteThread,
    turning,
    undoLastThreadDelete,
  ]);

  // Sync right-panel toggle state with global frameless titlebar
  useEffect(() => {
    const runningBgCount = commandBgTasks.filter((t) => t.status === "running").length;
    const swarmActiveCount =
      swarmBoards.find((b) => b.scope_id === activeSwarmScopeId)?.member_count ||
      swarmBoards[0]?.member_count ||
      0;
    const badgeCount =
      isSwarmBoardProfile && swarmActiveCount > 0
        ? swarmActiveCount
        : runningBgCount > 0
          ? runningBgCount
          : 0;
    const isActive = isSwarmPanelOpen || drawerOpen;
    const tooltip = isSwarmPanelOpen
      ? "关闭右侧协作分栏"
      : drawerOpen
        ? "关闭右侧工作区抽屉"
        : hasSwarmOrCollab
          ? isSwarmBoardProfile
            ? "打开编排总视图 / 蜂群分栏"
            : "打开编排总视图 / 协作分栏"
          : "打开右侧工作区抽屉（变更与快捷操作）";
    useNavHistoryStore.getState().setRightPanel({
      visible: true,
      active: isActive,
      badgeCount,
      tooltip,
    });
  }, [
    isSwarmPanelOpen,
    drawerOpen,
    hasSwarmOrCollab,
    isSwarmBoardProfile,
    swarmBoards,
    activeSwarmScopeId,
    commandBgTasks,
  ]);

  // Listen to global titlebar right-panel & plugin-split toggle events
  useEffect(() => {
    const onToggleRight = () => {
      if (isSwarmPanelOpen) {
        requestCloseSplitPane(() => setBgTaskSplitOpen(false), bgTaskLayoutMode === "full");
        return;
      }
      if (drawerOpen) {
        setDrawerOpen(false);
        return;
      }
      if (hasSwarmOrCollab) {
        const targetTab = isSwarmBoardProfile && swarmBoards.length > 0 ? "graph" : "overview";
        onOpenSwarmBoard(targetTab);
        return;
      }
      setDrawerTab(activeProjectIsGit ? "diff" : "actions");
      setDrawerOpen(true);
    };

    const onTogglePluginSplit = (e: Event) => {
      const pid = (e as CustomEvent<{ pluginId?: string }>).detail?.pluginId;
      if (!pid) return;
      if (activeSplitPluginId === pid) {
        requestCloseSplitPane(() => closePluginSplitPane(true), pluginSplitLayoutMode === "full");
      } else {
        setPluginSplitLayoutMode("split");
        openPluginSplitPane(pid);
      }
    };

    window.addEventListener("wf:titlebar-toggle-right-panel", onToggleRight);
    window.addEventListener("wf:titlebar-toggle-plugin-split", onTogglePluginSplit);
    return () => {
      window.removeEventListener("wf:titlebar-toggle-right-panel", onToggleRight);
      window.removeEventListener("wf:titlebar-toggle-plugin-split", onTogglePluginSplit);
    };
  }, [
    isSwarmPanelOpen,
    drawerOpen,
    hasSwarmOrCollab,
    isSwarmBoardProfile,
    swarmBoards.length,
    activeProjectIsGit,
    bgTaskLayoutMode,
    setBgTaskSplitOpen,
    activeSplitPluginId,
    pluginSplitLayoutMode,
    setPluginSplitLayoutMode,
    requestCloseSplitPane,
    onOpenSwarmBoard,
    setDrawerOpen,
    setDrawerTab,
    openPluginSplitPane,
    closePluginSplitPane,
  ]);
}
