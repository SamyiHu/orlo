import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectPopover } from "./SelectPopover";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
  ReactFlowProvider,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  GitCommitHorizontal,
  LayoutGrid,
  Map as MapIcon,
  Redo2,
  RotateCcw,
  Spline,
  Tag,
  Undo2,
  Waypoints,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import type { NodeKind, StepRecord } from "../types";
import { loadUiPrefs, saveUiPrefs, subscribeUiPrefs, type CanvasEdgeStyle } from "../utils/uiPrefs";
import { StudioCopilotFloat } from "./StudioCopilotFloat";
import { WorkflowNodeCard, type WorkflowFlowNodeData } from "./WorkflowNodeCard";
import { SmartWorkflowEdge, type SmartWorkflowEdgeData } from "./SmartWorkflowEdge";
import { computeSmartEdgeRoutes, type NodeBox } from "../utils/smartEdgeRouter";

const nodeTypes = {
  workflowNode: WorkflowNodeCard,
};

const edgeTypes = {
  smart: SmartWorkflowEdge,
};

const CanvasInner: React.FC = () => {
  const reactFlow = useReactFlow();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [showMiniMap, setShowMiniMap] = useState(false);
  const [showAllEdgeLabels, setShowAllEdgeLabels] = useState(true);
  const [edgeStyle, setEdgeStyle] = useState<CanvasEdgeStyle>(() => loadUiPrefs().canvasEdgeStyle || "ortho");
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [nodeDims, setNodeDims] = useState<Record<string, { width: number; height: number }>>({});

  useEffect(() => {
    return subscribeUiPrefs((next) => {
      setEdgeStyle(next.canvasEdgeStyle || "ortho");
    });
  }, []);

  const handleEdgeStyleChange = useCallback((nextStyle: CanvasEdgeStyle) => {
    setEdgeStyle(nextStyle);
    saveUiPrefs({ canvasEdgeStyle: nextStyle });
  }, []);

  const activeGraph = useGraphStore((s) => s.activeGraph);
  const validation = useGraphStore((s) => s.validation);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);
  const selectedEdgeId = useGraphStore((s) => s.selectedEdgeId);
  const mode = useGraphStore((s) => s.mode);
  const edgeDrawKind = useGraphStore((s) => s.edgeDrawKind);
  const past = useGraphStore((s) => s.past);
  const future = useGraphStore((s) => s.future);

  const setEdgeDrawKind = useGraphStore((s) => s.setEdgeDrawKind);
  const selectNode = useGraphStore((s) => s.selectNode);
  const selectEdge = useGraphStore((s) => s.selectEdge);
  const addNode = useGraphStore((s) => s.addNode);
  const setNodePositions = useGraphStore((s) => s.setNodePositions);
  const connectEdge = useGraphStore((s) => s.connectEdge);
  const deleteEdge = useGraphStore((s) => s.deleteEdge);
  const autoLayout = useGraphStore((s) => s.autoLayout);
  const undo = useGraphStore((s) => s.undo);
  const redo = useGraphStore((s) => s.redo);
  const setAllNodesProvider = useGraphStore((s) => s.setAllNodesProvider);
  const recentlyPatchedNodeIds = useGraphStore((s) => s.recentlyPatchedNodeIds);
  const setCommandBarOpen = useGraphStore((s) => s.setCommandBarOpen);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandBarOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setCommandBarOpen]);

  const overview = useRunStore((s) => s.overview);
  const activeRun = useRunStore((s) => s.activeRun);
  const liveNodeSessions = useRunStore((s) => s.liveNodeSessions);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);

  const runMatchesGraph = Boolean(activeRun && activeGraph && activeRun.workflow_id === activeGraph.id);

  const stepMap = useMemo(() => {
    const map = new Map<string, StepRecord>();
    if (runMatchesGraph && activeRun) {
      for (const st of activeRun.steps) map.set(st.step_id, st);
    }
    return map;
  }, [activeRun, runMatchesGraph]);

  const errorCountByNode = useMemo(() => {
    const map = new Map<string, number>();
    for (const issue of validation?.issues || []) {
      if (issue.severity === "error" && issue.node_id) {
        map.set(issue.node_id, (map.get(issue.node_id) || 0) + 1);
      }
    }
    return map;
  }, [validation]);

  const handleOpenAcp = useCallback(
    (nodeId: string, providerId: string, sessionId?: string, titleOverride?: string) => {
      if (!activeRun) return;
      const nodeName = activeGraph?.nodes.find((n) => n.id === nodeId)?.name || nodeId;
      openWindow({
        id: `acp:${activeRun.run_id}:${sessionId || nodeId}`,
        kind: "acp",
        title: titleOverride || `ACP 监督 · ${nodeName}`,
        runId: activeRun.run_id,
        stepId: nodeId,
        providerId,
        sessionId,
      });
    },
    [activeGraph, activeRun, openWindow]
  );

  const handleOpenGate = useCallback(
    (nodeId: string) => {
      if (!activeRun) return;
      const nodeName = activeGraph?.nodes.find((n) => n.id === nodeId)?.name || nodeId;
      openWindow({
        id: `gate:${activeRun.run_id}:${nodeId}`,
        kind: "gate",
        title: `人工审核门 · ${nodeName}`,
        runId: activeRun.run_id,
        stepId: nodeId,
      });
    },
    [activeGraph, activeRun, openWindow]
  );

  const focusNodeId = hoveredNodeId || selectedNodeId;
  const focusEdgeId = hoveredEdgeId || selectedEdgeId;

  const connectedNodeIds = useMemo(() => {
    if (!activeGraph || (!focusNodeId && !focusEdgeId)) return null;
    const set = new Set<string>();
    if (focusNodeId) {
      set.add(focusNodeId);
      for (const e of activeGraph.edges) {
        if (e.source === focusNodeId) set.add(e.target);
        if (e.target === focusNodeId) set.add(e.source);
      }
    }
    if (focusEdgeId) {
      const ed = activeGraph.edges.find((x) => x.id === focusEdgeId);
      if (ed) {
        set.add(ed.source);
        set.add(ed.target);
      }
    }
    return set;
  }, [activeGraph, focusNodeId, focusEdgeId]);

  const rfNodes: Node<WorkflowFlowNodeData>[] = useMemo(() => {
    if (!activeGraph) return [];
    return activeGraph.nodes.map((node, idx) => {
      const pos = activeGraph.ui?.positions?.[node.id] || {
        x: 60 + (idx % 4) * 370,
        y: 120 + Math.floor(idx / 4) * 215,
      };
      const step = stepMap.get(node.id);
      const liveSid = activeRun ? liveNodeSessions[`${activeRun.run_id}:${node.id}`] : undefined;
      const dims = nodeDims[node.id];
      const dimmed = Boolean(connectedNodeIds && !connectedNodeIds.has(node.id));
      return {
        id: node.id,
        type: "workflowNode",
        position: pos,
        initialWidth: dims?.width ?? 252,
        initialHeight: dims?.height ?? 120,
        measured: dims ? { width: dims.width, height: dims.height } : undefined,
        selected: selectedNodeId === node.id,
        className: dimmed ? "wf-node-dimmed" : undefined,
        data: {
          node,
          step,
          errorCount: errorCountByNode.get(node.id) || 0,
          liveSessionId: liveSid,
          isRunMode: mode === "run" && runMatchesGraph,
          recentlyPatched: recentlyPatchedNodeIds.includes(node.id),
          onOpenAcp: handleOpenAcp,
          onOpenGate: handleOpenGate,
        },
      };
    });
  }, [
    activeGraph,
    activeRun,
    connectedNodeIds,
    errorCountByNode,
    handleOpenAcp,
    handleOpenGate,
    liveNodeSessions,
    mode,
    nodeDims,
    recentlyPatchedNodeIds,
    runMatchesGraph,
    selectedNodeId,
    stepMap,
  ]);

  const smartRoutePlans = useMemo(() => {
    if (!activeGraph) return {};
    const boxes: NodeBox[] = activeGraph.nodes.map((n, idx) => {
      const pos = activeGraph.ui?.positions?.[n.id] || {
        x: 60 + (idx % 4) * 370,
        y: 120 + Math.floor(idx / 4) * 215,
      };
      const d = nodeDims[n.id];
      return {
        id: n.id,
        x: pos.x,
        y: pos.y,
        width: d?.width ?? 252,
        height: d?.height ?? 120,
      };
    });
    return computeSmartEdgeRoutes(
      boxes,
      activeGraph.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        kind: e.kind,
        label: e.label || (e.kind === "data" && e.source_port ? e.source_port : undefined),
        sourceHandle: e.kind === "rework" ? "rework" : e.source_handle || "out",
        targetHandle: e.target_handle || "in",
      })),
      edgeStyle
    );
  }, [activeGraph, edgeStyle, nodeDims]);

  const rfEdges: Edge<SmartWorkflowEdgeData>[] = useMemo(() => {
    if (!activeGraph) return [];
    const hasFocus = Boolean(focusNodeId || focusEdgeId);
    return activeGraph.edges.map((e) => {
      const isRework = e.kind === "rework";
      const isData = e.kind === "data";
      const srcStep = stepMap.get(e.source);
      const dstStep = stepMap.get(e.target);
      const isFlowing =
        mode === "run" &&
        runMatchesGraph &&
        (dstStep?.status === "RUNNING" || (srcStep?.status === "SUCCEEDED" && dstStep?.status === "WAITING_HUMAN"));
      const isHighlighted =
        selectedEdgeId === e.id ||
        hoveredEdgeId === e.id ||
        (Boolean(focusNodeId) && (e.source === focusNodeId || e.target === focusNodeId));
      const emphasis: "normal" | "highlighted" | "dimmed" = !hasFocus
        ? "normal"
        : isHighlighted
          ? "highlighted"
          : "dimmed";
      const stroke = isRework
        ? "var(--amber)"
        : isData
          ? "var(--accent)"
          : isHighlighted
            ? "var(--accent)"
            : "var(--text-subtle)";

      return {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: isRework ? "rework" : e.source_handle || "out",
        targetHandle: e.target_handle || "in",
        type: "smart",
        animated: isFlowing,
        selected: selectedEdgeId === e.id,
        zIndex: isHighlighted ? 20 : isRework ? 10 : 1,
        data: {
          plan: smartRoutePlans[e.id],
          edgeStyle,
          label: e.label || (isData && e.source_port ? e.source_port : undefined),
          isRework,
          isData,
          isFlowing,
          emphasis,
          showLabel: showAllEdgeLabels,
        },
        style: {
          stroke,
          strokeWidth: isHighlighted ? 2.2 : isRework ? 1.8 : isData ? 1.8 : 1.6,
          strokeDasharray: isRework ? "5 4" : undefined,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: stroke,
          width: 13,
          height: 13,
        },
      };
    });
  }, [
    activeGraph,
    edgeStyle,
    focusEdgeId,
    focusNodeId,
    hoveredEdgeId,
    mode,
    runMatchesGraph,
    selectedEdgeId,
    showAllEdgeLabels,
    smartRoutePlans,
    stepMap,
  ]);

  const handleNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const posUpdates: Record<string, { x: number; y: number }> = {};
      const dimUpdates: Record<string, { width: number; height: number }> = {};
      for (const ch of changes) {
        if (ch.type === "position" && ch.position) {
          posUpdates[ch.id] = ch.position;
        } else if (ch.type === "dimensions" && ch.dimensions?.width && ch.dimensions?.height) {
          dimUpdates[ch.id] = { width: ch.dimensions.width, height: ch.dimensions.height };
        }
      }
      if (Object.keys(posUpdates).length > 0) {
        setNodePositions(posUpdates);
      }
      if (Object.keys(dimUpdates).length > 0) {
        setNodeDims((prev) => ({ ...prev, ...dimUpdates }));
      }
    },
    [setNodePositions]
  );

  const handleConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target) return;
      connectEdge({
        source: conn.source,
        target: conn.target,
        sourceHandle: conn.sourceHandle,
        targetHandle: conn.targetHandle,
      });
    },
    [connectEdge]
  );

  const handleDrop = useCallback(
    (ev: React.DragEvent) => {
      ev.preventDefault();
      const kind = ev.dataTransfer.getData("application/workflow-node-kind") as NodeKind;
      if (!kind || !activeGraph?.editable) return;
      const pos = reactFlow.screenToFlowPosition({ x: ev.clientX, y: ev.clientY });
      addNode(kind, { x: Math.round(pos.x - 120), y: Math.round(pos.y - 40) });
    },
    [activeGraph, addNode, reactFlow]
  );

  const providers = overview?.acp_providers || [];
  const hasAnyAiNode = Boolean(
    activeGraph?.nodes.some(
      (n) =>
        n.kind === "agent_skill" ||
        n.kind === "agent_router" ||
        n.kind === "foreach" ||
        n.config?.self_heal?.enabled ||
        n.config?.ai_prereview?.enabled
    )
  );

  return (
    <div
      ref={wrapperRef}
      className="canvas-wrap"
      data-edge-style={edgeStyle}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
      }}
      onDrop={handleDrop}
    >
      <div className="canvas-flow-host">

      {/* Floating Bottom-Center Canvas Dock (Figma-style) */}
      {activeGraph && (
        <div className="canvas-float-dock">
          {mode === "build" && activeGraph.editable && (
            <>
              <button type="button" className="btn btn-xs btn-icon btn-ghost" title="撤销" disabled={!past.length} onClick={undo}>
                <Undo2 size={13} />
              </button>
              <button type="button" className="btn btn-xs btn-icon btn-ghost" title="重做" disabled={!future.length} onClick={redo}>
                <Redo2 size={13} />
              </button>
              <button
                type="button"
                className="btn btn-xs btn-icon btn-ghost"
                title="自动整理布局（减少交叉并自适应居中）"
                onClick={() => {
                  autoLayout();
                  requestAnimationFrame(() => {
                    void reactFlow.fitView({ padding: 0.16, duration: 280 });
                  });
                }}
              >
                <LayoutGrid size={13} />
              </button>
            </>
          )}
          <button
            type="button"
            className={`btn btn-xs btn-icon ${showAllEdgeLabels ? "btn-tinted" : "btn-ghost"}`}
            data-testid="canvas-toggle-labels-btn"
            title={showAllEdgeLabels ? "连线标签：全部常显（点击切换为悬停时显示）" : "连线标签：仅悬停/选中显示（点击切换为全部常显）"}
            onClick={() => setShowAllEdgeLabels((v) => !v)}
          >
            <Tag size={13} />
          </button>
          <button
            type="button"
            className={`btn btn-xs btn-icon ${showMiniMap ? "btn-primary" : "btn-ghost"}`}
            title={showMiniMap ? "隐藏小地图" : "显示小地图"}
            onClick={() => setShowMiniMap((v) => !v)}
          >
            <MapIcon size={13} />
          </button>

          <span className="canvas-dock-sep" />

          <div className="seg-control" title="全画布连线风格" data-testid="canvas-edge-style-switch">
            <button
              type="button"
              className={`seg-btn ${edgeStyle === "ortho" ? "active" : ""}`}
              data-testid="canvas-edge-style-ortho"
              style={{ padding: "0 7px", fontSize: 11, whiteSpace: "nowrap" }}
              onClick={() => handleEdgeStyleChange("ortho")}
            >
              <Waypoints size={11} />
              <span>折线</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${edgeStyle === "bezier" ? "active" : ""}`}
              data-testid="canvas-edge-style-bezier"
              style={{ padding: "0 7px", fontSize: 11, whiteSpace: "nowrap" }}
              onClick={() => handleEdgeStyleChange("bezier")}
            >
              <Spline size={11} />
              <span>曲线</span>
            </button>
          </div>

          {mode === "build" && activeGraph.editable && (
            <>
              <span className="canvas-dock-sep" />

              <div className="seg-control" title="新建连线类型">
                <button
                  type="button"
                  className={`seg-btn ${edgeDrawKind === "control" || edgeDrawKind === "data" ? "active" : ""}`}
                  style={{ padding: "0 7px", fontSize: 11 }}
                  onClick={() => setEdgeDrawKind("control")}
                >
                  <GitCommitHorizontal size={11} />
                  <span>流转</span>
                </button>
                <button
                  type="button"
                  className={`seg-btn ${edgeDrawKind === "handoff" ? "active" : ""}`}
                  style={{ padding: "0 7px", fontSize: 11 }}
                  onClick={() => setEdgeDrawKind("handoff")}
                >
                  <span>移交</span>
                </button>
                <button
                  type="button"
                  className={`seg-btn ${edgeDrawKind === "spawn" ? "active" : ""}`}
                  style={{ padding: "0 7px", fontSize: 11 }}
                  onClick={() => setEdgeDrawKind("spawn")}
                >
                  <span>蔓延</span>
                </button>
                <button
                  type="button"
                  className={`seg-btn ${edgeDrawKind === "rework" ? "active" : ""}`}
                  style={{ padding: "0 7px", fontSize: 11 }}
                  onClick={() => setEdgeDrawKind("rework")}
                >
                  <RotateCcw size={11} />
                  <span>打回</span>
                </button>
              </div>

              {hasAnyAiNode && providers.length > 0 && (
                <>
                  <span className="canvas-dock-sep" />
                  <SelectPopover
                    size="xs"
                    mono
                    style={{ width: 114 }}
                    title="一键切换全图所有 AI 节点的执行引擎"
                    placeholder="全图 AI 引擎"
                    value=""
                    options={providers.map((p) => {
                      const pid = p.provider_id || p.id || "";
                      return {
                        value: pid,
                        label: pid,
                        statusDot: p.available ? "online" : "offline",
                        badge: p.available ? "就绪" : "未装",
                      };
                    })}
                    onChange={(val) => {
                      if (!val) return;
                      setAllNodesProvider(val);
                      showToast(`已将全图 AI 节点切换为 ${val}（请点击保存）`, "ok");
                    }}
                  />
                </>
              )}
            </>
          )}

        </div>
      )}
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={handleNodesChange}
        onConnect={handleConnect}
        onNodeClick={(_, n) => selectNode(n.id)}
        onEdgeClick={(_, e) => selectEdge(e.id)}
        onNodeMouseEnter={(_, n) => setHoveredNodeId(n.id)}
        onNodeMouseLeave={() => setHoveredNodeId(null)}
        onEdgeMouseEnter={(_, e) => setHoveredEdgeId(e.id)}
        onEdgeMouseLeave={() => setHoveredEdgeId(null)}
        onPaneClick={() => {
          selectNode(null);
          selectEdge(null);
        }}
        onEdgesDelete={(eds) => {
          if (activeGraph?.editable && mode === "build") {
            eds.forEach((e) => deleteEdge(e.id));
          }
        }}
        nodesConnectable={Boolean(activeGraph?.editable && mode === "build")}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        minZoom={0.25}
        maxZoom={1.7}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--grid-dot)" />
        <Controls showInteractive={false} />
        {showMiniMap && (
          <MiniMap
            pannable
            zoomable
            bgColor="var(--bg-elevated)"
            maskColor="rgba(59, 130, 246, 0.14)"
            nodeStrokeWidth={2}
            nodeColor={(n) => {
              const d = n.data as WorkflowFlowNodeData;
              if (d?.step?.status === "SUCCEEDED") return "#10b981";
              if (d?.step?.status === "WAITING_HUMAN") return "#f59e0b";
              if (d?.step?.status === "RUNNING") return "#3b82f6";
              if (d?.node?.kind === "agent_skill") return "#a78bfa";
              if (d?.node?.kind === "agent_router") return "#f472b6";
              if (d?.node?.kind === "foreach") return "#2dd4bf";
              return "#64748b";
            }}
          />
        )}
      </ReactFlow>
      <StudioCopilotFloat />
      </div>
    </div>
  );
};

export const StudioCanvas: React.FC = () => (
  <ReactFlowProvider>
    <CanvasInner />
  </ReactFlowProvider>
);
