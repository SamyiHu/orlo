import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  AlertTriangle,
  GitCommitHorizontal,
  LayoutGrid,
  Map as MapIcon,
  Redo2,
  RotateCcw,
  SlidersHorizontal,
  Spline,
  Tag,
  Undo2,
  Waypoints,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import type { GraphIR, GraphNode, NodeKind, StepRecord } from "../types";
import { hasBlockingOverlay, isEditableOrTerminalTarget } from "../utils/keyboard";
import { useI18n } from "../i18n";
import { isRecordingShortcut, matchesShortcut } from "../utils/shortcuts";
import { loadUiPrefs, saveUiPrefs, subscribeUiPrefs, type CanvasEdgeStyle } from "../utils/uiPrefs";
import { StudioCopilotFloat } from "./StudioCopilotFloat";
import { WorkflowNodeCard, type LiveNodeActivity, type WorkflowFlowNodeData } from "./WorkflowNodeCard";
import { SmartWorkflowEdge, type SmartWorkflowEdgeData } from "./SmartWorkflowEdge";
import { computeSmartEdgeRoutes, type NodeBox } from "../utils/smartEdgeRouter";

const nodeTypes = {
  workflowNode: WorkflowNodeCard,
};

const edgeTypes = {
  smart: SmartWorkflowEdge,
};

interface StudioCanvasProps {
  onAutoCollapsePalette?: () => void;
}

