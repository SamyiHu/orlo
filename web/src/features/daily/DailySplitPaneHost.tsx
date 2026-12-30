import React, { Suspense, lazy } from "react";
import type { ContextChip } from "../../components/AgentComposer";
import { BackgroundTaskSplitPane, type SplitConsoleTab } from "../../components/BackgroundTaskSplitPane";
import type { CodePreviewTarget } from "../../components/CodePreviewSplitPane";
import type { DiffFileDetail } from "../../components/DiffReviewPane";
import { MarkdownSplitPane, type SplitMarkdownDoc } from "../../components/MarkdownSplitPane";
import { openPluginFloatingWindow } from "../../components/PluginDockBar";
import { PluginSplitPaneHost } from "../../components/PluginSplitPaneHost";
import {
  SideQuestionPane,
  type SideQuestionProviderOption,
  type SideQuestionQuote,
} from "./SideQuestionPane";
import type {
  BackgroundTaskItem,
  DelegationItem,
  OrchestratorProfile,
  PluginInfo,
  ProjectInfo,
  SwarmBoardSummary,
  WorkflowMeta,
} from "../../types";
import type { DiffInlineComment } from "../../utils/diffComments";

const DiffReviewPane = lazy(() =>
  import("../../components/DiffReviewPane").then((m) => ({ default: m.DiffReviewPane }))
);
const CanvasSplitPane = lazy(() =>
  import("../../components/CanvasSplitPane").then((m) => ({ default: m.CanvasSplitPane }))
);
const CodePreviewSplitPane = lazy(() =>
  import("../../components/CodePreviewSplitPane").then((m) => ({ default: m.CodePreviewSplitPane }))
);

export interface DailySplitPaneHostProps {
  hasSplitPane: boolean;
  hasAnySplitMounted: boolean;
  activeSplitIsFull: boolean;
  splitAnimPhase: "open" | "closing";
  frozenSplitCloseGeom: { width: number; right: number } | null;
  resizingTarget: "split" | "drawer" | null;
  splitHostRef: React.RefObject<HTMLDivElement | null>;
  splitPaneStyle?: React.CSSProperties;
  startPaneResize: (target: "split" | "drawer", e: React.PointerEvent<HTMLDivElement>) => void;
  setSplitPaneWidth: React.Dispatch<React.SetStateAction<number | null>>;
  requestCloseSplitPane: (clearFn: () => void, isFullMode?: boolean) => void;

  // Diff review
  selectedDiffPath: string | null;
  activeDiffDetail: DiffFileDetail | null;
  loadingFileDiff: boolean;
  diffLayoutMode: "split" | "full";
  diffComments: DiffInlineComment[];
  onAddDiffComment: (item: Omit<DiffInlineComment, "id">) => void;
  onRemoveDiffComment: (id: string) => void;
  onClearDiffComments: () => void;
  onSendDiffCommentsToChat: (items: DiffInlineComment[]) => void;
  onToggleDiffLayout: () => void;
  onRefreshActiveDiff: () => void;
  onRevertDiffNav: (relPath: string) => void;
  onQuoteDiffToChat: (detail: DiffFileDetail) => void;
  onCloseDiffPane: () => void;

  // Canvas split
  selectedCanvasWfId: string | null;
  setSelectedCanvasWfId: React.Dispatch<React.SetStateAction<string | null>>;
  canvasLayoutMode: "split" | "full";
  setCanvasLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  workflows: WorkflowMeta[];
  loadGraph: (workflowId: string) => Promise<any> | void;
  setActiveTab: (tab: any) => void;
  openLaunchModal: (workflowId: string) => void;

  // Markdown split
  splitDocs: SplitMarkdownDoc[];
  setSplitDocs: React.Dispatch<React.SetStateAction<SplitMarkdownDoc[]>>;
  activeSplitDocId: string | null;
  setActiveSplitDocId: React.Dispatch<React.SetStateAction<string | null>>;
  mdLayoutMode: "split" | "full";
  setMdLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;

  // Code preview split
  previewFileTarget: CodePreviewTarget | null;
  setPreviewFileTarget: React.Dispatch<React.SetStateAction<CodePreviewTarget | null>>;
  codePreviewLayoutMode: "split" | "full";
  setCodePreviewLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  setComposerDraftChips: React.Dispatch<React.SetStateAction<ContextChip[]>>;

