import { create } from "zustand";
import { api } from "../api/client";
import type {
  EdgeKind,
  GraphEdge,
  GraphIR,
  GraphNode,
  NodeKind,
  SkillInfo,
  ValidationResult,
} from "../types";

export type StudioMode = "build" | "run";
export type BuiltinStudioTab =
  | "studio"
  | "programs"
  | "history"
  | "inbox"
  | "threads"
  | "bots"
  | "plugins"
  | "memory"
  | "settings"
  | "project-settings";
export type PluginWorkbenchTab = `plugin:${string}`;
export type StudioTab = BuiltinStudioTab | PluginWorkbenchTab;
export type RightDockTab = "copilot" | "inspector";

export function isPluginWorkbenchTab(tab: string): tab is PluginWorkbenchTab {
  return tab.startsWith("plugin:") && tab.length > "plugin:".length;
}

export function extractPluginIdFromTab(tab: string): string | null {
  return isPluginWorkbenchTab(tab) ? tab.slice("plugin:".length) : null;
}

export function makePluginWorkbenchTab(pluginId: string): PluginWorkbenchTab {
  return `plugin:${pluginId}`;
}

export interface StudioSubSessionTarget {
  runId: string;
  stepId: string;
  sessionId?: string;
  providerId?: string;
}

interface GraphState {
  activeGraph: GraphIR | null;
  savedSnapshot: string;
  isDirty: boolean;
  saving: boolean;
  validation: ValidationResult | null;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  mode: StudioMode;
  activeTab: StudioTab;
  settingsModalOpen: boolean;
  rightTab: RightDockTab;
  edgeDrawKind: EdgeKind;
  past: GraphIR[];
  future: GraphIR[];
  skills: SkillInfo[];
  loadingGraph: boolean;
  recentlyPatchedNodeIds: string[];
  commandBarOpen: boolean;
  studioSubSession: StudioSubSessionTarget | null;

  setMode: (mode: StudioMode) => void;
  openStudioSubSession: (target: StudioSubSessionTarget) => void;
  closeStudioSubSession: () => void;
  setActiveTab: (tab: StudioTab) => void;
  closeSettingsModal: () => void;
  setRightTab: (tab: RightDockTab) => void;
  setEdgeDrawKind: (kind: EdgeKind) => void;
  setCommandBarOpen: (open: boolean) => void;
  flashPatchedNodes: (ids: string[]) => void;
  selectNode: (id: string | null) => void;
  selectEdge: (id: string | null) => void;
  loadSkills: () => Promise<void>;
  loadGraph: (workflowId: string) => Promise<void>;
  setGraphFromSnapshot: (graph: GraphIR) => void;
  loadDraftGraph: (graph: GraphIR, validation?: ValidationResult | null) => void;
  applyCopilotGraph: (graph: GraphIR, validation?: ValidationResult | null) => void;
  setAllNodesProvider: (providerId: string) => void;
  createBlankGraph: () => void;
  updateGraphMeta: (
    patch: Partial<Pick<GraphIR, "id" | "name" | "description" | "version" | "session_strategy" | "workspace_policy">>
  ) => void;
  addNode: (kind: NodeKind, position?: { x: number; y: number }) => GraphNode | null;
  updateNode: (nodeId: string, updater: (node: GraphNode) => GraphNode) => void;
  deleteNode: (nodeId: string) => void;
  duplicateNode: (nodeId: string) => GraphNode | null;
  pasteNodeSnapshot: (
    snapshot: GraphNode,
    basePos?: { x: number; y: number },
    offset?: { dx: number; dy: number }
  ) => GraphNode | null;
  setNodePositions: (updates: Record<string, { x: number; y: number }>) => void;
  recordDragHistory: (beforeGraph: GraphIR) => void;
  connectEdge: (params: {
    source: string;
    target: string;
    sourceHandle?: string | null;
    targetHandle?: string | null;
  }) => void;
  updateEdge: (edgeId: string, patch: Partial<GraphEdge>) => void;
  deleteEdge: (edgeId: string) => void;
  autoLayout: () => void;
  undo: () => void;
  redo: () => void;
  validateCurrent: () => Promise<ValidationResult | null>;
  saveCurrentGraph: () => Promise<{ ok: boolean; error?: string }>;
  deleteCurrentGraph: () => Promise<boolean>;
}