const CanvasInner: React.FC<StudioCanvasProps> = ({ onAutoCollapsePalette }) => {
  const reactFlow = useReactFlow();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const prevDockWidthRef = useRef<number>(0);
  const dockMorphTimerRef = useRef<number>(0);
  const dragStartGraphRef = useRef<GraphIR | null>(null);
  const copiedNodeRef = useRef<{ node: GraphNode; pos?: { x: number; y: number }; pasteCount: number } | null>(null);
  const [showMiniMap, setShowMiniMap] = useState(false);
  const [showAllEdgeLabels, setShowAllEdgeLabels] = useState(true);
  const [edgeStyle, setEdgeStyle] = useState<CanvasEdgeStyle>(() => loadUiPrefs().canvasEdgeStyle || "ortho");
  const [dockDensity, setDockDensity] = useState<"full" | "compact" | "minimal">("full");
  const [dockMoreOpen, setDockMoreOpen] = useState(false);
  const [zoomLod, setZoomLod] = useState<"detail" | "overview">("detail");
  const { pick } = useI18n();
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [nodeDims, setNodeDims] = useState<Record<string, { width: number; height: number }>>({});

  const syncZoomLod = useCallback((zoom: number) => {
    setZoomLod((prev) => {
      if (prev === "detail") return zoom < 0.62 ? "overview" : "detail";
      return zoom > 0.66 ? "detail" : "overview";
    });
  }, []);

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
  const deleteNode = useGraphStore((s) => s.deleteNode);
  const duplicateNode = useGraphStore((s) => s.duplicateNode);
  const pasteNodeSnapshot = useGraphStore((s) => s.pasteNodeSnapshot);
  const setNodePositions = useGraphStore((s) => s.setNodePositions);
  const recordDragHistory = useGraphStore((s) => s.recordDragHistory);
  const connectEdge = useGraphStore((s) => s.connectEdge);
  const deleteEdge = useGraphStore((s) => s.deleteEdge);
  const autoLayout = useGraphStore((s) => s.autoLayout);
  const undo = useGraphStore((s) => s.undo);
  const redo = useGraphStore((s) => s.redo);
  const saveCurrentGraph = useGraphStore((s) => s.saveCurrentGraph);
  const setAllNodesProvider = useGraphStore((s) => s.setAllNodesProvider);
  const recentlyPatchedNodeIds = useGraphStore((s) => s.recentlyPatchedNodeIds);
  const commandBarOpen = useGraphStore((s) => s.commandBarOpen);
  const setCommandBarOpen = useGraphStore((s) => s.setCommandBarOpen);
  const openStudioSubSession = useGraphStore((s) => s.openStudioSubSession);

  const overview = useRunStore((s) => s.overview);
  const activeRun = useRunStore((s) => s.activeRun);
  const liveNodeSessions = useRunStore((s) => s.liveNodeSessions);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);

  const runMatchesGraph = Boolean(activeRun && activeGraph && activeRun.workflow_id === activeGraph.id);
  const [liveNodeActivity, setLiveNodeActivity] = useState<Record<string, LiveNodeActivity>>({});

  // Auto-discover node subagent sessions for CLI-started or active runs
  useEffect(() => {
    if (mode !== "run" || !runMatchesGraph || !activeRun?.run_id) return;
    let cancelled = false;
    const syncRunSessions = () => {
      void api
        .listRunSessions(activeRun.run_id)
        .then((res) => {
          if (cancelled || !Array.isArray(res?.sessions)) return;
          const patch: Record<string, string> = {};
          let changed = false;
          const cur = useRunStore.getState().liveNodeSessions;
          for (const s of res.sessions) {
            if (s.step_id && s.step_id !== "__run_tracker__" && s.session_id) {
              const key = `${activeRun.run_id}:${s.step_id}`;
              if (cur[key] !== s.session_id) {
                patch[key] = s.session_id;
                changed = true;
              }
            }
          }
          if (changed) {
            useRunStore.setState((st) => ({
              liveNodeSessions: { ...st.liveNodeSessions, ...patch },
            }));
          }
        })
        .catch(() => {});
    };
    syncRunSessions();
    if (activeRun.status !== "RUNNING") {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(syncRunSessions, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeRun?.run_id, activeRun?.status, mode, runMatchesGraph]);

  // Subscribe lightweight live SSE progress for currently RUNNING AI node(s) so canvas cards never act as black boxes
  const runningSessionEntriesKey = useMemo(() => {
    if (mode !== "run" || !runMatchesGraph || !activeRun) return "";
    return activeRun.steps
      .filter((st) => st.status === "RUNNING")
      .map((st) => {
        const sid = liveNodeSessions[`${activeRun.run_id}:${st.step_id}`] || st.output?.session_id || "";
        return sid ? `${st.step_id}=${sid}` : "";
      })
      .filter(Boolean)
      .join("|");
  }, [activeRun, liveNodeSessions, mode, runMatchesGraph]);

  useEffect(() => {
    if (!runningSessionEntriesKey) {
      setLiveNodeActivity({});
      return;
    }
    const pairs = runningSessionEntriesKey
      .split("|")
      .map((item) => item.split("="))
      .filter((p): p is [string, string] => Boolean(p[0] && p[1]));
    const sources: EventSource[] = [];

    const summarizeToolTitle = (rawTitle: string | undefined, kind: string | undefined): string => {
      const clean = String(rawTitle || kind || "tool")
        .replace(/^File\s+/i, "读取 ")
        .replace(/^Run\s+/i, "执行 ")
        .trim();
      if (clean.length <= 34) return clean;
      const slashIdx = clean.lastIndexOf("/");
      if (slashIdx > 0 && clean.length - slashIdx <= 28) {
        return `读取 …${clean.slice(slashIdx)}`;
      }
      return `${clean.slice(0, 32)}…`;
    };

    for (const [stepId, sid] of pairs) {
      const es = new EventSource(
        appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(sid)}/stream`)
      );
      let toolCount = 0;
      let permMap = new Map<string, string>();
      let resolvedProvider = "";

      const commitActivity = (statusText: string) => {
        const pendingPerms = permMap.size;
        const firstPerm = permMap.values().next().value;
        const effText =
          pendingPerms > 0
            ? `待权限确认：${firstPerm || "越界或命令操作"}`
            : statusText;
        setLiveNodeActivity((prev) => ({
          ...prev,
          [stepId]: {
            statusText: effText,
            toolCount,
            pendingPerms,
            resolvedProvider: resolvedProvider || prev[stepId]?.resolvedProvider,
          },
        }));
      };

      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "snapshot") {
            const s = msg.session || msg;
            resolvedProvider = String(s.provider_id || "");
            const evs: any[] = Array.isArray(msg.events) ? msg.events : [];
            toolCount = evs.filter((e) => e.kind === "tool_call").length;
            permMap = new Map();
            for (const p of s.pending_permissions || msg.pending_permissions || []) {
              if (p?.request_id) {
                permMap.set(String(p.request_id), String(p.action_category || p.tool_title || "权限审批"));
              }
            }
            const lastTool = [...evs].reverse().find((e) => e.kind === "tool_call" || e.kind === "tool_call_update");
            commitActivity(
              lastTool
                ? summarizeToolTitle(lastTool.payload?.title, lastTool.payload?.kind)
                : "正在思考与扫描上下文…"
            );
            return;
          }
          if (msg.type === "delta" && msg.text) {
            commitActivity(msg.channel === "thought" ? "正在思考分析…" : "正在生成方案报告…");
            return;
          }
          if (msg.type === "permission_request" && msg.permission?.request_id) {
            permMap.set(
              String(msg.permission.request_id),
              String(msg.permission.action_category || msg.permission.tool_title || "权限审批")
            );
            commitActivity("待权限确认");
            return;
          }
          if (msg.type === "event" && msg.event) {
            const k = String(msg.event.kind || "");
            if (k === "tool_call") {
              toolCount += 1;
              commitActivity(summarizeToolTitle(msg.event.payload?.title, msg.event.payload?.kind));
            } else if (k === "tool_call_update" && msg.event.payload?.title) {
              commitActivity(summarizeToolTitle(msg.event.payload?.title, msg.event.payload?.kind));
            } else if (k === "permission_decision" && msg.event.payload?.request_id) {
              permMap.delete(String(msg.event.payload.request_id));
              commitActivity("已处理权限，继续执行…");
            }
          }
        } catch {
          // ignore malformed SSE chunk
        }
      };
      sources.push(es);
    }

    return () => {
      for (const s of sources) s.close();
    };
  }, [runningSessionEntriesKey]);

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
    (nodeId: string, providerId: string, sessionId?: string) => {
      if (!activeRun) return;
      selectNode(nodeId);
      openStudioSubSession({
        runId: activeRun.run_id,
        stepId: nodeId,
        sessionId: sessionId || undefined,
        providerId,
      });
    },
    [activeRun, openStudioSubSession, selectNode]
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
          liveActivity: liveNodeActivity[node.id],
          runParams: activeRun?.params,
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
    liveNodeActivity,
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

  const handleAutoLayoutFix = useCallback(() => {
    autoLayout();
    requestAnimationFrame(() => {
      void reactFlow.fitView({ padding: 0.16, duration: 280 });
    });
    showToast("已自动整理节点布局并消除连线遮挡", "ok");
  }, [autoLayout, reactFlow, showToast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || isRecordingShortcut()) return;
      const st = useGraphStore.getState();
      const isStudioContext =
        st.activeTab === "studio" ||
        Boolean(wrapperRef.current?.contains(document.activeElement));
      if (!isStudioContext) return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const kb = loadUiPrefs().keybindings;

      if (matchesShortcut(e, "studio.copilot", kb)) {
        e.preventDefault();
        setCommandBarOpen(!st.commandBarOpen);
        return;
      }
      if (matchesShortcut(e, "studio.save", kb)) {
        if (st.mode === "build" && st.activeGraph?.editable) {
          e.preventDefault();
          void saveCurrentGraph().then((res) => {
            if (res.ok) {
              useRunStore.getState().showToast("工作流已校验并保存", "ok");
              void useRunStore.getState().refreshOverview();
            } else {
              useRunStore.getState().showToast(res.error || "保存失败", "error");
            }
          });
        }
        return;
      }
      if (matchesShortcut(e, "studio.autoLayout", kb)) {
        if (st.mode === "build" && st.activeGraph) {
          e.preventDefault();
          handleAutoLayoutFix();
        }
        return;
      }
      if (matchesShortcut(e, "studio.fitView", kb)) {
        if (st.activeGraph) {
          e.preventDefault();
          void reactFlow.fitView({ padding: 0.16, duration: 240 });
          useRunStore.getState().showToast("已自适应居中画布视图", "info");
        }
        return;
      }

      if (isEditableOrTerminalTarget(e.target) || hasBlockingOverlay()) return;

      if (e.key === "Escape") {
        if (!st.commandBarOpen && !dockMoreOpen && (st.selectedNodeId || st.selectedEdgeId)) {
          e.preventDefault();
          selectNode(null);
          selectEdge(null);
        }
        return;
      }

      const canEdit = st.mode === "build" && Boolean(st.activeGraph?.editable);
      if (!canEdit || !st.activeGraph) return;

      if (!mod && !e.altKey && (e.key === "Delete" || e.key === "Backspace")) {
        if (st.selectedNodeId) {
          const node = st.activeGraph.nodes.find((n) => n.id === st.selectedNodeId);
          if (node) {
            e.preventDefault();
            deleteNode(node.id);
            useRunStore.getState().showToast(`已删除节点「${node.name || node.id}」`, "info", {
              actionLabel: "撤回",
              onAction: () => {
                useGraphStore.getState().undo();
                useRunStore.getState().showToast("已撤回画布修改", "ok");
              },
            });
          }
          return;
        }
        if (st.selectedEdgeId) {
          e.preventDefault();
          deleteEdge(st.selectedEdgeId);
          useRunStore.getState().showToast("已删除连线", "info", {
            actionLabel: "撤回",
            onAction: () => {
              useGraphStore.getState().undo();
              useRunStore.getState().showToast("已撤回画布修改", "ok");
            },
          });
          return;
        }
        return;
      }

      if (matchesShortcut(e, "studio.undo", kb)) {
        if (st.past.length > 0) {
          e.preventDefault();
          undo();
          useRunStore.getState().showToast("已撤回画布修改", "info");
        }
        return;
      }

      if (matchesShortcut(e, "studio.redo", kb)) {
        if (st.future.length > 0) {
          e.preventDefault();
          redo();
          useRunStore.getState().showToast("已重做画布修改", "info");
        }
        return;
      }

      if (matchesShortcut(e, "studio.duplicate", kb) && st.selectedNodeId) {
        e.preventDefault();
        const dup = duplicateNode(st.selectedNodeId);
        if (dup) {
          useRunStore.getState().showToast(`已克隆节点「${dup.name}」`, "ok", {
            actionLabel: "撤回",
            onAction: () => {
              useGraphStore.getState().undo();
              useRunStore.getState().showToast("已撤回节点克隆", "info");
            },
          });
        }
        return;
      }

      if (!mod || e.altKey) return;

      if ((key === "c" || key === "x") && !e.shiftKey && st.selectedNodeId) {
        const selText = window.getSelection?.()?.toString()?.trim();
        if (selText) return;
        const node = st.activeGraph.nodes.find((n) => n.id === st.selectedNodeId);
        if (!node) return;
        e.preventDefault();
        const pos = st.activeGraph.ui?.positions?.[node.id];
        copiedNodeRef.current = {
          node: JSON.parse(JSON.stringify(node)) as GraphNode,
          pos: pos ? { ...pos } : undefined,
          pasteCount: 0,
        };
        if (key === "c") {
          useRunStore.getState().showToast(`已复制节点「${node.name || node.id}」`, "info");
        } else {
          deleteNode(node.id);
          useRunStore.getState().showToast(`已剪切节点「${node.name || node.id}」`, "info", {
            actionLabel: "撤回",
            onAction: () => {
              useGraphStore.getState().undo();
              useRunStore.getState().showToast("已撤回节点剪切", "ok");
            },
          });
        }
        return;
      }

      if (key === "v" && !e.shiftKey && copiedNodeRef.current) {
        e.preventDefault();
        const clip = copiedNodeRef.current;
        clip.pasteCount += 1;
        const step = clip.pasteCount * 36;
        const pasted = pasteNodeSnapshot(clip.node, clip.pos, { dx: step, dy: step });
        if (pasted) {
          useRunStore.getState().showToast(`已粘贴节点「${pasted.name}」`, "ok", {
            actionLabel: "撤回",
            onAction: () => {
              useGraphStore.getState().undo();
              useRunStore.getState().showToast("已撤回节点粘贴", "info");
            },
          });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    deleteEdge,
    deleteNode,
    dockMoreOpen,
    duplicateNode,
    handleAutoLayoutFix,
    pasteNodeSnapshot,
    reactFlow,
    redo,
    saveCurrentGraph,
    selectEdge,
    selectNode,
    setCommandBarOpen,
    undo,
  ]);

  const collidingEdgeCount = useMemo(() => {
    return Object.values(smartRoutePlans).filter(
      (p) => p?.collidingNodeIds && p.collidingNodeIds.length > 0
    ).length;
  }, [smartRoutePlans]);

  const nodeById = useMemo(() => {
    const m = new Map<string, (typeof activeGraph extends null ? never : NonNullable<typeof activeGraph>["nodes"][number])>();
    for (const n of activeGraph?.nodes || []) m.set(n.id, n);
    return m;
  }, [activeGraph]);

  const rfEdges: Edge<SmartWorkflowEdgeData>[] = useMemo(() => {
    if (!activeGraph) return [];
    const hasFocus = Boolean(focusNodeId || focusEdgeId);
    const isRunActive = mode === "run" && runMatchesGraph && Boolean(activeRun);
    return activeGraph.edges.map((e) => {
      const isRework = e.kind === "rework";
      const isData = e.kind === "data";
      const plan = smartRoutePlans[e.id];
      const hasCollision = Boolean(plan?.collidingNodeIds && plan.collidingNodeIds.length > 0);
      const srcNode = nodeById.get(e.source);
      const srcStep = stepMap.get(e.source);
      const dstStep = stepMap.get(e.target);
      const isFlowing =
        isRunActive &&
        (dstStep?.status === "RUNNING" || (srcStep?.status === "SUCCEEDED" && dstStep?.status === "WAITING_HUMAN"));

      // C4: Run-mode execution path classification (traversed main trunk vs skipped/unmatched branches)
      let runEdgeState: "traversed" | "skipped" | "idle" = "idle";
      if (isRunActive) {
        const chosenBranch = srcStep?.output?.branch != null ? String(srcStep.output.branch) : "";
        const isBranchNode = srcNode?.kind === "condition" || srcNode?.kind === "agent_router";
        const isBranchMismatch =
          !isRework &&
          isBranchNode &&
          srcStep?.status === "SUCCEEDED" &&
          Boolean(chosenBranch) &&
          (e.source_handle || "out") !== chosenBranch;
        const isUnusedRework =
          isRework &&
          srcStep?.status === "SUCCEEDED" &&
          (srcStep.rework_count || 0) === 0;

        if (
          srcStep?.status === "SKIPPED" ||
          dstStep?.status === "SKIPPED" ||
          isBranchMismatch ||
          isUnusedRework
        ) {
          runEdgeState = "skipped";
        } else if (
          (!isRework &&
            srcStep?.status === "SUCCEEDED" &&
            dstStep &&
            dstStep.status !== "PENDING") ||
          (isRework && (srcStep?.rework_count || 0) > 0)
        ) {
          runEdgeState = "traversed";
        }
      }

      const isHighlighted =
        selectedEdgeId === e.id ||
        hoveredEdgeId === e.id ||
        (Boolean(focusNodeId) && (e.source === focusNodeId || e.target === focusNodeId));
      const emphasis: "normal" | "highlighted" | "dimmed" = hasFocus
        ? isHighlighted
          ? "highlighted"
          : "dimmed"
        : runEdgeState === "skipped"
          ? "dimmed"
          : "normal";
      const stroke = hasCollision
        ? "var(--danger)"
        : runEdgeState === "traversed"
          ? dstStep?.status === "SUCCEEDED"
            ? "var(--emerald)"
            : isRework
              ? "var(--amber)"
              : "var(--accent)"
          : isRework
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
        className:
          runEdgeState === "skipped"
            ? "wf-edge-skipped"
            : runEdgeState === "traversed"
              ? "wf-edge-traversed"
              : undefined,
        animated: isFlowing,
        selected: selectedEdgeId === e.id,
        zIndex: hasCollision ? 14 : isHighlighted ? 12 : runEdgeState === "traversed" ? 8 : isRework ? 4 : 1,
        data: {
          plan,
          edgeStyle,
          label: e.label || (isData && e.source_port ? e.source_port : undefined),
          isRework,
          isData,
          isFlowing,
          emphasis,
          showLabel: showAllEdgeLabels,
          collidingNodeNames: hasCollision
            ? (plan?.collidingNodeIds || []).map((nid) => nodeById.get(nid)?.name || nid)
            : undefined,
          onAutoLayoutFix: activeGraph.editable ? handleAutoLayoutFix : undefined,
        },
        style: {
          stroke,
          strokeWidth: hasCollision
            ? 2.4
            : isHighlighted
              ? 2.2
              : runEdgeState === "traversed"
                ? 2.2
                : runEdgeState === "skipped"
                  ? 1.35
                  : isRework
                    ? 1.8
                    : isData
                      ? 1.8
                      : 1.6,
          strokeDasharray: hasCollision ? "6 4" : isRework ? "5 4" : undefined,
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
    activeRun,
    edgeStyle,
    focusEdgeId,
    focusNodeId,
    handleAutoLayoutFix,
    hoveredEdgeId,
    mode,
    nodeById,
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
      onAutoCollapsePalette?.();
    },
    [activeGraph, addNode, onAutoCollapsePalette, reactFlow]
  );

  // Sync semantic zoom LOD after graph switches (fitView settles on next frames)
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      syncZoomLod(reactFlow.getZoom());
    });
    return () => cancelAnimationFrame(raf);
  }, [activeGraph?.id, reactFlow, syncZoomLod]);

  // Measure live available bottom-dock width & height so dock switches smoothly
  // between full (wide), compact (narrow), and minimal (dual panels) single-row modes.
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper || typeof ResizeObserver === "undefined") return;
    const studioBody = wrapper.closest(".studio-body") as HTMLElement | null;
    const target = studioBody || wrapper;
    let rafId = 0;

    const measureLayout = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const bodyW = target.getBoundingClientRect().width;
        const leftRail = studioBody?.querySelector<HTMLElement>(".left-rail");
        const inspector = studioBody?.querySelector<HTMLElement>(".inspector");
        const copilotCard = studioBody?.querySelector<HTMLElement>(".copilot-float-card");
        const leftReserve = leftRail ? leftRail.getBoundingClientRect().width + 26 : 16;
        const inspectorReserve = inspector ? inspector.getBoundingClientRect().width + 30 : 16;
        const isNarrowTier = studioBody?.getAttribute("data-studio-tier") === "narrow";
        const copilotLifted = Boolean(copilotCard && (isNarrowTier || leftRail || inspector));
        // Account for open Copilot float card when it sits on the bottom row so the dock auto-compacts cleanly
        const fabReserve =
          copilotCard && !copilotLifted
            ? Math.ceil(copilotCard.getBoundingClientRect().width) + 28
            : leftRail && inspector
              ? 12
              : isNarrowTier
                ? 54
                : leftRail || inspector
                  ? 112
                  : 160;
        const budget = Math.max(160, Math.floor(bodyW - leftReserve - inspectorReserve - fabReserve));

        setDockDensity((prev) => {
          // Small hysteresis band prevents rapid oscillation near thresholds
          if (prev === "full") {
            if (budget < 310) return "minimal";
            if (budget < 560) return "compact";
            return "full";
          }
          if (prev === "compact") {
            if (budget >= 580) return "full";
            if (budget < 300) return "minimal";
            return "compact";
          }
          // minimal
          if (budget >= 580) return "full";
          if (budget >= 325) return "compact";
          return "minimal";
        });

        const dock = dockRef.current;
        if (dock) {
          const rect = dock.getBoundingClientRect();
          const h = Math.ceil(rect.height);
          if (h > 0) wrapper.style.setProperty("--canvas-dock-h", `${h}px`);
          if (!dock.classList.contains("is-morphing") && rect.width > 0) {
            prevDockWidthRef.current = Math.ceil(rect.width);
          }
        }
      });
    };

    measureLayout();
    const ro = new ResizeObserver(measureLayout);
    ro.observe(target);
    if (dockRef.current) ro.observe(dockRef.current);

    let mo: MutationObserver | null = null;
    if (studioBody && typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(measureLayout);
      mo.observe(studioBody, { childList: true, attributes: true, attributeFilter: ["data-studio-tier"] });
    }

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      mo?.disconnect();
    };
  }, [activeGraph?.id, mode, showMiniMap, commandBarOpen]);

  useEffect(() => {
    if (dockDensity === "full" && dockMoreOpen) setDockMoreOpen(false);
  }, [dockDensity, dockMoreOpen]);

  // FLIP rightward non-linear spring width morph when dock expands/collapses between density tiers
  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    const fromW = prevDockWidthRef.current;

    // Clear any in-flight inline width to measure the new natural target width
    window.clearTimeout(dockMorphTimerRef.current);
    dock.classList.remove("is-morphing", "is-morph-expand-right", "is-morph-collapse-left");
    dock.style.transition = "";
    dock.style.width = "";
    dock.style.overflow = "";

    const toW = Math.ceil(dock.getBoundingClientRect().width);
    if (toW <= 0) return;

    const reducedMotion =
      document.documentElement.getAttribute("data-reduce-motion") === "1" ||
      (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

    if (!fromW || Math.abs(toW - fromW) < 8 || reducedMotion) {
      prevDockWidthRef.current = toW;
      return;
    }

    const expanding = toW > fromW;
    dock.style.transition = "none";
    dock.style.width = `${fromW}px`;
    dock.style.overflow = "hidden";
    dock.classList.add("is-morphing", expanding ? "is-morph-expand-right" : "is-morph-collapse-left");
    // Force layout flush so the transition starts cleanly from `fromW`
    void dock.offsetWidth;

    dock.style.transition = expanding
      ? "width 420ms var(--ease-snap, cubic-bezier(0.16, 1, 0.3, 1)), left 240ms var(--ease-out-quint)"
      : "width 280ms var(--ease-out-quint, cubic-bezier(0.22, 1, 0.36, 1)), left 240ms var(--ease-out-quint)";
    dock.style.width = `${toW}px`;

    const finish = () => {
      window.clearTimeout(dockMorphTimerRef.current);
      dock.removeEventListener("transitionend", onEnd);
      dock.classList.remove("is-morphing", "is-morph-expand-right", "is-morph-collapse-left");
      dock.style.transition = "";
      dock.style.width = "";
      dock.style.overflow = "";
      prevDockWidthRef.current = Math.ceil(dock.getBoundingClientRect().width) || toW;
    };

    const onEnd = (ev: TransitionEvent) => {
      if (ev.target === dock && ev.propertyName === "width") finish();
    };
    dock.addEventListener("transitionend", onEnd);
    dockMorphTimerRef.current = window.setTimeout(finish, expanding ? 460 : 320);

    return () => {
      window.clearTimeout(dockMorphTimerRef.current);
      dock.removeEventListener("transitionend", onEnd);
    };
  }, [dockDensity]);

  useEffect(() => {
    if (!dockMoreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".sp-popover")) return;
      if (moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setDockMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover")) return;
        setDockMoreOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dockMoreOpen]);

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
  const activeEdgeDrawValue =
    edgeDrawKind === "data" ? "control" : edgeDrawKind;
  const edgeKindOptions = useMemo(
    () => [
      { value: "control", label: pick("流转", "Flow"), description: pick("顺序控制/数据连线", "Sequential control/data edge") },
      { value: "handoff", label: pick("移交", "Handoff"), description: pick("跨角色交接连线", "Cross-role handoff edge") },
      { value: "spawn", label: pick("蔓延", "Fan-out"), description: pick("并行子任务派发连线", "Parallel subtask spawn edge") },
      { value: "rework", label: pick("打回", "Rework"), description: pick("审核不通过打回重做", "Review rejection rework loop") },
    ],
    [pick]
  );
  const providerSelectOptions = useMemo(
    () =>
      providers.map((p) => {
        const pid = p.provider_id || p.id || "";
        return {
          value: pid,
          label: pid,
          statusDot: (p.available ? "online" : "offline") as "online" | "offline",
          badge: p.available ? pick("就绪", "Ready") : pick("未装", "Missing"),
        };
      }),
    [providers, pick]
  );

  return (
    <div
      ref={wrapperRef}
      tabIndex={-1}
      className="canvas-wrap"
      data-edge-style={edgeStyle}
      data-dock-density={dockDensity}
      data-zoom-lod={zoomLod}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
      }}
      onDrop={handleDrop}
    >
      <div className="canvas-flow-host">

      {/* Edge-through-node collision alert pill (only shown when an edge physically cuts across a node card) */}
      {activeGraph && collidingEdgeCount > 0 && (
        <div className="canvas-collision-banner" role="alert" data-testid="canvas-collision-banner">
          <AlertTriangle size={13} />
          <span>{collidingEdgeCount} 条连线穿过节点卡片</span>
          {activeGraph.editable && (
            <button
              type="button"
              className="btn btn-xs canvas-collision-fix-btn"
              onClick={handleAutoLayoutFix}
            >
              一键整理
            </button>
          )}
        </div>
      )}

      {/* Floating Bottom-Left Responsive Canvas Dock (Full on wide screens, Compact/Minimal when space is tight) */}
      {activeGraph && (
        <div
          ref={dockRef}
          className={`canvas-float-dock is-${dockDensity}`}
          data-dock-density={dockDensity}
        >
          {dockDensity === "full" ? (
            <>
              {mode === "build" && activeGraph.editable && (
                <>
                  <button type="button" className="btn btn-xs btn-icon btn-ghost" title="撤销 (Ctrl+Z)" disabled={!past.length} onClick={undo}>
                    <Undo2 size={13} />
                  </button>
                  <button type="button" className="btn btn-xs btn-icon btn-ghost" title="重做 (Ctrl+Y / Ctrl+Shift+Z)" disabled={!future.length} onClick={redo}>
                    <Redo2 size={13} />
                  </button>
                  <button
                    type="button"
                    className={`btn btn-xs btn-icon ${collidingEdgeCount > 0 ? "btn-danger-tinted" : "btn-ghost"}`}
                    title="自动整理布局 (Ctrl+Shift+L)"
                    onClick={handleAutoLayoutFix}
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

              <div className="seg-control" title={pick("全画布连线风格", "Canvas edge style")} data-testid="canvas-edge-style-switch">
                <button
                  type="button"
                  className={`seg-btn ${edgeStyle === "ortho" ? "active" : ""}`}
                  data-testid="canvas-edge-style-ortho"
                  onClick={() => handleEdgeStyleChange("ortho")}
                >
                  <Waypoints size={11} />
                  <span>{pick("折线", "Ortho")}</span>
                </button>
                <button
                  type="button"
                  className={`seg-btn ${edgeStyle === "bezier" ? "active" : ""}`}
                  data-testid="canvas-edge-style-bezier"
                  onClick={() => handleEdgeStyleChange("bezier")}
                >
                  <Spline size={11} />
                  <span>{pick("曲线", "Bezier")}</span>
                </button>
              </div>

              {mode === "build" && activeGraph.editable && (
                <>
                  <span className="canvas-dock-sep" />

                  <div className="seg-control" title={pick("新建连线类型", "New edge type")} data-testid="canvas-edge-kind-switch">
                    <button
                      type="button"
                      className={`seg-btn ${activeEdgeDrawValue === "control" ? "active" : ""}`}
                      onClick={() => setEdgeDrawKind("control")}
                    >
                      <GitCommitHorizontal size={11} />
                      <span>{pick("流转", "Flow")}</span>
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${activeEdgeDrawValue === "handoff" ? "active" : ""}`}
                      onClick={() => setEdgeDrawKind("handoff")}
                    >
                      <span>{pick("移交", "Handoff")}</span>
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${activeEdgeDrawValue === "spawn" ? "active" : ""}`}
                      onClick={() => setEdgeDrawKind("spawn")}
                    >
                      <span>{pick("蔓延", "Fan-out")}</span>
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${activeEdgeDrawValue === "rework" ? "active" : ""}`}
                      onClick={() => setEdgeDrawKind("rework")}
                    >
                      <RotateCcw size={11} />
                      <span>{pick("打回", "Rework")}</span>
                    </button>
                  </div>

                  {hasAnyAiNode && providers.length > 0 && (
                    <>
                      <span className="canvas-dock-sep" />
                      <SelectPopover
                        size="xs"
                        mono
                        style={{ width: 96 }}
                        title={pick("一键切换全图所有 AI 节点的执行引擎", "Switch AI engine for all AI nodes")}
                        placeholder={pick("AI 引擎", "AI Engine")}
                        value=""
                        options={providerSelectOptions}
                        onChange={(val) => {
                          if (!val) return;
                          setAllNodesProvider(val);
                          showToast(
                            pick(`已将全图 AI 节点切换为 ${val}（请点击保存）`, `Switched all AI nodes to ${val} (save to apply)`),
                            "ok"
                          );
                        }}
                      />
                    </>
                  )}
                </>
              )}
            </>
          ) : (
            /* Compact / Minimal single-row dock when available horizontal space is tight */
            <>
              {mode === "build" && activeGraph.editable && (
                <>
                  {dockDensity === "compact" && (
                    <>
                      <button type="button" className="btn btn-xs btn-icon btn-ghost" title="撤销 (Ctrl+Z)" disabled={!past.length} onClick={undo}>
                        <Undo2 size={13} />
                      </button>
                      <button type="button" className="btn btn-xs btn-icon btn-ghost" title="重做 (Ctrl+Y / Ctrl+Shift+Z)" disabled={!future.length} onClick={redo}>
                        <Redo2 size={13} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className={`btn btn-xs btn-icon ${collidingEdgeCount > 0 ? "btn-danger-tinted" : "btn-ghost"}`}
                    title="自动整理布局 (Ctrl+Shift+L)"
                    onClick={handleAutoLayoutFix}
                  >
                    <LayoutGrid size={13} />
                  </button>
                  <span className="canvas-dock-sep" />
                </>
              )}

              <button
                type="button"
                className="btn btn-xs btn-ghost canvas-dock-compact-btn"
                data-testid="canvas-edge-style-switch"
                title={pick(`连线风格：当前为${edgeStyle === "ortho" ? "折线" : "曲线"}（点击一键切换）`, `Edge style: ${edgeStyle === "ortho" ? "Ortho" : "Bezier"} (click to toggle)`)}
                onClick={() => handleEdgeStyleChange(edgeStyle === "ortho" ? "bezier" : "ortho")}
              >
                {edgeStyle === "ortho" ? <Waypoints size={12} /> : <Spline size={12} />}
                {dockDensity === "compact" && <span>{edgeStyle === "ortho" ? pick("折线", "Ortho") : pick("曲线", "Bezier")}</span>}
              </button>

              {mode === "build" && activeGraph.editable && (
                <>
                  <span className="canvas-dock-sep" />
                  <SelectPopover
                    size="xs"
                    style={{ width: dockDensity === "compact" ? 76 : 68 }}
                    title="新建连线类型（流转 / 移交 / 蔓延 / 打回）"
                    value={activeEdgeDrawValue}
                    options={edgeKindOptions}
                    onChange={(val) => {
                      if (val === "control" || val === "handoff" || val === "spawn" || val === "rework") {
                        setEdgeDrawKind(val);
                      }
                    }}
                  />
                </>
              )}

              <span className="canvas-dock-sep" />

              <div ref={moreMenuRef} className="canvas-dock-more-wrap">
                <button
                  type="button"
                  className={`btn btn-xs btn-icon ${dockMoreOpen ? "btn-tinted" : "btn-ghost"}`}
                  data-testid="canvas-dock-more-btn"
                  title="更多画布视图与工具选项"
                  aria-expanded={dockMoreOpen}
                  onClick={() => setDockMoreOpen((v) => !v)}
                >
                  <SlidersHorizontal size={13} />
                </button>

                {dockMoreOpen && (
                  <div className="canvas-dock-more-popover" role="dialog" aria-label="画布工具选项">
                    {dockDensity === "minimal" && mode === "build" && activeGraph.editable && (
                      <div className="canvas-dock-more-row">
                        <span className="canvas-dock-more-label">编辑历史</span>
                        <div className="canvas-dock-more-actions">
                          <button type="button" className="btn btn-xs btn-ghost" disabled={!past.length} onClick={undo}>
                            <Undo2 size={12} />
                            <span>撤销</span>
                          </button>
                          <button type="button" className="btn btn-xs btn-ghost" disabled={!future.length} onClick={redo}>
                            <Redo2 size={12} />
                            <span>重做</span>
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="canvas-dock-more-row">
                      <span className="canvas-dock-more-label">连线风格</span>
                      <div className="seg-control">
                        <button
                          type="button"
                          className={`seg-btn ${edgeStyle === "ortho" ? "active" : ""}`}
                          data-testid="canvas-edge-style-ortho"
                          onClick={() => handleEdgeStyleChange("ortho")}
                        >
                          <Waypoints size={11} />
                          <span>折线</span>
                        </button>
                        <button
                          type="button"
                          className={`seg-btn ${edgeStyle === "bezier" ? "active" : ""}`}
                          data-testid="canvas-edge-style-bezier"
                          onClick={() => handleEdgeStyleChange("bezier")}
                        >
                          <Spline size={11} />
                          <span>曲线</span>
                        </button>
                      </div>
                    </div>
                    <div className="canvas-dock-more-row">
                      <span className="canvas-dock-more-label">连线标签常显</span>
                      <button
                        type="button"
                        className={`btn btn-xs ${showAllEdgeLabels ? "btn-tinted" : "btn-ghost"}`}
                        data-testid="canvas-toggle-labels-btn"
                        onClick={() => setShowAllEdgeLabels((v) => !v)}
                      >
                        <Tag size={12} />
                        <span>{showAllEdgeLabels ? "已开启" : "仅悬停"}</span>
                      </button>
                    </div>
                    <div className="canvas-dock-more-row">
                      <span className="canvas-dock-more-label">画布小地图</span>
                      <button
                        type="button"
                        className={`btn btn-xs ${showMiniMap ? "btn-primary" : "btn-ghost"}`}
                        onClick={() => setShowMiniMap((v) => !v)}
                      >
                        <MapIcon size={12} />
                        <span>{showMiniMap ? "显示中" : "已隐藏"}</span>
                      </button>
                    </div>
                    {mode === "build" && activeGraph.editable && hasAnyAiNode && providers.length > 0 && (
                      <div className="canvas-dock-more-row is-col">
                        <span className="canvas-dock-more-label">全图 AI 节点引擎</span>
                        <SelectPopover
                          size="xs"
                          mono
                          style={{ width: "100%" }}
                          title="一键切换全图所有 AI 节点的执行引擎"
                          placeholder="选择并批量替换引擎..."
                          value=""
                          options={providerSelectOptions}
                          onChange={(val) => {
                            if (!val) return;
                            setAllNodesProvider(val);
                            setDockMoreOpen(false);
                            showToast(`已将全图 AI 节点切换为 ${val}（请点击保存）`, "ok");
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        deleteKeyCode={null}
        onNodesChange={handleNodesChange}
        onNodeDragStart={() => {
          if (mode === "build" && activeGraph?.editable) {
            dragStartGraphRef.current = JSON.parse(JSON.stringify(activeGraph)) as GraphIR;
          }
        }}
        onNodeDragStop={() => {
          if (dragStartGraphRef.current) {
            recordDragHistory(dragStartGraphRef.current);
            dragStartGraphRef.current = null;
          }
        }}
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
        snapToGrid={Boolean(activeGraph?.editable && mode === "build")}
        snapGrid={[12, 12]}
        onInit={(inst) => syncZoomLod(inst.getViewport().zoom)}
        onMove={(_, viewport) => syncZoomLod(viewport.zoom)}
        onMoveEnd={(_, viewport) => syncZoomLod(viewport.zoom)}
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
            bgColor="var(--surface-popover, var(--bg-elevated))"
            maskColor="rgba(76, 139, 245, 0.18)"
            nodeStrokeColor="var(--border-strong)"
            nodeStrokeWidth={2}
            nodeColor={(n) => {
              const d = n.data as WorkflowFlowNodeData;
              if (d?.step?.status === "SUCCEEDED") return "#10b981";
              if (d?.step?.status === "WAITING_HUMAN") return "#f59e0b";
              if (d?.step?.status === "RUNNING") return "#3b82f6";
              if (d?.node?.kind === "agent_skill") return "#a78bfa";
              if (d?.node?.kind === "agent_router") return "#f472b6";
              if (d?.node?.kind === "foreach") return "#2dd4bf";
              return "#94a3b8";
            }}
          />
        )}
      </ReactFlow>
      <StudioCopilotFloat />
      </div>
    </div>
  );
};

export const StudioCanvas: React.FC<StudioCanvasProps> = (props) => (
  <ReactFlowProvider>
    <CanvasInner {...props} />
  </ReactFlowProvider>
);
