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
  Undo2,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import type { NodeKind, StepRecord } from "../types";
import { StudioCopilotFloat } from "./StudioCopilotFloat";
import { WorkflowNodeCard, type WorkflowFlowNodeData } from "./WorkflowNodeCard";

const nodeTypes = {
  workflowNode: WorkflowNodeCard,
};

const CanvasInner: React.FC = () => {
  const reactFlow = useReactFlow();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [showMiniMap, setShowMiniMap] = useState(false);
  const [nodeDims, setNodeDims] = useState<Record<string, { width: number; height: number }>>({});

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

  const rfNodes: Node<WorkflowFlowNodeData>[] = useMemo(() => {
    if (!activeGraph) return [];
    return activeGraph.nodes.map((node, idx) => {
      const pos = activeGraph.ui?.positions?.[node.id] || {
        x: 60 + (idx % 4) * 310,
        y: 120 + Math.floor(idx / 4) * 200,
      };
      const step = stepMap.get(node.id);
      const liveSid = activeRun ? liveNodeSessions[`${activeRun.run_id}:${node.id}`] : undefined;
      const dims = nodeDims[node.id];
      return {
        id: node.id,
        type: "workflowNode",
        position: pos,
        initialWidth: dims?.width ?? 244,
        initialHeight: dims?.height ?? 116,
        measured: dims ? { width: dims.width, height: dims.height } : undefined,
        selected: selectedNodeId === node.id,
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

  const rfEdges: Edge[] = useMemo(() => {
    if (!activeGraph) return [];
    return activeGraph.edges.map((e) => {
      const isRework = e.kind === "rework";
      const isData = e.kind === "data";
      const srcStep = stepMap.get(e.source);
      const dstStep = stepMap.get(e.target);
      const isFlowing =
        mode === "run" &&
        runMatchesGraph &&
        (dstStep?.status === "RUNNING" || (srcStep?.status === "SUCCEEDED" && dstStep?.status === "WAITING_HUMAN"));
      const stroke = isRework
        ? "var(--amber)"
        : isData
        ? "var(--accent)"
        : selectedEdgeId === e.id
        ? "var(--accent)"
        : "var(--text-subtle)";

      return {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: isRework ? "rework" : e.source_handle || "out",
        targetHandle: e.target_handle || "in",
        type: "smoothstep",
        animated: isRework || isFlowing,
        selected: selectedEdgeId === e.id,
        label: e.label || (isData && e.source_port ? e.source_port : undefined),
        labelStyle: { fill: isRework ? "var(--amber)" : "var(--text-muted)", fontSize: 11, fontWeight: 500 },
        labelBgStyle: { fill: "var(--bg-panel)", fillOpacity: 0.92 },
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 4,
        style: {
          stroke,
          strokeWidth: selectedEdgeId === e.id ? 2.5 : isRework ? 2 : 1.75,
          strokeDasharray: isRework ? "6 4" : undefined,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: stroke,
          width: 16,
          height: 16,
        },
      };
    });
  }, [activeGraph, mode, runMatchesGraph, selectedEdgeId, stepMap]);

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
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
      }}
      onDrop={handleDrop}
    >
      <div className="canvas-flow-host">

      {/* Floating Bottom-Center Canvas Dock (Figma-style) */}
      {mode === "build" && activeGraph?.editable && (
        <div className="canvas-float-dock">
          <button type="button" className="btn btn-xs btn-icon btn-ghost" title="撤销" disabled={!past.length} onClick={undo}>
            <Undo2 size={13} />
          </button>
          <button type="button" className="btn btn-xs btn-icon btn-ghost" title="重做" disabled={!future.length} onClick={redo}>
            <Redo2 size={13} />
          </button>
          <button type="button" className="btn btn-xs btn-icon btn-ghost" title="自动整理布局" onClick={autoLayout}>
            <LayoutGrid size={13} />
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

        </div>
      )}
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        onNodesChange={handleNodesChange}
        onConnect={handleConnect}
        onNodeClick={(_, n) => selectNode(n.id)}
        onEdgeClick={(_, e) => selectEdge(e.id)}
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