  // Plugin split
  activeSplitPlugin: PluginInfo | null;
  pluginSplitLayoutMode: "split" | "full";
  setPluginSplitLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  turning: boolean;
  closePluginSplitPane: (userInitiated?: boolean) => void;
  onRequestPluginSplitMinWidth: (minLogicalPx: number) => boolean;

  // Background task / SwarmBoard split
  bgTaskSplitOpen: boolean;
  setBgTaskSplitOpen: React.Dispatch<React.SetStateAction<boolean>>;
  commandBgTasks: BackgroundTaskItem[];
  selectedBgTaskId: string | null;
  setSelectedBgTaskId: React.Dispatch<React.SetStateAction<string | null>>;
  bgTaskLayoutMode: "split" | "full";
  setBgTaskLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  bgSplitTab: SplitConsoleTab;
  setBgSplitTab: React.Dispatch<React.SetStateAction<SplitConsoleTab>>;
  hasSwarmBoardContext: boolean;
  isSwarmBoardProfile: boolean;
  replayHistoricalBoard: boolean;
  setReplayHistoricalBoard: React.Dispatch<React.SetStateAction<boolean>>;
  activeSwarmScopeId: string | null;
  setActiveSwarmScopeId: React.Dispatch<React.SetStateAction<string | null>>;
  swarmBoards: SwarmBoardSummary[];
  activeThreadId: string | null;
  orchProfileId: string;
  activeOrchProfile?: OrchestratorProfile | null;
  activeThreadDelegations: DelegationItem[];
  activeProject: ProjectInfo | null;
  effectiveWorktreePath?: string;
  refreshSwarmBoards: () => Promise<any> | void;
  openSubSession: (parentSessionId: string | null, subSessionId: string) => void;
  onStopBgTask: (taskId: string) => Promise<void>;
  onRemoveBgTask: (taskId: string) => Promise<void>;
  onClearFinishedBgTasks: () => Promise<void>;
  onBgTaskUpdate: (task: BackgroundTaskItem) => void;