let validateTimer: ReturnType<typeof setTimeout> | null = null;

function cloneGraph(g: GraphIR): GraphIR {
  return JSON.parse(JSON.stringify(g)) as GraphIR;
}

function makeUniqueNodeId(baseId: string, existingIds: Set<string>): string {
  const stripped = baseId.replace(/_copy(?:_\d+)?$/, "").replace(/_\d+$/, "") || "node";
  let idx = 1;
  let candidate = `${stripped}_${idx}`;
  while (existingIds.has(candidate)) {
    idx += 1;
    candidate = `${stripped}_${idx}`;
  }
  return candidate;
}

function makeDefaultNode(kind: NodeKind, existingIds: Set<string>): GraphNode {
  const prefixMap: Record<NodeKind, string> = {
    input: "input",
    script: "script",
    mcp_tool: "tool",
    agent_skill: "agent",
    agent_router: "planner",
    gate: "gate",
    condition: "cond",
    foreach: "swarm",
    bot_unit: "bot",
  };
  const prefix = prefixMap[kind] || "node";
  let idx = 1;
  while (existingIds.has(`${prefix}_${idx}`)) idx += 1;
  const id = `${prefix}_${idx}`;

  if (kind === "bot_unit") {
    return {
      id,
      kind,
      name: "Bot 单元",
      description: "支持递归、自蔓延、工具包继承与外部热控的画布 Bot 节点",
      risk: "L0",
      inputs: {},
      input_ports: [],
      outputs: [{ key: "result", label: "执行结果", type: "json" }],
      config: {
        bot_type: "worker",
        autonomy: "bounded_auto",
        inheritance_mode: "narrow_only",
        tool_packs: [],
        allow_spawn: true,
        allow_recurse: true,
        max_depth: 3,
        max_fanout: 5,
      },
    };
  }

  if (kind === "input") {
    return {
      id,
      kind,
      name: "前置输入",
      description: "运行启动表单与输入文件绑定",
      risk: "L0",
      inputs: {},
      input_ports: [],
      outputs: [{ key: "target_name", label: "目标名称", type: "string", required: true, default: "demo" }],
      config: {
        fields: [
          { key: "target_name", label: "目标名称", type: "string", required: true, default: "demo" },
          { key: "work_dir", label: "工作目录", type: "dir_path", required: false, default: "" },
        ],
      },
    };
  }
  if (kind === "script") {
    return {
      id,
      kind,
      name: "确定性脚本",
      description: "本地零 LLM Python / CLI 脚本",
      risk: "L0",
      inputs: {},
      input_ports: [],
      outputs: [{ key: "result", label: "结果", type: "string" }],
      config: {
        inline_python:
          "import json, os\ninp = json.loads(os.environ.get('WF_INPUTS_JSON', '{}'))\nprint(json.dumps({'summary': '脚本执行完成', 'outputs': {'result': 'ok'}}, ensure_ascii=False))\n",
        timeout_sec: 60,
      },
    };
  }
  if (kind === "mcp_tool") {
    return {
      id,
      kind,
      name: "MCP 工具调用",
      description: "调用已注册插件工具",
      risk: "L1",
      inputs: {},
      input_ports: [],
      outputs: [{ key: "ok", label: "状态", type: "boolean" }],
      config: { tool_id: "orlo-runtime", action: "" },
    };
  }
  if (kind === "agent_skill") {
    return {
      id,
      kind,
      name: "AI / Skill 节点",
      description: "挂载本地 SKILL.md 并通过 ACP 会话受控执行",
      risk: "L1",
      inputs: {},
      input_ports: [],
      outputs: [{ key: "artifact_path", label: "产出文件", type: "file_path" }],
      config: {
        provider_id: "mock-acp",
        supervision_mode: "dev",
        permission_policy: "ask_all",
        exec_mode: "supervised",
        skills: [],
        max_self_fix: 2,
        prompt_template: "请根据输入执行任务，并按输出契约返回产物路径。",
        output_contract: {
          artifact_path: { type: "file_path", required: true, must_exist: true, accept: [".json", ".md"] },
        },
      },
    };
  }
  if (kind === "agent_router") {
    return {
      id,
      kind,
      name: "AI 规划路由",
      description: "由 AI 研判上下文后动态决策分支与子任务列表",
      risk: "L0",
      inputs: {},
      input_ports: [],
      outputs: [
        { key: "branch", label: "决策分支", type: "string" },
        { key: "rationale", label: "决策依据", type: "string" },
        { key: "dynamic_tasks", label: "动态子任务", type: "json" },
      ],
      config: {
        provider_id: "agy-acp",
        skills: [],
        prompt_template: "研判输入与上下文，决定路由分支并拆解需要并行处理的子任务清单。",
        routes: [
          { handle: "parallel_swarm", label: "并行扇出", description: "多单元复杂任务并行处理" },
          { handle: "quick_path", label: "快速直通", description: "简单任务单路直出" },
        ],
        default_handle: "parallel_swarm",
      },
    };
  }
  if (kind === "foreach") {
    return {
      id,
      kind,
      name: "AI 并行扇出",
      description: "按上游清单并发拉起多个 ACP 子 Agent 协同处理并聚合汇总",
      risk: "L1",
      inputs: {},
      input_ports: [],
      outputs: [
        { key: "items", label: "子任务明细", type: "json" },
        { key: "succeeded_count", label: "成功数", type: "number" },
        { key: "aggregated_report", label: "汇总报告", type: "report_ref" },
      ],
      config: {
        items: [
          { id: "task_1", name: "子单元 1" },
          { id: "task_2", name: "子单元 2" },
        ],
        items_expr: "",
        max_concurrency: 3,
        worker_kind: "agent_skill",
        provider_id: "agy-acp",
        supervision_mode: "dev",
        permission_policy: "ask_all",
        skills: [],
        prompt_template: "处理并行单元 {{item.name}} 并输出结构化产物。",
      },
    };
  }
  if (kind === "gate") {
    return {
      id,
      kind,
      name: "人工确认门",
      description: "L2 硬门禁：人工预览产物并批准、修改或打回重做",
      risk: "L2",
      inputs: {},
      input_ports: [],
      outputs: [{ key: "approved_data", label: "批准数据", type: "json" }],
      config: {
        gate_level: "L2_hard",
        reason: "请审核阶段产物后决定批准放行或附批注打回重做",
        allow_rework: true,
        max_reworks: 5,
        preview_keys: [],
        editable_fields: [],
      },
    };
  }
  return {
    id,
    kind: "condition",
    name: "条件路由",
    description: "基于安全表达式将执行流分发到不同分支",
    risk: "L0",
    inputs: {},
    input_ports: [{ key: "value", label: "判定值", type: "any", required: false }],
    outputs: [{ key: "branch", label: "命中分支", type: "string" }],
    config: {
      cases: [{ handle: "true", label: "满足条件", expr: "inputs.value == True" }],
      default_handle: "false",
    },
  };
}

