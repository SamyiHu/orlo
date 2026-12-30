import React, { useEffect, useMemo, useRef, useState } from "react";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { SelectPopover } from "./SelectPopover";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  PanelRightClose,
  SquareTerminal,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import type { EdgeKind, GraphNode, InputFieldDef, PortType, RiskLevel, ToolPack } from "../types";
import { ArtifactKindIcon, detectArtifactKind } from "./ArtifactPreviewPane";
import {
  extractGateSummaryEntries,
  getArtifactDownloadUrl,
  openRunArtifactWindow,
  sortDeliverableArtifacts,
} from "../utils/artifactPreview";

import {
  PORT_TYPES,
  buildVariableCatalog,
  friendlyBindingLabel,
} from "../features/studio/constants";
import { RichPromptEditor, VariableExprPicker } from "./VariableFieldControls";
import { useI18n } from "../i18n";

const InspectorWrap: React.FC<{ embedded: boolean; children: React.ReactNode }> = ({ embedded, children }) =>
  embedded ? (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, overflow: "hidden" }}>
      {children}
    </div>
  ) : (
    <aside className="inspector">{children}</aside>
  );

export const NodeInspector: React.FC<{ embedded?: boolean; onCollapse?: () => void }> = ({
  embedded = false,
  onCollapse,
}) => {
  const { pick } = useI18n();
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const mode = useGraphStore((s) => s.mode);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);
  const selectedEdgeId = useGraphStore((s) => s.selectedEdgeId);
  const validation = useGraphStore((s) => s.validation);
  const skills = useGraphStore((s) => s.skills);

  const selectNode = useGraphStore((s) => s.selectNode);
  const updateGraphMeta = useGraphStore((s) => s.updateGraphMeta);
  const updateNode = useGraphStore((s) => s.updateNode);
  const deleteNode = useGraphStore((s) => s.deleteNode);
  const updateEdge = useGraphStore((s) => s.updateEdge);
  const deleteEdge = useGraphStore((s) => s.deleteEdge);
  const deleteCurrentGraph = useGraphStore((s) => s.deleteCurrentGraph);

  const overview = useRunStore((s) => s.overview);
  const activeRun = useRunStore((s) => s.activeRun);
  const viewMode = useRunStore((s) => s.viewMode);
  const setViewMode = useRunStore((s) => s.setViewMode);
  const liveNodeSessions = useRunStore((s) => s.liveNodeSessions);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const rerunFromStep = useRunStore((s) => s.rerunFromStep);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const showToast = useRunStore((s) => s.showToast);

  const openWindow = useWindowStore((s) => s.openWindow);

  const [newBindingKey, setNewBindingKey] = useState("");
  const [newContractKey, setNewContractKey] = useState("");
  const [expandedInputIdx, setExpandedInputIdx] = useState<number | null>(null);
  const [botAdvancedOpen, setBotAdvancedOpen] = useState(false);
  const [availableToolPacks, setAvailableToolPacks] = useState<ToolPack[]>([]);
  const inspectorBodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    void api
      .listToolPacks()
      .then((res) => {
        if (alive && Array.isArray(res?.packs)) {
          setAvailableToolPacks(res.packs);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (inspectorBodyRef.current) {
      inspectorBodyRef.current.scrollTop = 0;
    }
  }, [selectedNodeId]);

  const selectedNode = useMemo(
    () => activeGraph?.nodes.find((n) => n.id === selectedNodeId) || null,
    [activeGraph, selectedNodeId]
  );
  const selectedEdge = useMemo(
    () => activeGraph?.edges.find((e) => e.id === selectedEdgeId) || null,
    [activeGraph, selectedEdgeId]
  );

  const variableCatalog = useMemo(
    () => buildVariableCatalog(activeGraph, selectedNodeId),
    [activeGraph, selectedNodeId]
  );
  const loopVariableCatalog = useMemo(
    () => buildVariableCatalog(activeGraph, selectedNodeId, { includeLoopItem: true }),
    [activeGraph, selectedNodeId]
  );

  if (!activeGraph) {
    return (
      <InspectorWrap embedded={embedded}>
        <div className="inspector-head">
          <span style={{ fontWeight: 600 }}>检视面板</span>
        </div>
        <div className="inspector-body" style={{ color: "var(--text-subtle)" }}>
          请在顶栏选择一个工作流，或新建 / 导入工作流。
        </div>
      </InspectorWrap>
    );
  }

  const readOnly = !activeGraph.editable || mode === "run";
  const runMatches = Boolean(activeRun && activeRun.workflow_id === activeGraph.id);
  const activeStep =
    runMatches && selectedNode ? activeRun?.steps.find((s) => s.step_id === selectedNode.id) || null : null;

  // ---- RUN MODE INSPECTOR ----
  if (mode === "run" && selectedNode && runMatches && activeRun) {
    const providerId = String(selectedNode.config?.provider_id || "agy-acp");
    const sessionId =
      liveNodeSessions[`${activeRun.run_id}:${selectedNode.id}`] ||
      activeStep?.output?.session_id ||
      activeStep?.suspend_payload?.snapshot?.session_id;
    const stepArtifacts = (activeRun.artifacts || []).filter((a) => a.step_id === selectedNode.id);
    const gateDeliverables =
      selectedNode.kind === "gate" ? sortDeliverableArtifacts(activeRun.artifacts || []) : [];
    const gateSummaryEntries =
      selectedNode.kind === "gate"
        ? extractGateSummaryEntries(activeGraph, activeRun, activeStep)
        : [];
    const gateReason =
      selectedNode.kind === "gate"
        ? String(activeStep?.suspend_payload?.reason || activeStep?.suspend_reason || "")
        : String(activeStep?.suspend_reason || "");
    const subSessions: Array<any> = Array.isArray(activeStep?.output?.sub_sessions) ? activeStep.output.sub_sessions : [];
    const healHistory: Array<any> = Array.isArray(activeStep?.output?.heal_history) ? activeStep.output.heal_history : [];

    const renderArtifactRows = (items: typeof stepArtifacts) => (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {items.map((art) => {
          const kind = detectArtifactKind(art.name, "", art.kind);
          const externalUrl = getArtifactDownloadUrl(activeRun.run_id, art.artifact_id);
          return (
            <div key={art.artifact_id} style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
              <button
                type="button"
                className="btn btn-sm"
                style={{ flex: 1, minWidth: 0, justifyContent: "space-between" }}
                title={`在应用内预览 ${art.name}`}
                onClick={() =>
                  void openRunArtifactWindow(
                    openWindow,
                    activeRun.run_id,
                    art,
                    activeRun.artifacts || [],
                    showToast
                  )
                }
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <ArtifactKindIcon kind={kind} size={13} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {art.name}
                  </span>
                </span>
                <Eye size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                title={`在文件夹中显示 ${art.name}`}
                aria-label={`在文件夹中显示 ${art.name}`}
                style={{ flexShrink: 0, padding: "0 7px" }}
                onClick={() => {
                  void api
                    .revealRunArtifact(activeRun.run_id, art.artifact_id)
                    .then(() => showToast(`已在文件夹中显示：${art.name}`, "ok"))
                    .catch((err: any) => showToast(err?.message || "无法打开所在文件夹", "error"));
                }}
              >
                <FolderOpen size={12} />
              </button>
              <a
                href={externalUrl}
                target="_blank"
                rel="noreferrer"
                className="btn btn-sm btn-ghost"
                title={`在浏览器中打开 ${art.name}`}
                aria-label={`在浏览器中打开 ${art.name}`}
                style={{ flexShrink: 0, padding: "0 7px", textDecoration: "none" }}
              >
                <ExternalLink size={12} />
              </a>
            </div>
          );
        })}
      </div>
    );

    return (
      <InspectorWrap embedded={embedded}>
        <div className="inspector-head">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{selectedNode.name}</div>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {selectedNode.id} · {activeStep?.status || "PENDING"}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className={`btn btn-xs ${viewMode === "ai" ? "btn-tinted" : "btn-ghost"}`}
              title={viewMode === "local" ? "当前查看本地原始输出，点击切换 AI 脱敏预览" : "当前查看 AI 脱敏预览，点击切回本地原始输出"}
              onClick={() => setViewMode(viewMode === "local" ? "ai" : "local")}
            >
              {viewMode === "local" ? <Eye size={11} /> : <EyeOff size={11} />}
              <span>{viewMode === "local" ? "原始" : "脱敏"}</span>
            </button>
            {activeStep?.duration_ms != null && <span className="badge mono">{activeStep.duration_ms}ms</span>}
          </div>
        </div>

        <div className="inspector-body" key={selectedNode.id} ref={inspectorBodyRef}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {selectedNode.kind === "gate" && activeStep?.status === "WAITING_HUMAN" && (
              <button
                type="button"
                className="btn btn-sm btn-amber"
                onClick={() =>
                  openWindow({
                    id: `gate:${activeRun.run_id}:${selectedNode.id}`,
                    kind: "gate",
                    title: `人工审核门 · ${selectedNode.name}`,
                    runId: activeRun.run_id,
                    stepId: selectedNode.id,
                    w: 760,
                    h: 640,
                  })
                }
              >
                <ShieldCheck size={13} />
                <span>打开审核门</span>
              </button>
            )}
            {(selectedNode.kind === "agent_skill" ||
              selectedNode.kind === "agent_router" ||
              Boolean(sessionId)) && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() =>
                  useGraphStore.getState().openStudioSubSession({
                    runId: activeRun.run_id,
                    stepId: selectedNode.id,
                    sessionId: sessionId || undefined,
                    providerId,
                  })
                }
              >
                <SquareTerminal size={13} />
                <span>进入子代理视图</span>
              </button>
            )}
            {activeRun.status !== "RUNNING" && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void rerunFromStep(activeRun.run_id, selectedNode.id)}
              >
                <RotateCcw size={13} />
                <span>从此步重跑</span>
              </button>
            )}
          </div>

          {gateReason && (
            <div className="section-card" style={{ borderColor: "var(--amber)" }}>
              <div className="section-title" style={{ color: "var(--amber)" }}>
                暂停原因
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>{gateReason}</div>
            </div>
          )}

          {gateSummaryEntries.length > 0 && (
            <div className="section-card">
              <div className="section-title">交付摘要</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {gateSummaryEntries.map(([k, v]) => (
                  <div
                    key={k}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                      fontSize: 11.5,
                      padding: "7px 9px",
                      borderRadius: "min(var(--radius-card, 12px), 9px)",
                      border: "1px solid var(--border-subtle, var(--border))",
                      background: "var(--surface-rail, var(--bg-input))",
                    }}
                  >
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                      {k}
                    </span>
                    <span
                      style={{
                        overflowWrap: "anywhere",
                        lineHeight: 1.42,
                        color: "var(--text)",
                        fontWeight: 500,
                      }}
                    >
                      {v.length > 140 ? `${v.slice(0, 140)}…` : v}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {gateDeliverables.length > 0 && (
            <div className="section-card">
              <div className="section-title">
                <span>待审核交付产物 ({gateDeliverables.length})</span>
                <span style={{ fontSize: 10.5, fontWeight: 400, color: "var(--text-muted)" }}>
                  点击预览后再裁决
                </span>
              </div>
              {renderArtifactRows(gateDeliverables)}
            </div>
          )}

          {activeStep?.error && (
            <div className="section-card" style={{ borderColor: "var(--danger)" }}>
              <div className="section-title" style={{ color: "var(--danger)" }}>
                错误信息
              </div>
              <pre className="mono" style={{ margin: 0, fontSize: 11.5, whiteSpace: "pre-wrap" }}>
                {activeStep.error}
              </pre>
            </div>
          )}

          {stepArtifacts.length > 0 && (
            <div className="section-card">
              <div className="section-title">关联产物 ({stepArtifacts.length})</div>
              {renderArtifactRows(stepArtifacts)}
            </div>
          )}

          <div className="section-card">
            <div className="section-title">
              <span>节点输出</span>
              {activeStep && <span className="badge">第 {activeStep.attempt} 次</span>}
            </div>
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: 8,
                borderRadius: "var(--radius-card)",
                background: "var(--bg-code)",
                fontSize: 11,
                maxHeight: 260,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {JSON.stringify(activeStep?.output || {}, null, 2)}
            </pre>
          </div>

          {subSessions.length > 0 && (
            <div className="section-card">
              <div className="section-title">并行子 Agent 会话 ({subSessions.length})</div>
              {subSessions.map((sub) => (
                <div
                  key={sub.session_id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "6px 9px",
                    borderRadius: "min(var(--radius-card, 12px), 9px)",
                    border: "1px solid var(--border-subtle, var(--border))",
                    background: "var(--surface-rail, var(--bg-input))",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 500 }}>{sub.label}</div>
                    <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                      {sub.status} · {sub.duration_ms}ms
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() =>
                      useGraphStore.getState().openStudioSubSession({
                        runId: activeRun.run_id,
                        stepId: sub.step_id || selectedNode.id,
                        sessionId: sub.session_id,
                      })
                    }
                  >
                    <SquareTerminal size={11} />
                    <span>子代理</span>
                  </button>
                </div>
              ))}
            </div>
          )}

          {healHistory.length > 0 && (
            <div className="section-card" style={{ borderColor: "var(--emerald)" }}>
              <div className="section-title" style={{ color: "var(--emerald)" }}>
                AI 自动自愈记录 ({healHistory.length} 轮)
              </div>
              {healHistory.map((h, i) => (
                <div key={i} style={{ fontSize: 11.5, display: "flex", flexDirection: "column", gap: 3 }}>
                  <div>
                    第 {h.round} 轮 · {h.diagnosis}
                  </div>
                  {h.param_patch && Object.keys(h.param_patch).length > 0 && (
                    <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                      patch: {JSON.stringify(h.param_patch)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {activeStep?.tool_calls && activeStep.tool_calls.length > 0 && (
            <div className="section-card">
              <div className="section-title">工具调用 ({activeStep.tool_calls.length})</div>
              {activeStep.tool_calls.map((tc) => (
                <div
                  key={tc.call_id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    fontSize: 11.5,
                    padding: "5px 8px",
                    borderRadius: "min(var(--radius-card, 12px), 8px)",
                    background: "var(--surface-rail, var(--bg-input))",
                  }}
                >
                  <span className="mono">
                    {tc.tool_id}.{tc.action}
                  </span>
                  <span className="badge mono">{tc.duration_ms}ms</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </InspectorWrap>
    );
  }

  // ---- EDGE INSPECTOR ----
  if (selectedEdge) {
    return (
      <InspectorWrap embedded={embedded}>
        <div className="inspector-head">
          <span style={{ fontWeight: 600 }}>连线属性</span>
          {!readOnly && (
            <button
              type="button"
              className="btn btn-xs btn-danger"
              title="删除连线 (Delete / Backspace)"
              onClick={() => {
                deleteEdge(selectedEdge.id);
                showToast("已删除连线", "info", {
                  actionLabel: "撤回",
                  onAction: () => {
                    useGraphStore.getState().undo();
                    showToast("已撤回画布修改", "ok");
                  },
                });
              }}
            >
              <Trash2 size={12} />
              <span>删除</span>
            </button>
          )}
        </div>
        <div className="inspector-body">
          <div className="section-card">
            <div className="field-group">
              <span className="field-label">连线路径</span>
              <div className="mono" style={{ fontSize: 12 }}>
                {selectedEdge.source} → {selectedEdge.target}
              </div>
            </div>

            <div className="field-group">
              <span className="field-label">连线类型</span>
              <SelectPopover
                size="md"
                disabled={readOnly}
                value={selectedEdge.kind}
                options={[
                  { value: "control", label: "控制流 (control)" },
                  { value: "data", label: "数据流 (data)" },
                  { value: "rework", label: "打回重做边 (rework)" },
                ]}
                onChange={(val) => updateEdge(selectedEdge.id, { kind: val as EdgeKind })}
              />
            </div>

            <div className="field-group">
              <span className="field-label">标签文字</span>
              <input
                className="input"
                disabled={readOnly}
                value={selectedEdge.label || ""}
                onChange={(e) => updateEdge(selectedEdge.id, { label: e.target.value })}
              />
            </div>

            {selectedEdge.kind === "data" && (
              <>
                <div className="field-group">
                  <span className="field-label">上游输出端口 (source_port)</span>
                  <input
                    className="input mono"
                    disabled={readOnly}
                    value={selectedEdge.source_port || ""}
                    onChange={(e) => updateEdge(selectedEdge.id, { source_port: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <span className="field-label">下游输入端口 (target_port)</span>
                  <input
                    className="input mono"
                    disabled={readOnly}
                    value={selectedEdge.target_port || ""}
                    onChange={(e) => updateEdge(selectedEdge.id, { target_port: e.target.value })}
                  />
                </div>
              </>
            )}

            <div className="field-group">
              <span className="field-label">条件分支句柄 (source_handle)</span>
              <input
                className="input mono"
                disabled={readOnly}
                placeholder="仅条件节点需要，如 has_diff / clean"
                value={selectedEdge.source_handle || ""}
                onChange={(e) => updateEdge(selectedEdge.id, { source_handle: e.target.value || undefined })}
              />
            </div>
          </div>
        </div>
      </InspectorWrap>
    );
  }

  // ---- GRAPH OVERVIEW & VALIDATION ISSUES (No node selected) ----
  if (!selectedNode) {
    const issues = validation?.issues || [];
    return (
      <InspectorWrap embedded={embedded}>
        <div className="inspector-head">
          <span style={{ fontWeight: 600 }}>工作流属性</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {!readOnly && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                style={{ color: "var(--danger)" }}
                title="删除该声明式工作流"
                onClick={async () => {
                  const ok = await deleteCurrentGraph();
                  if (ok) {
                    showToast("已删除该声明式工作流", "info");
                    void refreshOverview();
                  }
                }}
              >
                <Trash2 size={12} />
                <span>删除</span>
              </button>
            )}
            {onCollapse && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="收起属性面板"
                aria-label="收起属性面板"
                onClick={onCollapse}
              >
                <PanelRightClose size={13} />
              </button>
            )}
          </div>
        </div>
        <div className="inspector-body">
          <div className="section-card">
            <div className="field-group">
              <span className="field-label">工作流 ID</span>
              <input
                className="input mono"
                disabled={readOnly}
                value={activeGraph.id}
                onChange={(e) => updateGraphMeta({ id: e.target.value.trim() })}
              />
            </div>
            <div className="field-group">
              <span className="field-label">显示名称</span>
              <input
                className="input"
                disabled={readOnly}
                value={activeGraph.name}
                onChange={(e) => updateGraphMeta({ name: e.target.value })}
              />
            </div>
            <div className="field-group">
              <span className="field-label">说明</span>
              <AutoGrowTextarea
                className="textarea"
                minHeight={72}
                maxHeight={260}
                disabled={readOnly}
                placeholder="简要说明该工作流的目标、输入输出与执行阶段..."
                value={activeGraph.description}
                onChange={(e) => updateGraphMeta({ description: e.target.value })}
              />
            </div>
            <div className="field-group">
              <span className="field-label">AI 会话记忆策略（Harness 承载）</span>
              <SelectPopover
                size="md"
                disabled={readOnly}
                value={activeGraph.session_strategy || "isolated_per_node"}
                options={[
                  { value: "shared_run_thread", label: "全流程共享 Harness 主线程（连续记忆）" },
                  { value: "isolated_per_node", label: "每节点独立会话（隔离上下文）" },
                ]}
                onChange={(val) =>
                  updateGraphMeta({
                    session_strategy: val as "isolated_per_node" | "shared_run_thread",
                  })
                }
              />
            </div>
            <div className="field-group">
              <span className="field-label">工作区策略</span>
              <SelectPopover
                size="md"
                disabled={readOnly}
                value={activeGraph.workspace_policy?.mode || "isolated"}
                options={[
                  { value: "isolated", label: "隔离工作区 (runs/<run_id>/work)" },
                  { value: "external_bound", label: "绑定外部目录（按表达式解析）" },
                ]}
                onChange={(val) =>
                  updateGraphMeta({
                    workspace_policy: {
                      ...activeGraph.workspace_policy,
                      mode: val as "isolated" | "external_bound",
                    },
                  })
                }
              />
            </div>
            {activeGraph.workspace_policy?.mode === "external_bound" && (
              <div className="field-group">
                <span className="field-label">工作目录来源</span>
                <VariableExprPicker
                  value={activeGraph.workspace_policy.workspace_dir_expr || ""}
                  catalog={variableCatalog}
                  activeGraph={activeGraph}
                  disabled={readOnly}
                  placeholder="选择工作目录变量或输入路径"
                  onChange={(val) =>
                    updateGraphMeta({
                      workspace_policy: {
                        ...activeGraph.workspace_policy,
                        workspace_dir_expr: val,
                      },
                    })
                  }
                />
              </div>
            )}
          </div>

          <div className="section-card">
            <div className="section-title">
              <span>静态校验 ({issues.length})</span>
              <span className={`badge ${validation?.valid ? "badge-emerald" : "badge-danger"}`}>
                {validation?.valid ? "通过" : "存在错误"}
              </span>
            </div>
            {issues.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>所有节点、端口与连线均符合编译约束。</div>
            ) : (
              issues.map((iss, idx) => (
                <button
                  key={`${iss.code}-${idx}`}
                  type="button"
                  style={{
                    display: "flex",
                    gap: 8,
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: "min(var(--radius-card, 12px), 10px)",
                    border: `1px solid ${
                      iss.severity === "error"
                        ? "color-mix(in srgb, var(--danger) 42%, var(--border))"
                        : "color-mix(in srgb, var(--amber) 42%, var(--border))"
                    }`,
                    background:
                      iss.severity === "error"
                        ? "color-mix(in srgb, var(--danger) 7%, var(--bg-panel))"
                        : "color-mix(in srgb, var(--amber) 8%, var(--bg-panel))",
                    color: "var(--text)",
                    whiteSpace: "normal",
                    textAlign: "left",
                    justifyContent: "flex-start",
                    alignItems: "flex-start",
                    cursor: iss.node_id ? "pointer" : "default",
                  }}
                  onClick={() => iss.node_id && selectNode(iss.node_id)}
                >
                  {iss.severity === "error" ? (
                    <AlertCircle size={13} style={{ color: "var(--danger)", flexShrink: 0, marginTop: 2 }} />
                  ) : (
                    <AlertTriangle size={13} style={{ color: "var(--amber)", flexShrink: 0, marginTop: 2 }} />
                  )}
                  <span style={{ fontSize: 12, lineHeight: 1.42, overflowWrap: "anywhere" }}>{iss.message}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </InspectorWrap>
    );
  }

  // ---- NODE BUILD INSPECTOR ----
  const patchNode = (fn: (n: GraphNode) => GraphNode) => updateNode(selectedNode.id, fn);
  const patchConfig = (patch: Record<string, any>) =>
    patchNode((n) => ({ ...n, config: { ...n.config, ...patch } }));

  const providers = overview?.acp_providers || [];
  const toolIds = Object.keys(overview?.tools || {});
  const nodeIssues = (validation?.issues || []).filter((i) => i.node_id === selectedNode.id);

  return (
    <InspectorWrap embedded={embedded}>
      <div className="inspector-head">
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{selectedNode.name}</div>
          <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {selectedNode.kind} · {selectedNode.id}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {!readOnly && (
            <button
              type="button"
              className="btn btn-xs btn-danger"
              title="删除节点 (Delete / Backspace)"
              onClick={() => {
                const label = selectedNode.name || selectedNode.id;
                deleteNode(selectedNode.id);
                showToast(`已删除节点「${label}」`, "info", {
                  actionLabel: "撤回",
                  onAction: () => {
                    useGraphStore.getState().undo();
                    showToast("已撤回画布修改", "ok");
                  },
                });
              }}
            >
              <Trash2 size={12} />
              <span>删除</span>
            </button>
          )}
          {onCollapse && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title="收起属性面板"
              aria-label="收起属性面板"
              onClick={onCollapse}
            >
              <PanelRightClose size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="inspector-body">
        {nodeIssues.length > 0 && (
          <div className="section-card" style={{ borderColor: "var(--danger)" }}>
            {nodeIssues.map((iss, idx) => (
              <div key={idx} style={{ fontSize: 12, color: iss.severity === "error" ? "var(--danger)" : "var(--amber)" }}>
                {iss.message}
              </div>
            ))}
          </div>
        )}

        {/* Basic Info */}
        <div className="section-card">
          <div className="field-group">
            <span className="field-label">节点名称</span>
            <input
              className="input"
              disabled={readOnly}
              value={selectedNode.name}
              onChange={(e) => patchNode((n) => ({ ...n, name: e.target.value }))}
            />
          </div>
          <div className="field-row">
            <div className="field-group" style={{ flex: 1 }}>
              <span className="field-label">风险等级</span>
              <SelectPopover
                size="md"
                disabled={readOnly}
                value={selectedNode.risk}
                options={[
                  { value: "L0", label: "L0 只读/安全", statusDot: "online" },
                  { value: "L1", label: "L1 写入/受控", statusDot: "warn" },
                  { value: "L2", label: "L2 必须人工门禁", statusDot: "offline" },
                ]}
                onChange={(val) => patchNode((n) => ({ ...n, risk: val as RiskLevel }))}
              />
            </div>
          </div>
          <div className="field-group">
            <span className="field-label">节点说明</span>
            <AutoGrowTextarea
              className="textarea"
              minHeight={64}
              maxHeight={220}
              disabled={readOnly}
              placeholder="简要描述该节点的职责与输入输出说明"
              value={selectedNode.description}
              onChange={(e) => patchNode((n) => ({ ...n, description: e.target.value }))}
            />
          </div>
        </div>

        {/* KIND: INPUT */}
        {selectedNode.kind === "input" && (
          <div className="section-card">
            <div className="section-title">
              <span>前置输入字段</span>
              {!readOnly && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => {
                    const fields: InputFieldDef[] = [...(selectedNode.config.fields || [])];
                    const key = `param_${fields.length + 1}`;
                    fields.push({ key, label: "新参数", type: "string", required: false, default: "" });
                    patchNode((n) => ({
                      ...n,
                      config: { ...n.config, fields },
                      outputs: fields.map((f) => ({
                        key: f.key,
                        label: f.label,
                        type: f.type,
                        required: f.required,
                        default: f.default,
                        accept: f.accept,
                      })),
                    }));
                    setExpandedInputIdx(fields.length - 1);
                  }}
                >
                  <Plus size={11} />
                  <span>添加字段</span>
                </button>
              )}
            </div>

            {((selectedNode.config.fields || []) as InputFieldDef[]).map((f, idx) => {
              const updateField = (patch: Partial<InputFieldDef>) => {
                const fields: InputFieldDef[] = [...(selectedNode.config.fields || [])];
                fields[idx] = { ...fields[idx], ...patch };
                patchNode((n) => ({
                  ...n,
                  config: { ...n.config, fields },
                  outputs: fields.map((it) => ({
                    key: it.key,
                    label: it.label,
                    type: it.type,
                    required: it.required,
                    default: it.default,
                    accept: it.accept,
                  })),
                }));
              };
              const removeField = () => {
                const fields = ((selectedNode.config.fields || []) as InputFieldDef[]).filter((_, i) => i !== idx);
                patchNode((n) => ({
                  ...n,
                  config: { ...n.config, fields },
                  outputs: fields.map((it) => ({ key: it.key, label: it.label, type: it.type, required: it.required })),
                }));
              };
              const isOpen = expandedInputIdx === idx;
              const typeLabel = PORT_TYPES.find((pt) => pt.value === f.type)?.label.split(" ")[0] || f.type;
              const defaultPreview = f.default !== undefined && f.default !== null && String(f.default) !== "" ? String(f.default) : "";
              return (
                <div key={idx} className={`inspector-param-item ${isOpen ? "open" : ""}`}>
                  <div
                    className="inspector-param-head"
                    role="button"
                    tabIndex={0}
                    onClick={() => setExpandedInputIdx(isOpen ? null : idx)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setExpandedInputIdx(isOpen ? null : idx);
                      }
                    }}
                  >
                    <span className="inspector-param-chevron">
                      {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                    <div className="inspector-param-summary">
                      <div className="inspector-param-title-row">
                        <span className="inspector-param-label">{f.label || f.key || "未命名参数"}</span>
                        {f.required && <span className="inspector-param-req">必填</span>}
                      </div>
                      <div className="inspector-param-meta mono">
                        <span>{f.key}</span>
                        <span className="inspector-param-sep">·</span>
                        <span>{typeLabel}</span>
                        {defaultPreview && (
                          <>
                            <span className="inspector-param-sep">=</span>
                            <span className="inspector-param-val">{defaultPreview}</span>
                          </>
                        )}
                      </div>
                    </div>
                    {!readOnly && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost inspector-param-del"
                        title="删除该字段"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (expandedInputIdx === idx) setExpandedInputIdx(null);
                          removeField();
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>

                  {isOpen && (
                    <div className="inspector-param-body">
                      <div className="field-group">
                        <span className="field-label">显示名称</span>
                        <input
                          className="input"
                          disabled={readOnly}
                          placeholder="例如：单次生成篇数"
                          value={f.label}
                          onChange={(e) => updateField({ label: e.target.value })}
                        />
                      </div>
                      <div className="field-group">
                        <span className="field-label">参数键名 (Key)</span>
                        <input
                          className="input mono"
                          disabled={readOnly}
                          placeholder="例如：max_articles"
                          value={f.key}
                          onChange={(e) => updateField({ key: e.target.value })}
                        />
                      </div>
                      <div className="field-row" style={{ alignItems: "flex-end" }}>
                        <div className="field-group" style={{ flex: 1 }}>
                          <span className="field-label">数据类型</span>
                          <SelectPopover
                            size="sm"
                            disabled={readOnly}
                            value={f.type}
                            options={PORT_TYPES.map((pt) => ({ value: pt.value, label: pt.label }))}
                            onChange={(val) => updateField({ type: val as PortType })}
                          />
                        </div>
                        <label className="inspector-param-check">
                          <input
                            type="checkbox"
                            disabled={readOnly}
                            checked={Boolean(f.required)}
                            onChange={(e) => updateField({ required: e.target.checked })}
                          />
                          <span>必填</span>
                        </label>
                      </div>
                      <div className="field-group">
                        <span className="field-label">默认值（可选）</span>
                        <div className="field-row">
                          <input
                            className="input mono"
                            disabled={readOnly}
                            placeholder="未设置默认值"
                            value={f.default == null ? "" : String(f.default)}
                            onChange={(e) => updateField({ default: e.target.value })}
                          />
                          {(f.type === "file_path" || f.type === "dir_path") && !readOnly && (
                            <button
                              type="button"
                              className="btn btn-xs"
                              title="浏览本机文件或目录"
                              onClick={() =>
                                openFsPicker({
                                  title: `选择默认${f.type === "dir_path" ? "目录" : "文件"} · ${f.label || f.key}`,
                                  initialPath: String(f.default || ""),
                                  mode: f.type === "dir_path" ? "dir" : "file",
                                  accept: f.accept,
                                  onPick: (p) => updateField({ default: p }),
                                })
                              }
                            >
                              <FolderOpen size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* KIND: AGENT_SKILL */}
        {selectedNode.kind === "agent_skill" && (
          <>
            <div className="section-card">
              <div className="section-title">ACP 执行配置</div>
              <div className="field-group">
                <span className="field-label">{pick("ACP 引擎", "ACP Provider")}</span>
                <SelectPopover
                  size="md"
                  mono
                  disabled={readOnly}
                  value={selectedNode.config.provider_id || "agy-acp"}
                  options={[
                    ...providers.map((p) => {
                      const pid = p.provider_id || p.id || "";
                      const ok = p.available ?? p.installed;
                      return {
                        value: pid,
                        label: pid,
                        statusDot: (ok ? "online" : "offline") as "online" | "offline",
                        badge: ok ? "已就绪" : "未安装",
                      };
                    }),
                    ...(!providers.some((p) => (p.provider_id || p.id) === selectedNode.config.provider_id) &&
                    selectedNode.config.provider_id
                      ? [{ value: selectedNode.config.provider_id, label: selectedNode.config.provider_id }]
                      : []),
                  ]}
                  onChange={(val) => patchConfig({ provider_id: val })}
                />
              </div>

              <div className="field-group">
                <span className="field-label">指定模型 (model，留空走 Harness 默认)</span>
                <input
                  className="input mono"
                  disabled={readOnly}
                  placeholder='如 gemini-4-neon / claude-sonnet-5-5 / ["deepseek-account","deepseek-flash"]'
                  value={selectedNode.config.model || ""}
                  onChange={(e) => patchConfig({ model: e.target.value.trim() || undefined })}
                />
              </div>

              <div className="field-row">
                <div className="field-group" style={{ flex: 1 }}>
                  <span className="field-label">监督模式</span>
                  <SelectPopover
                    size="md"
                    disabled={readOnly}
                    value={selectedNode.config.supervision_mode || "dev"}
                    options={[
                      { value: "dev", label: "dev (读写/工具)" },
                      { value: "triage", label: "triage (只读分诊)" },
                    ]}
                    onChange={(val) => patchConfig({ supervision_mode: val })}
                  />
                </div>
                <div className="field-group" style={{ flex: 1 }}>
                  <span className="field-label">执行方式</span>
                  <SelectPopover
                    size="md"
                    disabled={readOnly}
                    value={selectedNode.config.exec_mode || "supervised"}
                    options={[
                      { value: "supervised", label: "受控自动 (supervised)" },
                      { value: "autonomous", label: "静默自动 (autonomous)" },
                      { value: "interactive", label: "交互暂停 (interactive)" },
                    ]}
                    onChange={(val) => patchConfig({ exec_mode: val })}
                  />
                </div>
              </div>

              <div className="field-group">
                <span className="field-label">挂载本地 Skill ({(selectedNode.config.skills || []).length})</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  {((selectedNode.config.skills || []) as string[]).map((sk) => (
                    <span key={sk} className="badge badge-violet" style={{ gap: 5 }}>
                      <span>{sk}</span>
                      {!readOnly && (
                        <button
                          type="button"
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "inherit",
                            cursor: "pointer",
                            padding: 0,
                          }}
                          onClick={() =>
                            patchConfig({
                              skills: (selectedNode.config.skills || []).filter((x: string) => x !== sk),
                            })
                          }
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!readOnly && (
                  <SelectPopover
                    size="md"
                    placeholder="+ 选择挂载 Skill..."
                    value=""
                    options={skills.map((sk) => ({
                      value: sk.name,
                      label: sk.name,
                      badge: sk.source,
                    }))}
                    onChange={(val) => {
                      if (!val) return;
                      const cur: string[] = selectedNode.config.skills || [];
                      if (!cur.includes(val)) patchConfig({ skills: [...cur, val] });
                    }}
                  />
                )}
              </div>

              <RichPromptEditor
                label="任务 Prompt 模板"
                value={selectedNode.config.prompt_template || ""}
                catalog={variableCatalog}
                activeGraph={activeGraph}
                disabled={readOnly}
                rows={4}
                onChange={(val) => patchConfig({ prompt_template: val })}
              />
            </div>

            <div className="section-card">
              <div className="section-title">输出契约 (Output Contract)</div>
              {Object.entries(selectedNode.config.output_contract || {}).map(([k, spec]: [string, any]) => (
                <div key={k} className="field-row">
                  <span className="mono" style={{ fontSize: 11.5, minWidth: 90 }}>
                    {k}
                  </span>
                  <span className="badge">{spec?.type || "any"}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      style={{ marginLeft: "auto" }}
                      onClick={() => {
                        const next = { ...(selectedNode.config.output_contract || {}) };
                        delete next[k];
                        patchConfig({ output_contract: next });
                      }}
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              ))}
              {!readOnly && (
                <div className="field-row">
                  <input
                    className="input mono"
                    placeholder="新输出键，如 report_md"
                    value={newContractKey}
                    onChange={(e) => setNewContractKey(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      const k = newContractKey.trim();
                      if (!k) return;
                      const next = {
                        ...(selectedNode.config.output_contract || {}),
                        [k]: { type: "file_path", required: true, must_exist: true, accept: [".json", ".md"] },
                      };
                      patchNode((n) => ({
                        ...n,
                        config: { ...n.config, output_contract: next },
                        outputs: n.outputs.some((o) => o.key === k)
                          ? n.outputs
                          : [...n.outputs, { key: k, label: k, type: "file_path" }],
                      }));
                      setNewContractKey("");
                    }}
                  >
                    <Plus size={12} />
                  </button>
                </div>
              )}
            </div>
          </>
        )}

        {/* KIND: AGENT_ROUTER */}
        {selectedNode.kind === "agent_router" && (
          <div className="section-card">
            <div className="section-title">AI 规划与语义路由</div>
            <div className="field-group">
              <span className="field-label">{pick("ACP 引擎", "ACP Provider")}</span>
              <SelectPopover
                size="md"
                mono
                disabled={readOnly}
                value={selectedNode.config.provider_id || "agy-acp"}
                options={providers.map((p) => {
                  const pid = p.provider_id || p.id || "";
                  return {
                    value: pid,
                    label: pid,
                    statusDot: (p.available ? "online" : "offline") as "online" | "offline",
                    badge: p.available ? "已就绪" : "未安装",
                  };
                })}
                onChange={(val) => patchConfig({ provider_id: val })}
              />
            </div>
            <RichPromptEditor
              label="路由与任务规划 Prompt"
              value={selectedNode.config.prompt_template || ""}
              catalog={variableCatalog}
              activeGraph={activeGraph}
              disabled={readOnly}
              rows={4}
              onChange={(val) => patchConfig({ prompt_template: val })}
            />
            <div className="section-title" style={{ marginTop: 4 }}>
              <span>语义路由分支</span>
              {!readOnly && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => {
                    const routes = [...(selectedNode.config.routes || [])];
                    routes.push({ handle: `route_${routes.length + 1}`, label: "新路径", description: "适用条件说明" });
                    patchConfig({ routes });
                  }}
                >
                  <Plus size={11} />
                  <span>加路径</span>
                </button>
              )}
            </div>
            {(selectedNode.config.routes || []).map((r: any, idx: number) => (
              <div
                key={idx}
                style={{
                  padding: 7,
                  borderRadius: "var(--radius-card)",
                  background: "var(--bg-input)",
                  border: "1px solid var(--border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                }}
              >
                <div className="field-row">
                  <input
                    className="input mono"
                    disabled={readOnly}
                    placeholder="handle"
                    value={r.handle || ""}
                    onChange={(e) => {
                      const routes = [...(selectedNode.config.routes || [])];
                      routes[idx] = { ...routes[idx], handle: e.target.value };
                      patchConfig({ routes });
                    }}
                  />
                  <input
                    className="input"
                    disabled={readOnly}
                    placeholder="分支名"
                    value={r.label || ""}
                    onChange={(e) => {
                      const routes = [...(selectedNode.config.routes || [])];
                      routes[idx] = { ...routes[idx], label: e.target.value };
                      patchConfig({ routes });
                    }}
                  />
                </div>
                <input
                  className="input"
                  disabled={readOnly}
                  placeholder="给 AI 看的语义分流说明"
                  value={r.description || ""}
                  onChange={(e) => {
                    const routes = [...(selectedNode.config.routes || [])];
                    routes[idx] = { ...routes[idx], description: e.target.value };
                    patchConfig({ routes });
                  }}
                />
              </div>
            ))}
          </div>
        )}

        {/* KIND: BOT_UNIT (Recursive / Self-Propagating Bot) */}
        {selectedNode.kind === "bot_unit" && (
          <div className="section-card">
            <div className="section-title">Bot 单元配置</div>
            <div className="field-row">
              <div className="field-group" style={{ flex: 1 }}>
                <span className="field-label">Bot 类型分组</span>
                <SelectPopover
                  size="md"
                  disabled={readOnly}
                  value={selectedNode.config.bot_type || "worker"}
                  options={[
                    { value: "scout", label: "scout（侦察 · 默认只读）" },
                    { value: "planner", label: "planner（规划 · 可派工）" },
                    { value: "worker", label: "worker（执行 · 继承工具）" },
                    { value: "critic", label: "critic（审核 · 对抗校验）" },
                    { value: "operator", label: "operator（操作 · L2 门禁）" },
                    { value: "custom", label: "custom（自定义）" },
                  ]}
                  onChange={(val) => patchConfig({ bot_type: val })}
                />
              </div>
              <div className="field-group" style={{ flex: 1 }}>
                <span className="field-label">自治自由度</span>
                <SelectPopover
                  size="md"
                  disabled={readOnly}
                  value={selectedNode.config.autonomy || "bounded_auto"}
                  options={[
                    { value: "guided", label: "强托管 (guided)" },
                    { value: "bounded_auto", label: "有界自治 (bounded_auto)" },
                    { value: "autonomous", label: "高自由度 (autonomous)" },
                  ]}
                  onChange={(val) => patchConfig({ autonomy: val })}
                />
              </div>
            </div>
            <div className="field-group">
              <span className="field-label">ACP 执行引擎</span>
              <SelectPopover
                size="md"
                mono
                disabled={readOnly}
                value={selectedNode.config.provider_id || ""}
                options={[
                  { value: "", label: "留空（纯脚本 / 确定性）" },
                  ...providers.map((p) => {
                    const pid = p.provider_id || p.id || "";
                    return {
                      value: pid,
                      label: pid,
                      statusDot: (p.available ? "online" : "offline") as "online" | "offline",
                      badge: p.available ? "已就绪" : "未安装",
                    };
                  }),
                ]}
                onChange={(val) => patchConfig({ provider_id: val || undefined })}
              />
            </div>
            <div className="field-group">
              <span className="field-label">执行命令（可选，优先于 ACP）</span>
              <input
                className="input mono"
                disabled={readOnly}
                placeholder="如 node scripts/run_step.mjs --input data.json"
                value={selectedNode.config.command || ""}
                onChange={(e) => patchConfig({ command: e.target.value || undefined })}
              />
            </div>
            <RichPromptEditor
              label="任务提示词"
              value={selectedNode.config.prompt_template || ""}
              catalog={variableCatalog}
              activeGraph={activeGraph}
              disabled={readOnly}
              rows={4}
              placeholder="描述该 Bot 的职责、输入依据与输出格式要求..."
              onChange={(val) => patchConfig({ prompt_template: val })}
            />
            <div className={`inspector-param-item ${botAdvancedOpen ? "expanded" : ""}`}>
              <div
                className="inspector-param-head"
                role="button"
                tabIndex={0}
                onClick={() => setBotAdvancedOpen((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setBotAdvancedOpen((v) => !v);
                  }
                }}
              >
                <span className="inspector-param-chevron">
                  {botAdvancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </span>
                <div className="inspector-param-summary">
                  <div className="inspector-param-title-row">
                    <span className="inspector-param-label">递归、蔓延与工具继承</span>
                  </div>
                  <div className="inspector-param-meta mono">
                    深度 {selectedNode.config.max_depth ?? 3} · 扇出 {selectedNode.config.max_fanout ?? 5} ·{" "}
                    {selectedNode.config.inheritance_mode || "narrow_only"}
                  </div>
                </div>
              </div>
              {botAdvancedOpen && (
                <div className="inspector-param-body">
                  <div className="field-group">
                    <span className="field-label">工具包继承模式</span>
                    <SelectPopover
                      size="md"
                      disabled={readOnly}
                      value={selectedNode.config.inheritance_mode || "narrow_only"}
                      options={[
                        { value: "narrow_only", label: "单调缩权 (narrow_only · 推荐)" },
                        { value: "inherit_all", label: "完整继承 (inherit_all)" },
                        { value: "explicit_overlay", label: "显式覆写 (explicit_overlay)" },
                      ]}
                      onChange={(val) => patchConfig({ inheritance_mode: val })}
                    />
                  </div>
                  <div className="field-row">
                    <div className="field-group" style={{ flex: 1 }}>
                      <span className="field-label">最大递归/蔓延深度</span>
                      <input
                        type="number"
                        className="input"
                        min={0}
                        max={16}
                        disabled={readOnly}
                        value={selectedNode.config.max_depth ?? 3}
                        onChange={(e) => patchConfig({ max_depth: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </div>
                    <div className="field-group" style={{ flex: 1 }}>
                      <span className="field-label">单父节点最大扇出</span>
                      <input
                        type="number"
                        className="input"
                        min={0}
                        max={64}
                        disabled={readOnly}
                        value={selectedNode.config.max_fanout ?? 5}
                        onChange={(e) => patchConfig({ max_fanout: Math.max(0, Number(e.target.value) || 0) })}
                      />
                    </div>
                  </div>
                  <div className="field-row" style={{ gap: 16 }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        disabled={readOnly}
                        checked={selectedNode.config.allow_spawn !== false}
                        onChange={(e) => patchConfig({ allow_spawn: e.target.checked })}
                      />
                      允许自蔓延 (spawn)
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        disabled={readOnly}
                        checked={selectedNode.config.allow_recurse !== false}
                        onChange={(e) => patchConfig({ allow_recurse: e.target.checked })}
                      />
                      允许递归 (recurse)
                    </label>
                  </div>
                  <div className="field-group">
                    <span className="field-label">可用工具包（按需勾选授权范围）</span>
                    {(() => {
                      const currentIds: string[] = Array.isArray(selectedNode.config.tool_packs)
                        ? selectedNode.config.tool_packs.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0)
                        : [];
                      const knownIds = new Set(availableToolPacks.map((p) => p.id));
                      const customIds = currentIds.filter((id) => !knownIds.has(id));
                      const togglePack = (packId: string) => {
                        const next = currentIds.includes(packId)
                          ? currentIds.filter((id) => id !== packId)
                          : [...currentIds, packId];
                        patchConfig({ tool_packs: next });
                      };
                      const riskLabel = (risk?: string) =>
                        risk === "L0" ? "只读" : risk === "L2" ? "需确认" : "可读写";
                      const riskBadgeCls = (risk?: string) =>
                        risk === "L0" ? "badge-emerald" : risk === "L2" ? "badge-amber" : "badge-accent";
                      return (
                        <div className="ade-toolpack-picker" data-testid="node-toolpacks-picker">
                          {availableToolPacks.length === 0 ? (
                            <span style={{ fontSize: 11.5, color: "var(--text-subtle)" }}>
                              暂无预置工具包，可在 registry/tool_packs.json 中扩展
                            </span>
                          ) : (
                            availableToolPacks.map((pack) => {
                              const checked = currentIds.includes(pack.id);
                              return (
                                <label
                                  key={pack.id}
                                  className={`ade-toolpack-item ${checked ? "is-checked" : ""}`}
                                  title={pack.description || pack.id}
                                >
                                  <input
                                    type="checkbox"
                                    disabled={readOnly}
                                    checked={checked}
                                    onChange={() => togglePack(pack.id)}
                                  />
                                  <span className="ade-toolpack-meta">
                                    <span className="ade-toolpack-name">{pack.name || pack.id}</span>
                                    {pack.description && (
                                      <span className="ade-toolpack-desc">{pack.description}</span>
                                    )}
                                  </span>
                                  <span className={`badge ${riskBadgeCls(pack.risk)}`}>
                                    {riskLabel(pack.risk)}
                                  </span>
                                </label>
                              );
                            })
                          )}
                          {customIds.length > 0 && (
                            <div className="ade-toolpack-custom-row">
                              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>自定义：</span>
                              {customIds.map((cid) => (
                                <span key={cid} className="badge mono" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  <span>{cid}</span>
                                  {!readOnly && (
                                    <button
                                      type="button"
                                      className="ctx-chip-x"
                                      title={`移除 ${cid}`}
                                      onClick={() => togglePack(cid)}
                                    >
                                      ×
                                    </button>
                                  )}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* KIND: FOREACH (Parallel AI Swarm) */}
        {selectedNode.kind === "foreach" && (
          <div className="section-card">
            <div className="section-title">AI 并行扇出 / Swarm 配置</div>
            <div className="field-group">
              <span className="field-label">任务列表来源</span>
              <VariableExprPicker
                value={selectedNode.config.items_expr || ""}
                catalog={variableCatalog}
                activeGraph={activeGraph}
                disabled={readOnly}
                placeholder="选择上游输出的任务列表"
                onChange={(val) => patchConfig({ items_expr: val })}
              />
            </div>
            <div className="field-row">
              <div className="field-group" style={{ flex: 1 }}>
                <span className="field-label">Worker 类型</span>
                <SelectPopover
                  size="md"
                  disabled={readOnly}
                  value={selectedNode.config.worker_kind || "agent_skill"}
                  options={[
                    { value: "agent_skill", label: "多 Agent 并行 (ACP)" },
                    { value: "script", label: "并发脚本 (Script)" },
                  ]}
                  onChange={(val) => patchConfig({ worker_kind: val })}
                />
              </div>
              <div className="field-group" style={{ width: 92 }}>
                <span className="field-label">最大并发</span>
                <input
                  type="number"
                  className="input"
                  min={1}
                  max={12}
                  disabled={readOnly}
                  value={selectedNode.config.max_concurrency ?? 3}
                  onChange={(e) => patchConfig({ max_concurrency: Number(e.target.value) || 3 })}
                />
              </div>
            </div>
            {(selectedNode.config.worker_kind || "agent_skill") === "agent_skill" && (
              <>
                <div className="field-group">
                  <span className="field-label">{pick("默认子 Agent ACP 引擎", "Default Sub-Agent ACP Provider")}</span>
                  <SelectPopover
                    size="md"
                    mono
                    disabled={readOnly}
                    value={selectedNode.config.provider_id || "agy-acp"}
                    options={providers.map((p) => {
                      const pid = p.provider_id || p.id || "";
                      return {
                        value: pid,
                        label: pid,
                        statusDot: (p.available ? "online" : "offline") as "online" | "offline",
                        badge: p.available ? "已就绪" : "未安装",
                      };
                    })}
                    onChange={(val) => patchConfig({ provider_id: val })}
                  />
                </div>

                <div className="field-group">
                  <span className="field-label">多 Harness 异构并行池（勾选 2+ 项自动轮询分发）</span>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {providers.map((p) => {
                      const pid = p.provider_id || p.id || "";
                      const pool: string[] = Array.isArray(selectedNode.config.provider_pool)
                        ? selectedNode.config.provider_pool
                        : [];
                      const checked = pool.includes(pid);
                      return (
                        <label
                          key={pid}
                          className={`badge ${checked ? "badge-teal" : ""}`}
                          style={{ cursor: readOnly ? "default" : "pointer", height: 22 }}
                        >
                          <input
                            type="checkbox"
                            disabled={readOnly}
                            checked={checked}
                            onChange={(e) => {
                              const nextPool = e.target.checked
                                ? [...pool, pid]
                                : pool.filter((x) => x !== pid);
                              patchConfig({ provider_pool: nextPool });
                            }}
                          />
                          <span className="mono">{pid}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="field-group">
                  <span className="field-label">指定模型 (model，可选)</span>
                  <input
                    className="input mono"
                    disabled={readOnly}
                    placeholder="留空走各 Harness 默认模型"
                    value={selectedNode.config.model || ""}
                    onChange={(e) => patchConfig({ model: e.target.value.trim() || undefined })}
                  />
                </div>

                <RichPromptEditor
                  label="单子任务提示词"
                  value={selectedNode.config.prompt_template || ""}
                  catalog={loopVariableCatalog}
                  activeGraph={activeGraph}
                  disabled={readOnly}
                  rows={4}
                  placeholder="描述每个并发子任务要做什么，点击右上角「插入变量」引用字段..."
                  onChange={(val) => patchConfig({ prompt_template: val })}
                />
              </>
            )}
          </div>
        )}

        {/* KIND: SCRIPT */}
        {selectedNode.kind === "script" && (
          <>
            <div className="section-card">
              <div className="section-title">脚本执行配置</div>
              <div className="field-group">
                <span className="field-label">本地 Python 脚本路径 (优先于 inline)</span>
                <div className="field-row">
                  <input
                    className="input mono"
                    disabled={readOnly}
                    placeholder="可选，如 scripts/diff.py"
                    value={selectedNode.config.python_script || ""}
                    onChange={(e) => patchConfig({ python_script: e.target.value })}
                  />
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() =>
                        openFsPicker({
                          title: "选择本地 Python 脚本",
                          mode: "file",
                          accept: [".py"],
                          onPick: (p) => patchConfig({ python_script: p }),
                        })
                      }
                    >
                      <FolderOpen size={12} />
                    </button>
                  )}
                </div>
              </div>
              <div className="field-group">
                <span className="field-label">内联 Python (stdout 输出 JSON)</span>
                <AutoGrowTextarea
                  className="textarea mono"
                  minHeight={120}
                  maxHeight={380}
                  disabled={readOnly}
                  style={{ fontSize: 11.5 }}
                  value={selectedNode.config.inline_python || ""}
                  onChange={(e) => patchConfig({ inline_python: e.target.value })}
                />
              </div>
            </div>

            <div className="section-card">
              <div className="section-title">
                <span>AI 失败自动自愈闭环 (self_heal)</span>
                <input
                  type="checkbox"
                  disabled={readOnly}
                  checked={Boolean(selectedNode.config.self_heal?.enabled)}
                  onChange={(e) =>
                    patchConfig({
                      self_heal: {
                        provider_id: selectedNode.config.self_heal?.provider_id || "agy-acp",
                        max_rounds: selectedNode.config.self_heal?.max_rounds ?? 2,
                        auto_retry: true,
                        ...selectedNode.config.self_heal,
                        enabled: e.target.checked,
                      },
                    })
                  }
                />
              </div>
              {selectedNode.config.self_heal?.enabled && (
                <div className="field-row">
                  <div className="field-group" style={{ flex: 1 }}>
                    <span className="field-label">{pick("自愈 ACP 引擎", "Self-Heal ACP Provider")}</span>
                    <SelectPopover
                      size="md"
                      mono
                      disabled={readOnly}
                      value={selectedNode.config.self_heal?.provider_id || "agy-acp"}
                      options={providers.map((p) => {
                        const pid = p.provider_id || p.id || "";
                        return {
                          value: pid,
                          label: pid,
                          statusDot: (p.available ? "online" : "offline") as "online" | "offline",
                        };
                      })}
                      onChange={(val) =>
                        patchConfig({
                          self_heal: { ...selectedNode.config.self_heal, provider_id: val },
                        })
                      }
                    />
                  </div>
                  <div className="field-group" style={{ width: 88 }}>
                    <span className="field-label">最大轮次</span>
                    <input
                      type="number"
                      className="input"
                      min={1}
                      max={5}
                      disabled={readOnly}
                      value={selectedNode.config.self_heal?.max_rounds ?? 2}
                      onChange={(e) =>
                        patchConfig({
                          self_heal: { ...selectedNode.config.self_heal, max_rounds: Number(e.target.value) || 2 },
                        })
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          </>
        )}

        {/* KIND: MCP_TOOL */}
        {selectedNode.kind === "mcp_tool" && (
          <div className="section-card">
            <div className="section-title">插件工具绑定</div>
            <div className="field-group">
              <span className="field-label">工具 ID</span>
              <SelectPopover
                size="md"
                mono
                disabled={readOnly}
                value={selectedNode.config.tool_id || ""}
                options={toolIds.map((t) => ({ value: t, label: t }))}
                onChange={(val) => patchConfig({ tool_id: val })}
              />
            </div>
            <div className="field-group">
              <span className="field-label">动作名 (action)</span>
              <input
                className="input mono"
                disabled={readOnly}
                value={selectedNode.config.action || ""}
                onChange={(e) => patchConfig({ action: e.target.value })}
              />
            </div>
          </div>
        )}

        {/* KIND: GATE */}
        {selectedNode.kind === "gate" && (
          <div className="section-card">
            <div className="section-title">人工确认门与打回策略</div>
            <div className="field-group">
              <span className="field-label">审阅提示</span>
              <AutoGrowTextarea
                className="textarea"
                minHeight={72}
                maxHeight={240}
                disabled={readOnly}
                value={selectedNode.config.reason || ""}
                onChange={(e) => patchConfig({ reason: e.target.value })}
              />
            </div>
            <div className="field-row">
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  disabled={readOnly}
                  checked={selectedNode.config.allow_rework !== false}
                  onChange={(e) => patchConfig({ allow_rework: e.target.checked })}
                />
                允许附批注打回重做
              </label>
            </div>
            <div className="field-group">
              <span className="field-label">最大打回次数上限 (1..20)</span>
              <input
                type="number"
                className="input"
                min={1}
                max={20}
                disabled={readOnly}
                value={selectedNode.config.max_reworks ?? 5}
                onChange={(e) => patchConfig({ max_reworks: Number(e.target.value) || 5 })}
              />
            </div>
            <div className="field-group">
              <span className="field-label">允许人工修改字段（逗号分隔）</span>
              <input
                className="input mono"
                disabled={readOnly}
                placeholder="chip_name, threshold"
                value={(selectedNode.config.editable_fields || []).join(", ")}
                onChange={(e) =>
                  patchConfig({
                    editable_fields: e.target.value
                      .split(",")
                      .map((x) => x.trim())
                      .filter(Boolean),
                  })
                }
              />
            </div>

            <div
              style={{
                borderTop: "1px solid var(--border)",
                paddingTop: 8,
                display: "flex",
                flexDirection: "column",
                gap: 7,
              }}
            >
              <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
                <span>暂停前开启只读 AI 预审简报 (ai_prereview)</span>
                <input
                  type="checkbox"
                  disabled={readOnly}
                  checked={Boolean(selectedNode.config.ai_prereview?.enabled)}
                  onChange={(e) =>
                    patchConfig({
                      ai_prereview: {
                        provider_id: selectedNode.config.ai_prereview?.provider_id || "agy-acp",
                        prompt: selectedNode.config.ai_prereview?.prompt || "审阅门禁产物并给出风险评级与推荐建议。",
                        ...selectedNode.config.ai_prereview,
                        enabled: e.target.checked,
                      },
                    })
                  }
                />
              </label>
              {selectedNode.config.ai_prereview?.enabled && (
                <SelectPopover
                  size="md"
                  mono
                  disabled={readOnly}
                  value={selectedNode.config.ai_prereview?.provider_id || "agy-acp"}
                  options={providers.map((p) => {
                    const pid = p.provider_id || p.id || "";
                    return {
                      value: pid,
                      label: pid,
                      statusDot: (p.available ? "online" : "offline") as "online" | "offline",
                    };
                  })}
                  onChange={(val) =>
                    patchConfig({
                      ai_prereview: { ...selectedNode.config.ai_prereview, provider_id: val },
                    })
                  }
                />
              )}
            </div>
          </div>
        )}

        {/* KIND: CONDITION */}
        {selectedNode.kind === "condition" && (
          <div className="section-card">
            <div className="section-title">
              <span>路由分支规则</span>
              {!readOnly && (
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => {
                    const cases = [...(selectedNode.config.cases || [])];
                    cases.push({ handle: `case_${cases.length + 1}`, label: "新分支", expr: "inputs.value > 0" });
                    patchConfig({ cases });
                  }}
                >
                  <Plus size={11} />
                  <span>加分支</span>
                </button>
              )}
            </div>
            {(selectedNode.config.cases || []).map((c: any, idx: number) => (
              <div
                key={idx}
                style={{
                  padding: 8,
                  borderRadius: "var(--radius-card)",
                  background: "var(--bg-input)",
                  border: "1px solid var(--border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div className="field-row">
                  <input
                    className="input mono"
                    disabled={readOnly}
                    placeholder="handle"
                    value={c.handle || ""}
                    onChange={(e) => {
                      const cases = [...(selectedNode.config.cases || [])];
                      cases[idx] = { ...cases[idx], handle: e.target.value };
                      patchConfig({ cases });
                    }}
                  />
                  <input
                    className="input"
                    disabled={readOnly}
                    placeholder="名称"
                    value={c.label || ""}
                    onChange={(e) => {
                      const cases = [...(selectedNode.config.cases || [])];
                      cases[idx] = { ...cases[idx], label: e.target.value };
                      patchConfig({ cases });
                    }}
                  />
                </div>
                <input
                  className="input mono"
                  disabled={readOnly}
                  placeholder="inputs.diff_count > 0"
                  value={c.expr || ""}
                  onChange={(e) => {
                    const cases = [...(selectedNode.config.cases || [])];
                    cases[idx] = { ...cases[idx], expr: e.target.value };
                    patchConfig({ cases });
                  }}
                />
              </div>
            ))}
            <div className="field-group">
              <span className="field-label">默认分支句柄 (default_handle)</span>
              <input
                className="input mono"
                disabled={readOnly}
                value={selectedNode.config.default_handle || "false"}
                onChange={(e) => patchConfig({ default_handle: e.target.value })}
              />
            </div>
          </div>
        )}

        {/* Generic Input Data Bindings for all non-input nodes */}
        {selectedNode.kind !== "input" && (
          <div className="section-card">
            <div className="section-title">上游数据绑定</div>
            {Object.entries(selectedNode.inputs || {}).map(([k, v]) => {
              const strVal = typeof v === "string" ? v : JSON.stringify(v);
              const friendly = friendlyBindingLabel(k, selectedNode.input_ports);
              return (
                <div key={k} className="field-group">
                  <div className="field-label">
                    <span className="var-binding-label">
                      <span className="var-binding-title">{friendly}</span>
                      {friendly !== k && <span className="var-binding-key mono">{k}</span>}
                    </span>
                    {!readOnly && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        title="移除此绑定"
                        onClick={() => {
                          const next = { ...selectedNode.inputs };
                          delete next[k];
                          patchNode((n) => ({ ...n, inputs: next }));
                        }}
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                  <VariableExprPicker
                    value={strVal}
                    catalog={variableCatalog}
                    activeGraph={activeGraph}
                    disabled={readOnly}
                    placeholder="点击选择上游输出"
                    onChange={(nextVal) =>
                      patchNode((n) => ({ ...n, inputs: { ...n.inputs, [k]: nextVal } }))
                    }
                  />
                </div>
              );
            })}
            {!readOnly && (() => {
              const unboundPorts = (selectedNode.input_ports || []).filter(
                (p) => p.key && !(p.key in (selectedNode.inputs || {}))
              );
              return unboundPorts.length > 0 ? (
                <div className="var-quick-bind-row">
                  {unboundPorts.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      className="var-quick-bind-btn"
                      onClick={() =>
                        patchNode((n) => ({ ...n, inputs: { ...n.inputs, [p.key]: "" } }))
                      }
                    >
                      <Plus size={10} />
                      <span>绑定 {p.label || p.key}</span>
                    </button>
                  ))}
                </div>
              ) : null;
            })()}
            {!readOnly && (
              <div className="field-row">
                <input
                  className="input mono"
                  placeholder="新增自定义输入键"
                  value={newBindingKey}
                  onChange={(e) => setNewBindingKey(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  title="添加输入绑定"
                  onClick={() => {
                    const k = newBindingKey.trim();
                    if (!k) return;
                    patchNode((n) => ({ ...n, inputs: { ...n.inputs, [k]: "" } }));
                    setNewBindingKey("");
                  }}
                >
                  <Plus size={12} />
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </InspectorWrap>
  );
};