  // Side Question split pane (Issue #18)
  sideQuestionOpen: boolean;
  sideQuestionLayoutMode: "split" | "full";
  setSideQuestionLayoutMode: React.Dispatch<React.SetStateAction<"split" | "full">>;
  sideQuestionPendingQuote: SideQuestionQuote | null;
  onClearSideQuestionQuote: () => void;
  onCloseSideQuestion: () => void;
  sideQuestionProviders: SideQuestionProviderOption[];
  sideQuestionDefaultProviderId: string;
  parentThreadTitle?: string;
  onQuoteSideQuestionToMain: (content: string, label?: string) => void;

  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const DailySplitPaneHost: React.FC<DailySplitPaneHostProps> = ({
  hasSplitPane,
  hasAnySplitMounted,
  activeSplitIsFull,
  splitAnimPhase,
  frozenSplitCloseGeom,
  resizingTarget,
  splitHostRef,
  splitPaneStyle,
  startPaneResize,
  setSplitPaneWidth,
  requestCloseSplitPane,
  selectedDiffPath,
  activeDiffDetail,
  loadingFileDiff,
  diffLayoutMode,
  diffComments,
  onAddDiffComment,
  onRemoveDiffComment,
  onClearDiffComments,
  onSendDiffCommentsToChat,
  onToggleDiffLayout,
  onRefreshActiveDiff,
  onRevertDiffNav,
  onQuoteDiffToChat,
  onCloseDiffPane,
  selectedCanvasWfId,
  setSelectedCanvasWfId,
  canvasLayoutMode,
  setCanvasLayoutMode,
  workflows,
  loadGraph,
  setActiveTab,
  openLaunchModal,
  splitDocs,
  setSplitDocs,
  activeSplitDocId,
  setActiveSplitDocId,
  mdLayoutMode,
  setMdLayoutMode,
  previewFileTarget,
  setPreviewFileTarget,
  codePreviewLayoutMode,
  setCodePreviewLayoutMode,
  setComposerDraftChips,
  activeSplitPlugin,
  pluginSplitLayoutMode,
  setPluginSplitLayoutMode,
  turning,
  closePluginSplitPane,
  onRequestPluginSplitMinWidth,
  bgTaskSplitOpen,
  setBgTaskSplitOpen,
  commandBgTasks,
  selectedBgTaskId,
  setSelectedBgTaskId,
  bgTaskLayoutMode,
  setBgTaskLayoutMode,
  bgSplitTab,
  setBgSplitTab,
  hasSwarmBoardContext,
  isSwarmBoardProfile,
  replayHistoricalBoard,
  setReplayHistoricalBoard,
  activeSwarmScopeId,
  setActiveSwarmScopeId,
  swarmBoards,
  activeThreadId,
  orchProfileId,
  activeOrchProfile,
  activeThreadDelegations,
  activeProject,
  effectiveWorktreePath,
  refreshSwarmBoards,
  openSubSession,
  onStopBgTask,
  onRemoveBgTask,
  onClearFinishedBgTasks,
  onBgTaskUpdate,
  sideQuestionOpen,
  sideQuestionLayoutMode,
  setSideQuestionLayoutMode,
  sideQuestionPendingQuote,
  onClearSideQuestionQuote,
  onCloseSideQuestion,
  sideQuestionProviders,
  sideQuestionDefaultProviderId,
  parentThreadTitle,
  onQuoteSideQuestionToMain,
  showToast,
}) => {
  return (
    <>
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
          style={
            !activeSplitIsFull
              ? ({
                  ...(splitPaneStyle || {}),
                  ...(splitAnimPhase === "closing" && frozenSplitCloseGeom
                    ? {
                        "--ade-split-close-w": `${frozenSplitCloseGeom.width}px`,
                        "--ade-split-close-right": `${frozenSplitCloseGeom.right}px`,
                      }
                    : {}),
                } as React.CSSProperties)
              : undefined
          }
          data-testid="workspace-split-host"
          data-split-phase={splitAnimPhase}
        >
          <div className="ade-split-host-inner">
            {selectedDiffPath && (
              <Suspense
                fallback={
                  <section
                    className="ade-canvas-split split"
                    style={{ alignItems: "center", justifyContent: "center" }}
                  >
                    <span className="wf-muted">正在加载代码对比视图...</span>
                  </section>
                }
              >
                <DiffReviewPane
                  fileDetail={activeDiffDetail}
                  loading={loadingFileDiff}
                  layoutMode={diffLayoutMode}
                  comments={diffComments}
                  onAddComment={onAddDiffComment}
                  onRemoveComment={onRemoveDiffComment}
                  onClearComments={onClearDiffComments}
                  onSendCommentsToChat={onSendDiffCommentsToChat}
                  onToggleLayout={onToggleDiffLayout}
                  onRefresh={onRefreshActiveDiff}
                  onRevert={onRevertDiffNav}
                  onQuoteToChat={onQuoteDiffToChat}
                  onClose={onCloseDiffPane}
                />
              </Suspense>
            )}

            {selectedCanvasWfId && (
              <Suspense
                fallback={
                  <section
                    className="ade-canvas-split split"
                    style={{ alignItems: "center", justifyContent: "center" }}
                  >
                    <span className="wf-muted">正在加载分屏画布...</span>
                  </section>
                }
              >
                <CanvasSplitPane
                  workflowId={selectedCanvasWfId}
                  workflowName={workflows.find((w) => w.id === selectedCanvasWfId)?.name}
                  layoutMode={canvasLayoutMode}
                  onToggleLayout={() =>
                    setCanvasLayoutMode((m) => (m === "split" ? "full" : "split"))
                  }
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
                    requestCloseSplitPane(
                      () => setSelectedCanvasWfId(null),
                      canvasLayoutMode === "full"
                    )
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
                  <section
                    className="ade-canvas-split split"
                    style={{ alignItems: "center", justifyContent: "center" }}
                  >
                    <span className="wf-muted">正在加载代码预览…</span>
                  </section>
                }
              >
                <CodePreviewSplitPane
                  target={previewFileTarget}
                  layoutMode={codePreviewLayoutMode}
                  onToggleLayout={() =>
                    setCodePreviewLayoutMode((m) => (m === "split" ? "full" : "split"))
                  }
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

            {activeSplitPlugin &&
              !selectedDiffPath &&
              !selectedCanvasWfId &&
              !(activeSplitDocId && splitDocs.length > 0) &&
              !previewFileTarget && (
                <PluginSplitPaneHost
                  plugin={activeSplitPlugin}
                  layoutMode={pluginSplitLayoutMode}
                  aiTurning={turning}
                  isClosing={splitAnimPhase === "closing"}
                  onToggleLayout={() =>
                    setPluginSplitLayoutMode((m) => (m === "split" ? "full" : "split"))
                  }
                  onClose={() =>
                    requestCloseSplitPane(
                      () => closePluginSplitPane(true),
                      pluginSplitLayoutMode === "full"
                    )
                  }
                  onOpenFloating={() => {
                    const targetPlugin = activeSplitPlugin;
                    closePluginSplitPane();
                    openPluginFloatingWindow(targetPlugin);
                  }}
                  onRequestMinWidth={onRequestPluginSplitMinWidth}
                  onShowToast={showToast}
                />
              )}

            {bgTaskSplitOpen &&
              !selectedDiffPath &&
              !selectedCanvasWfId &&
              !(activeSplitDocId && splitDocs.length > 0) &&
              !previewFileTarget &&
              !activeSplitPlugin &&
              !sideQuestionOpen && (
                <BackgroundTaskSplitPane
                  tasks={commandBgTasks}
                  activeTaskId={selectedBgTaskId}
                  layoutMode={bgTaskLayoutMode}
                  activeConsoleTab={bgSplitTab}
                  onChangeConsoleTab={setBgSplitTab}
                  showSwarmTabs={hasSwarmBoardContext}
                  isSwarmMode={isSwarmBoardProfile}
                  replayHistoricalBoard={replayHistoricalBoard}
                  onOpenHistoricalReplay={() => {
                    setReplayHistoricalBoard(true);
                    setBgSplitTab("graph");
                  }}
                  onExitHistoricalReplay={() => {
                    setReplayHistoricalBoard(false);
                    setBgSplitTab("overview");
                  }}
                  swarmScopeId={activeSwarmScopeId}
                  swarmBoards={swarmBoards}
                  swarmParentSessionId={activeThreadId}
                  swarmProfileId={orchProfileId}
                  activeOrchProfile={activeOrchProfile}
                  delegations={activeThreadDelegations}
                  swarmProjectId={activeProject?.id || null}
                  swarmCwd={effectiveWorktreePath || activeProject?.path || null}
                  onSelectSwarmScope={(nextScope) => {
                    setActiveSwarmScopeId(nextScope);
                    void refreshSwarmBoards();
                  }}
                  onOpenSwarmSubSession={(subSid) => {
                    if (!subSid) return;
                    setBgTaskSplitOpen(false);
                    openSubSession(activeThreadId, subSid);
                  }}
                  onSelectTask={setSelectedBgTaskId}
                  onStopTask={onStopBgTask}
                  onRemoveTask={onRemoveBgTask}
                  onClearFinished={() => onClearFinishedBgTasks()}
                  onTaskSnapshot={onBgTaskUpdate}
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

            {sideQuestionOpen &&
              !selectedDiffPath &&
              !selectedCanvasWfId &&
              !(activeSplitDocId && splitDocs.length > 0) &&
              !previewFileTarget &&
              !activeSplitPlugin && (
                <SideQuestionPane
                  parentThreadId={activeThreadId}
                  parentThreadTitle={parentThreadTitle}
                  activeProject={activeProject}
                  defaultProviderId={sideQuestionDefaultProviderId}
                  providers={sideQuestionProviders}
                  pendingQuote={sideQuestionPendingQuote}
                  onClearPendingQuote={onClearSideQuestionQuote}
                  layoutMode={sideQuestionLayoutMode}
                  onToggleLayout={() =>
                    setSideQuestionLayoutMode((m) => (m === "split" ? "full" : "split"))
                  }
                  onClose={onCloseSideQuestion}
                  onQuoteToMain={onQuoteSideQuestionToMain}
                  showToast={showToast}
                />
              )}
          </div>
        </div>
      )}
    </>
  );
};