export const useGraphStore = create<GraphState>((set, get) => {
  const pushHistory = (next: GraphIR, markDirty = true) => {
    const cur = get().activeGraph;
    const past = cur ? [...get().past.slice(-39), cloneGraph(cur)] : get().past;
    set({ activeGraph: next, isDirty: markDirty, past, future: [] });
    if (validateTimer) clearTimeout(validateTimer);
    validateTimer = setTimeout(() => {
      void get().validateCurrent();
    }, 280);
  };

  return {
    activeGraph: null,
    savedSnapshot: "",
    isDirty: false,
    saving: false,
    validation: null,
    selectedNodeId: null,
    selectedEdgeId: null,
    mode: "build",
    activeTab: "threads",
    settingsModalOpen: false,
    rightTab: "inspector",
    edgeDrawKind: "control",
    past: [],
    future: [],
    skills: [],
    loadingGraph: false,
    recentlyPatchedNodeIds: [],
    commandBarOpen: false,
    studioSubSession: null,

    setMode: (mode) =>
      set((s) => ({
        mode,
        rightTab: "inspector",
        studioSubSession: mode === "build" ? null : s.studioSubSession,
      })),
    openStudioSubSession: (studioSubSession) => set({ studioSubSession }),
    closeStudioSubSession: () => set({ studioSubSession: null }),
    setActiveTab: (activeTab) =>
      set((s) => {
        if (activeTab === "settings") {
          return { settingsModalOpen: true };
        }
        return {
          activeTab,
          settingsModalOpen: false,
          studioSubSession: activeTab === "studio" ? s.studioSubSession : null,
        };
      }),
    closeSettingsModal: () => set({ settingsModalOpen: false }),
    setRightTab: (rightTab) => set({ rightTab }),
    setEdgeDrawKind: (edgeDrawKind) => set({ edgeDrawKind }),
    setCommandBarOpen: (commandBarOpen) => set({ commandBarOpen }),
    flashPatchedNodes: (ids) => {
      set({ recentlyPatchedNodeIds: ids });
      setTimeout(() => {
        set((s) => (s.recentlyPatchedNodeIds === ids ? { recentlyPatchedNodeIds: [] } : s));
      }, 3200);
    },
    selectNode: (selectedNodeId) =>
      set((s) => ({
        selectedNodeId,
        selectedEdgeId: null,
        rightTab: selectedNodeId && s.mode === "run" ? "inspector" : s.rightTab,
      })),
    selectEdge: (selectedEdgeId) =>
      set((s) => ({
        selectedEdgeId,
        selectedNodeId: null,
        rightTab: selectedEdgeId ? "inspector" : s.rightTab,
      })),

    loadSkills: async () => {
      try {
        const res = await api.listSkills();
        set({ skills: res.skills || [] });
      } catch {
        // non-fatal
      }
    },

    loadGraph: async (workflowId) => {
      if (validateTimer) {
        clearTimeout(validateTimer);
        validateTimer = null;
      }
      set({ loadingGraph: true });
      try {
        const res = await api.getGraph(workflowId);
        set({
          activeGraph: res.graph,
          savedSnapshot: JSON.stringify(res.graph),
          validation: res.validation,
          isDirty: false,
          selectedNodeId: null,
          selectedEdgeId: null,
          studioSubSession: null,
          past: [],
          future: [],
          loadingGraph: false,
        });
      } catch {
        set({ loadingGraph: false });
      }
    },

    setGraphFromSnapshot: (graph) => {
      if (validateTimer) {
        clearTimeout(validateTimer);
        validateTimer = null;
      }
      set({
        activeGraph: cloneGraph(graph),
        validation: null,
        selectedNodeId: null,
        selectedEdgeId: null,
        isDirty: false,
        past: [],
        future: [],
      });
      void get().validateCurrent();
    },

    loadDraftGraph: (graph, validation = null) => {
      set({
        activeGraph: cloneGraph(graph),
        validation,
        isDirty: true,
        selectedNodeId: null,
        selectedEdgeId: null,
        mode: "build",
        activeTab: "studio",
        past: [],
        future: [],
      });
      void get().validateCurrent();
    },

    applyCopilotGraph: (graph, validation = null) => {
      const prevMap = new Map((get().activeGraph?.nodes || []).map((n) => [n.id, JSON.stringify(n)]));
      const next = cloneGraph(graph);
      const changedIds = next.nodes
        .filter((n) => !prevMap.has(n.id) || prevMap.get(n.id) !== JSON.stringify(n))
        .map((n) => n.id);
      pushHistory(next, true);
      if (validation) set({ validation });
      if (changedIds.length > 0) get().flashPatchedNodes(changedIds);
    },

    setAllNodesProvider: (providerId) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return;
      const next = cloneGraph(cur);
      let touched = false;
      for (const n of next.nodes) {
        if (n.kind === "agent_skill" || n.kind === "agent_router" || (n.kind === "foreach" && (n.config.worker_kind || "agent_skill") === "agent_skill")) {
          n.config.provider_id = providerId;
          touched = true;
        }
        if (n.config?.self_heal?.enabled) {
          n.config.self_heal.provider_id = providerId;
          touched = true;
        }
        if (n.config?.ai_prereview?.enabled) {
          n.config.ai_prereview.provider_id = providerId;
          touched = true;
        }
      }
      if (touched) pushHistory(next, true);
    },

    createBlankGraph: () => {
      const ts = String(Date.now()).slice(-4);
      const blank: GraphIR = {
        schema_version: "2.0",
        id: `custom_flow_${ts}`,
        name: `新建工作流 ${ts}`,
        version: "1.0.0",
        description: "拖拽左侧节点到画布并连线编排混合工作流",
        tags: ["custom"],
        editable: true,
        source_format: "graph_json",
        workspace_policy: {
          mode: "isolated",
          workspace_dir_expr: "",
          readonly_paths: [],
          writable_paths: [],
          deny_paths: ["runs/", "runtime.db", "local.overrides.json"],
        },
        nodes: [
          {
            id: "input_1",
            kind: "input",
            name: "前置输入",
            description: "配置运行参数与文件路径",
            risk: "L0",
            inputs: {},
            input_ports: [],
            outputs: [{ key: "target_name", label: "目标名称", type: "string", required: true, default: "demo" }],
            config: {
              fields: [
                { key: "target_name", label: "目标名称", type: "string", required: true, default: "demo" },
                { key: "work_dir", label: "工作目录", type: "dir_path", required: false, default: "" },
              ],
            },
          },
          {
            id: "script_1",
            kind: "script",
            name: "处理脚本",
            description: "执行确定性脚本",
            risk: "L0",
            inputs: { target_name: "{{input.target_name}}" },
            input_ports: [{ key: "target_name", label: "目标名称", type: "string", required: true }],
            outputs: [{ key: "result", label: "处理结果", type: "string" }],
            config: {
              inline_python:
                "import json, os\ninp = json.loads(os.environ['WF_INPUTS_JSON'])\nprint(json.dumps({'summary': f'已处理 {inp.get(\"target_name\")}', 'outputs': {'result': 'done'}}, ensure_ascii=False))\n",
              timeout_sec: 60,
            },
          },
        ],
        edges: [{ id: "e_1", source: "input_1", target: "script_1", kind: "control" }],
        ui: {
          positions: {
            input_1: { x: 80, y: 150 },
            script_1: { x: 400, y: 150 },
          },
          viewport: { x: 0, y: 0, zoom: 0.95 },
        },
      };
      get().loadDraftGraph(blank);
    },

    updateGraphMeta: (patch) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return;
      const next = cloneGraph(cur);
      Object.assign(next, patch);
      pushHistory(next);
    },

    addNode: (kind, position) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return null;
      const next = cloneGraph(cur);
      const ids = new Set(next.nodes.map((n) => n.id));
      const node = makeDefaultNode(kind, ids);
      next.nodes.push(node);
      const count = next.nodes.length;
      next.ui.positions[node.id] = position || {
        x: 80 + ((count - 1) % 4) * 300,
        y: 120 + Math.floor((count - 1) / 4) * 200,
      };
      pushHistory(next);
      set({ selectedNodeId: node.id, selectedEdgeId: null });
      return node;
    },

    updateNode: (nodeId, updater) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return;
      const next = cloneGraph(cur);
      next.nodes = next.nodes.map((n) => (n.id === nodeId ? updater(n) : n));
      pushHistory(next);
    },

    deleteNode: (nodeId) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return;
      const next = cloneGraph(cur);
      next.nodes = next.nodes.filter((n) => n.id !== nodeId);
      next.edges = next.edges.filter((e) => e.source !== nodeId && e.target !== nodeId);
      delete next.ui.positions[nodeId];
      pushHistory(next);
      if (get().selectedNodeId === nodeId) {
        set({ selectedNodeId: next.nodes[0]?.id ?? null });
      }
    },

    pasteNodeSnapshot: (snapshot, basePos, offset = { dx: 36, dy: 36 }) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return null;
      const next = cloneGraph(cur);
      const ids = new Set(next.nodes.map((n) => n.id));
      const cloned: GraphNode = JSON.parse(JSON.stringify(snapshot));
      cloned.id = makeUniqueNodeId(snapshot.id, ids);
      const cleanName = (snapshot.name || snapshot.id).replace(/\s*\(副本(?:\s*\d+)?\)$/, "");
      cloned.name = `${cleanName} (副本)`;
      next.nodes.push(cloned);
      const origin = basePos || cur.ui?.positions?.[snapshot.id] || { x: 140, y: 140 };
      next.ui.positions[cloned.id] = {
        x: Math.round(origin.x + offset.dx),
        y: Math.round(origin.y + offset.dy),
      };
      pushHistory(next);
      set({ selectedNodeId: cloned.id, selectedEdgeId: null });
      return cloned;
    },

    duplicateNode: (nodeId) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return null;
      const target = cur.nodes.find((n) => n.id === nodeId);
      if (!target) return null;
      return get().pasteNodeSnapshot(target, cur.ui?.positions?.[nodeId], { dx: 36, dy: 36 });
    },

    setNodePositions: (updates) => {
      const cur = get().activeGraph;
      if (!cur) return;
      const next = cloneGraph(cur);
      for (const [nid, pos] of Object.entries(updates)) {
        next.ui.positions[nid] = { x: Math.round(pos.x), y: Math.round(pos.y) };
      }
      set({ activeGraph: next, isDirty: cur.editable ? true : get().isDirty });
    },

    recordDragHistory: (beforeGraph) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable || cur.id !== beforeGraph.id) return;
      const beforePos = beforeGraph.ui?.positions || {};
      const afterPos = cur.ui?.positions || {};
      const keys = new Set([...Object.keys(beforePos), ...Object.keys(afterPos)]);
      let moved = false;
      for (const k of keys) {
        const a = beforePos[k];
        const b = afterPos[k];
        if (!a || !b || a.x !== b.x || a.y !== b.y) {
          moved = true;
          break;
        }
      }
      if (!moved) return;
      set((s) => ({
        past: [...s.past.slice(-39), cloneGraph(beforeGraph)],
        future: [],
        isDirty: s.savedSnapshot ? JSON.stringify(cur) !== s.savedSnapshot : true,
      }));
    },

    connectEdge: ({ source, target, sourceHandle, targetHandle }) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable || source === target) return;
      const next = cloneGraph(cur);
      const srcNode = next.nodes.find((n) => n.id === source);
      let kind: EdgeKind = get().edgeDrawKind;
      if (sourceHandle === "rework") {
        kind = "rework";
      } else if (kind === "rework" && srcNode && srcNode.kind !== "gate" && srcNode.kind !== "condition") {
        kind = "control";
      }
      const edge: GraphEdge = {
        id: `e_${source}_${target}_${Date.now().toString(36).slice(-4)}`,
        source,
        target,
        kind,
        source_handle: sourceHandle && sourceHandle !== "out" && sourceHandle !== "rework" ? sourceHandle : undefined,
        target_handle: targetHandle && targetHandle !== "in" ? targetHandle : undefined,
        label: kind === "rework" ? "打回重做" : sourceHandle && sourceHandle !== "out" ? sourceHandle : "",
      };
      next.edges.push(edge);
      pushHistory(next);
      set({ selectedEdgeId: edge.id, selectedNodeId: null });
    },

    updateEdge: (edgeId, patch) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return;
      const next = cloneGraph(cur);
      next.edges = next.edges.map((e) => (e.id === edgeId ? { ...e, ...patch } : e));
      pushHistory(next);
    },

    deleteEdge: (edgeId) => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return;
      const next = cloneGraph(cur);
      next.edges = next.edges.filter((e) => e.id !== edgeId);
      pushHistory(next);
      if (get().selectedEdgeId === edgeId) set({ selectedEdgeId: null });
    },

    autoLayout: () => {
      const cur = get().activeGraph;
      if (!cur) return;
      const next = cloneGraph(cur);
      const deps: Record<string, string[]> = {};
      for (const n of next.nodes) deps[n.id] = [];
      for (const e of next.edges) {
        if (e.kind === "rework") continue;
        if (deps[e.target] && !deps[e.target].includes(e.source)) {
          deps[e.target].push(e.source);
        }
      }
      const stage: Record<string, number> = {};
      const visiting = new Set<string>();
      const calc = (id: string): number => {
        if (id in stage) return stage[id];
        if (visiting.has(id)) return 0;
        visiting.add(id);
        const ds = deps[id] || [];
        const s = ds.length ? 1 + Math.max(...ds.map(calc)) : 0;
        visiting.delete(id);
        stage[id] = s;
        return s;
      };
      for (const n of next.nodes) calc(n.id);

      const cols = new Map<number, GraphNode[]>();
      for (const n of next.nodes) {
        const s = stage[n.id] ?? 0;
        const arr = cols.get(s) || [];
        arr.push(n);
        cols.set(s, arr);
      }

      // Barycenter ordering within each column to minimize edge crossings
      const rowPos = new Map<string, number>();
      const sortedCols = Array.from(cols.entries()).sort((a, b) => a[0] - b[0]);
      const COL_PITCH = 380;
      const ROW_PITCH = 215;
      const positions: Record<string, { x: number; y: number }> = {};

      for (const [col, arr] of sortedCols) {
        if (col > 0 && arr.length > 1) {
          arr.sort((a, b) => {
            const da = (deps[a.id] || []).map((id) => rowPos.get(id)).filter((v): v is number => v !== undefined);
            const db = (deps[b.id] || []).map((id) => rowPos.get(id)).filter((v): v is number => v !== undefined);
            const avgA = da.length ? da.reduce((s, v) => s + v, 0) / da.length : 0;
            const avgB = db.length ? db.reduce((s, v) => s + v, 0) / db.length : 0;
            return avgA - avgB;
          });
        }
        const totalH = (arr.length - 1) * ROW_PITCH;
        arr.forEach((n, idx) => {
          const y = Math.round(220 - totalH / 2 + idx * ROW_PITCH);
          positions[n.id] = {
            x: 60 + col * COL_PITCH,
            y,
          };
          rowPos.set(n.id, y);
        });
      }
      next.ui.positions = positions;
      pushHistory(next, cur.editable);
    },

    undo: () => {
      const { past, activeGraph, future, savedSnapshot } = get();
      if (!past.length || !activeGraph) return;
      const prev = past[past.length - 1];
      set({
        activeGraph: prev,
        past: past.slice(0, -1),
        future: [cloneGraph(activeGraph), ...future.slice(0, 39)],
        isDirty: savedSnapshot ? JSON.stringify(prev) !== savedSnapshot : true,
      });
      void get().validateCurrent();
    },

    redo: () => {
      const { future, activeGraph, past, savedSnapshot } = get();
      if (!future.length || !activeGraph) return;
      const next = future[0];
      set({
        activeGraph: next,
        future: future.slice(1),
        past: [...past.slice(-39), cloneGraph(activeGraph)],
        isDirty: savedSnapshot ? JSON.stringify(next) !== savedSnapshot : true,
      });
      void get().validateCurrent();
    },

    validateCurrent: async () => {
      const cur = get().activeGraph;
      if (!cur) return null;
      try {
        const res = await api.validateGraph(cur);
        set({ validation: res });
        return res;
      } catch {
        return null;
      }
    },

    saveCurrentGraph: async () => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return { ok: false, error: "当前工作流为只读 Python 定义" };
      set({ saving: true });
      try {
        const res = await api.saveGraph(cur.id, cur);
        set({
          activeGraph: res.graph,
          savedSnapshot: JSON.stringify(res.graph),
          validation: res.validation,
          isDirty: false,
          saving: false,
        });
        return { ok: true };
      } catch (err: any) {
        set({ saving: false });
        return { ok: false, error: err?.message || "保存失败" };
      }
    },

    deleteCurrentGraph: async () => {
      const cur = get().activeGraph;
      if (!cur || !cur.editable) return false;
      try {
        await api.deleteGraph(cur.id);
        set({ activeGraph: null, isDirty: false, selectedNodeId: null, selectedEdgeId: null });
        return true;
      } catch {
        return false;
      }
    },
  };
});
