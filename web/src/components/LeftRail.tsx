import React from "react";
import {
  Blocks,
  Bot,
  Compass,
  FilePlus2,
  GitBranch,
  Layers,
  PanelLeftClose,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import type { NodeKind, RunStatus } from "../types";

const PALETTE_ITEMS: Array<{
  kind: NodeKind;
  title: string;
  desc: string;
  color: string;
  icon: React.FC<{ size?: number }>;
}> = [
  { kind: "bot_unit", title: "Bot 单元", desc: "递归/自蔓延/热控", color: "var(--accent)", icon: Bot },
  { kind: "agent_router", title: "AI 规划路由", desc: "动态决策与拆任务", color: "var(--rose)", icon: Compass },
  { kind: "foreach", title: "AI 并行扇出", desc: "多 Agent 并发聚合", color: "var(--teal)", icon: Layers },
  { kind: "agent_skill", title: "AI / Skill", desc: "ACP 受控推理", color: "var(--violet)", icon: Sparkles },
  { kind: "gate", title: "人工确认门", desc: "L2 预审与打回", color: "var(--amber)", icon: ShieldCheck },
  { kind: "input", title: "前置输入", desc: "表单与文件绑定", color: "var(--accent)", icon: SlidersHorizontal },
  { kind: "script", title: "确定性脚本", desc: "零 LLM + AI 自愈", color: "var(--cyan)", icon: Terminal },
  { kind: "condition", title: "条件路由", desc: "表达式分支", color: "var(--emerald)", icon: GitBranch },
  { kind: "mcp_tool", title: "MCP 工具", desc: "调用插件能力", color: "var(--text-secondary)", icon: Blocks },
];

function statusDotClass(status: RunStatus): string {
  if (status === "SUCCEEDED") return "online";
  if (status === "RUNNING") return "running";
  if (status === "WAITING_HUMAN" || status === "WAITING_AI") return "warn";
  if (status === "FAILED" || status === "REJECTED") return "error";
  return "";
}

function statusShortLabel(status: RunStatus): string {
  const map: Record<RunStatus, string> = {
    PENDING: "排队",
    RUNNING: "运行中",
    WAITING_AI: "待 AI",
    WAITING_HUMAN: "待人工",
    SUCCEEDED: "完成",
    FAILED: "失败",
    REJECTED: "已拒绝",
    CANCELLED: "已中止",
  };
  return map[status] || status;
}

export const LeftRail: React.FC<{ onCollapse?: () => void; autoCollapseOnAdd?: boolean }> = ({
  onCollapse,
  autoCollapseOnAdd = false,
}) => {
  const mode = useGraphStore((s) => s.mode);
  const setMode = useGraphStore((s) => s.setMode);
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const setGraphFromSnapshot = useGraphStore((s) => s.setGraphFromSnapshot);
  const createBlankGraph = useGraphStore((s) => s.createBlankGraph);
  const addNode = useGraphStore((s) => s.addNode);

  const overview = useRunStore((s) => s.overview);
  const runs = useRunStore((s) => s.runs);
  const runSearch = useRunStore((s) => s.runSearch);
  const setRunSearch = useRunStore((s) => s.setRunSearch);
  const activeRun = useRunStore((s) => s.activeRun);
  const selectRun = useRunStore((s) => s.selectRun);
  const deleteRun = useRunStore((s) => s.deleteRun);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const setSkillImportOpen = useRunStore((s) => s.setSkillImportOpen);
  const reloadWorkflows = useRunStore((s) => s.reloadWorkflows);

  const workflows = overview?.workflows || [];

  const handleOpenRun = async (runId: string) => {
    setMode("run");
    const run = await selectRun(runId);
    if (run?.graph_snapshot) {
      setGraphFromSnapshot(run.graph_snapshot);
    } else if (run?.workflow_id) {
      await loadGraph(run.workflow_id);
    }
  };

  return (
    <aside className="left-rail">
      {/* Node Palette (Build Mode) OR Runs List (Run Mode) — workflow switching lives in AppSidebar */}
      {mode === "build" ? (
        <div className="rail-section grow">
          <div className="rail-header">
            <span>节点组件库</span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="新建空白画布"
                onClick={createBlankGraph}
              >
                <FilePlus2 size={13} />
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="从本地 Skill 导入"
                onClick={() => setSkillImportOpen(true)}
              >
                <Upload size={13} />
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="热重载工作流目录"
                onClick={() => void reloadWorkflows()}
              >
                <RefreshCw size={12} />
              </button>
              {onCollapse && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title="收起组件库"
                  aria-label="收起组件库"
                  onClick={onCollapse}
                >
                  <PanelLeftClose size={13} />
                </button>
              )}
            </div>
          </div>
          <div style={{ padding: "4px 10px 2px", fontSize: 10.5, color: "var(--text-subtle)" }}>
            拖拽或点击添加节点到画布
          </div>
          <div style={{ overflowY: "auto", flex: 1 }}>
            <div className="palette-grid">
              {PALETTE_ITEMS.map((item) => {
                const Icon = item.icon;
                const disabled = !activeGraph?.editable;
                return (
                  <div
                    key={item.kind}
                    className="palette-item"
                    draggable={!disabled}
                    style={disabled ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                    onDragStart={(e) => {
                      if (disabled) return;
                      e.dataTransfer.setData("application/workflow-node-kind", item.kind);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                    onClick={() => {
                      if (!disabled) {
                        addNode(item.kind);
                        if (autoCollapseOnAdd) onCollapse?.();
                      }
                    }}
                  >
                    <span className="palette-item-icon" style={{ color: item.color }}>
                      <Icon size={14} />
                    </span>
                    <div className="palette-item-text">
                      <div className="palette-item-title" title={item.title}>
                        {item.title}
                      </div>
                      <div className="palette-item-desc" title={item.desc}>
                        {item.desc}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

          </div>
        </div>
      ) : (
        <div className="rail-section grow" style={{ borderTop: "1px solid var(--border)" }}>
          <div className="rail-header">
            <span>运行记录 ({runs.length})</span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              {activeGraph && (
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() => openLaunchModal(activeGraph.id)}
                >
                  <Play size={11} />
                  <span>新建运行</span>
                </button>
              )}
              {onCollapse && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title="收起运行记录"
                  aria-label="收起运行记录"
                  onClick={onCollapse}
                >
                  <PanelLeftClose size={13} />
                </button>
              )}
            </div>
          </div>

          <div style={{ padding: "8px 8px 4px" }}>
            <div style={{ position: "relative" }}>
              <Search
                size={13}
                style={{
                  position: "absolute",
                  left: 9,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-subtle)",
                }}
              />
              <input
                className="input"
                style={{ paddingLeft: 28, height: 28, fontSize: 12 }}
                placeholder="搜索 run_id 或工作流..."
                value={runSearch}
                onChange={(e) => setRunSearch(e.target.value)}
              />
            </div>
          </div>

          <div className="rail-scroll">
            {runs.length === 0 && (
              <div style={{ padding: "18px 10px", textAlign: "center", color: "var(--text-subtle)", fontSize: 12 }}>
                暂无运行记录
              </div>
            )}
            {runs.map((r) => {
              const selected = activeRun?.run_id === r.run_id;
              return (
                <div
                  key={r.run_id}
                  className={`wf-item ${selected ? "active" : ""}`}
                  onClick={() => void handleOpenRun(r.run_id)}
                >
                  <div className="wf-item-main">
                    <div className="wf-item-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span className={`dot ${statusDotClass(r.status)}`} />
                      <span className="mono" style={{ fontSize: 11.5 }}>
                        {r.run_id}
                      </span>
                    </div>
                    <div className="wf-item-sub">
                      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {r.workflow_id}
                      </span>
                      <span style={{ flexShrink: 0 }}>·</span>
                      <span style={{ whiteSpace: "nowrap", flexShrink: 0 }}>{statusShortLabel(r.status)}</span>
                      {r.duration_ms != null && (
                        <span style={{ whiteSpace: "nowrap", flexShrink: 0 }}>· {r.duration_ms}ms</span>
                      )}
                    </div>
                  </div>
                  {r.status !== "RUNNING" && (
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      title="删除此运行记录"
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteRun(r.run_id);
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
};
