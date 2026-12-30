import React from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import {
  AlertCircle,
  Blocks,
  Compass,
  GitBranch,
  HeartPulse,
  Layers,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SquareTerminal,
  Terminal,
  Bot,
} from "lucide-react";
import type { GraphNode, NodeKind, StepRecord } from "../types";
import { useI18n } from "../i18n";
import { useRunStore } from "../stores/runStore";
import { resolveProviderDisplayName } from "../utils/providerIdentity";

export interface LiveNodeActivity {
  statusText: string;
  toolCount: number;
  pendingPerms: number;
  resolvedProvider?: string;
}

export interface WorkflowFlowNodeData extends Record<string, unknown> {
  node: GraphNode;
  step?: StepRecord;
  errorCount: number;
  liveSessionId?: string;
  liveActivity?: LiveNodeActivity;
  runParams?: Record<string, unknown>;
  isRunMode: boolean;
  recentlyPatched?: boolean;
  onOpenAcp?: (nodeId: string, providerId: string, sessionId?: string, titleOverride?: string) => void;
  onOpenGate?: (nodeId: string) => void;
}

const KIND_META: Record<NodeKind, { label: string; enLabel: string; color: string; bg: string; icon: React.FC<{ size?: number }> }> = {
  input: { label: "前置输入", enLabel: "Input", color: "var(--accent)", bg: "var(--accent-soft)", icon: SlidersHorizontal },
  script: { label: "脚本", enLabel: "Script", color: "var(--cyan)", bg: "var(--cyan-soft)", icon: Terminal },
  mcp_tool: { label: "MCP 工具", enLabel: "MCP Tool", color: "var(--text-secondary)", bg: "var(--bg-elevated)", icon: Blocks },
  agent_skill: { label: "AI / Skill", enLabel: "AI / Skill", color: "var(--violet)", bg: "var(--violet-soft)", icon: Sparkles },
  agent_router: { label: "AI 规划路由", enLabel: "AI Router", color: "var(--rose)", bg: "var(--rose-soft)", icon: Compass },
  gate: { label: "确认门", enLabel: "Gate", color: "var(--amber)", bg: "var(--amber-soft)", icon: ShieldCheck },
  condition: { label: "条件路由", enLabel: "Condition", color: "var(--emerald)", bg: "var(--emerald-soft)", icon: GitBranch },
  foreach: { label: "AI 并行扇出", enLabel: "AI Fan-Out", color: "var(--teal)", bg: "var(--teal-soft)", icon: Layers },
  bot_unit: { label: "Bot 单元", enLabel: "Bot Unit", color: "var(--accent)", bg: "var(--accent-soft)", icon: Bot },
};

const STATUS_BADGE: Record<string, { label: string; enLabel: string; cls: string }> = {
  PENDING: { label: "待执行", enLabel: "Pending", cls: "" },
  RUNNING: { label: "运行中", enLabel: "Running", cls: "badge-accent" },
  SUCCEEDED: { label: "通过", enLabel: "Passed", cls: "badge-emerald" },
  WAITING_HUMAN: { label: "待审核", enLabel: "Needs Review", cls: "badge-amber" },
  WAITING_AI: { label: "待干预", enLabel: "Waiting AI", cls: "badge-danger" },
  FAILED: { label: "失败", enLabel: "Failed", cls: "badge-danger" },
  SKIPPED: { label: "已跳过", enLabel: "Skipped", cls: "" },
  REJECTED: { label: "已拒绝", enLabel: "Rejected", cls: "badge-danger" },
  CANCELLED: { label: "已中止", enLabel: "Cancelled", cls: "" },
};

export const WorkflowNodeCard: React.FC<NodeProps> = ({ data, selected }) => {
  const { isEn, pick } = useI18n();
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);
  const {
    node,
    step,
    errorCount,
    liveSessionId,
    liveActivity,
    runParams,
    isRunMode,
    recentlyPatched,
    onOpenAcp,
    onOpenGate,
  } = data as WorkflowFlowNodeData;
  const meta = KIND_META[node.kind] || KIND_META.script;
  const Icon = meta.icon;
  const stBadge = step ? STATUS_BADGE[step.status] : null;

  const branchHandles: Array<{ handle: string; label: string }> =
    node.kind === "condition"
      ? [
          ...(Array.isArray(node.config?.cases)
            ? node.config.cases.map((c: any) => ({
                handle: String(c.handle || "true"),
                label: String(c.label || c.handle || "true"),
              }))
            : []),
          {
            handle: String(node.config?.default_handle || "false"),
            label: String(node.config?.default_handle || "default"),
          },
        ]
      : node.kind === "agent_router"
      ? Array.isArray(node.config?.routes) && node.config.routes.length > 0
        ? node.config.routes.map((r: any) => ({
            handle: String(r.handle || "default"),
            label: String(r.label || r.handle || "default"),
          }))
        : [{ handle: String(node.config?.default_handle || "default"), label: "default" }]
      : [];

  const skills: string[] =
    node.kind === "agent_skill" || node.kind === "agent_router" || node.kind === "foreach"
      ? node.config?.skills || []
      : [];
  const rawProviderId: string =
    node.config?.provider_id || node.config?.self_heal?.provider_id || "agy-acp";
  const roleLabel: string =
    node.kind === "agent_skill" || node.kind === "agent_router"
      ? String(step?.output?.role || node.config?.role || "").trim()
      : "";
  const resolvedProviderLabel: string = (() => {
    const fromStep = String(step?.output?.resolved_provider || liveActivity?.resolvedProvider || "").trim();
    if (fromStep) return resolveProviderDisplayName(fromStep, acpProviders, isEn);
    if (rawProviderId.includes("{{")) {
      const fromRunParam = String(runParams?.ai_provider || "").trim();
      if (fromRunParam && fromRunParam !== "role" && fromRunParam !== "auto") {
        return resolveProviderDisplayName(fromRunParam, acpProviders, isEn);
      }
      return pick("按角色路由", "role-routed");
    }
    if (rawProviderId === "role" || rawProviderId === "auto") {
      return pick("按角色路由", "role-routed");
    }
    return resolveProviderDisplayName(rawProviderId, acpProviders, isEn);
  })();
  const providerId: string =
    String(step?.output?.resolved_provider || liveActivity?.resolvedProvider || "").trim() ||
    (!rawProviderId.includes("{{") && rawProviderId !== "role" ? rawProviderId : "agy-acp");
  const isStrictReadonly =
    (node.kind === "agent_skill" || node.kind === "agent_router") &&
    (step?.output?.writable === false || node.config?.writable === false);
  const providerPool: string[] = Array.isArray(node.config?.provider_pool) ? node.config.provider_pool : [];
  const fieldsCount: number = node.kind === "input" ? (node.config?.fields || []).length : 0;
  const reworkCount = step?.rework_count || 0;
  const maxReworks = Number(node.config?.max_reworks ?? 5);
  const selfHealEnabled = Boolean(node.config?.self_heal?.enabled);
  const healedRounds = Number(step?.output?.heal_rounds || 0);
  const aiPrereviewEnabled = Boolean(node.config?.ai_prereview?.enabled);
  const subSessions: Array<any> = Array.isArray(step?.output?.sub_sessions) ? step.output.sub_sessions : [];
  const chosenBranch = step?.output?.branch ? String(step.output.branch) : "";

  const canOpenAcp =
    isRunMode &&
    onOpenAcp &&
    (node.kind === "agent_skill" ||
      node.kind === "agent_router" ||
      healedRounds > 0 ||
      step?.status === "WAITING_AI" ||
      step?.status === "FAILED");
  const canOpenGate = isRunMode && onOpenGate && node.kind === "gate" && step?.status === "WAITING_HUMAN";

  return (
    <div
      className={`wf-node kind-${node.kind} ${branchHandles.length > 0 ? "has-branch-handles" : ""} ${selected ? "selected" : ""} ${recentlyPatched ? "recently-patched" : ""} ${step ? `status-${step.status}` : ""}`}
    >
      {errorCount > 0 && (
        <div className="wf-node-err-badge" title={`${errorCount} 项静态校验错误`}>
          <AlertCircle size={12} />
        </div>
      )}

      {node.kind !== "input" && <Handle type="target" position={Position.Left} id="in" />}

      <div className="wf-node-head" style={{ background: meta.bg }}>
        <div className="wf-node-kind" style={{ color: meta.color }}>
          <Icon size={13} />
          <span>{isEn ? meta.enLabel : meta.label}</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {node.risk === "L2" && (
            <span className="badge badge-amber" style={{ height: 18, fontSize: 10 }}>
              L2
            </span>
          )}
          {stBadge && (
            <span className={`badge ${stBadge.cls}`} style={{ height: 18, fontSize: 10 }}>
              {isEn ? stBadge.enLabel : stBadge.label}
            </span>
          )}
        </div>
      </div>

      <div className="wf-node-body">
        <div className="wf-node-title">{node.name}</div>

        <div className="wf-node-meta">
          <span className="badge mono" style={{ height: 18, fontSize: 10 }}>
            {node.id}
          </span>
          {node.kind === "input" && (
            <span className="badge" style={{ height: 18, fontSize: 10 }}>
              {pick(`${fieldsCount} 项参数`, `${fieldsCount} params`)}
            </span>
          )}
          {(node.kind === "agent_skill" || node.kind === "agent_router") && (
            <span className="badge badge-violet mono" style={{ height: 18, fontSize: 10 }}>
              {roleLabel ? `${roleLabel} · ${resolvedProviderLabel}` : resolvedProviderLabel}
            </span>
          )}
          {isStrictReadonly && (
            <span className="badge" style={{ height: 18, fontSize: 10 }}>
              {pick("只读", "Read-only")}
            </span>
          )}
          {node.kind === "foreach" && (
            <span className="badge badge-teal" style={{ height: 18, fontSize: 10 }}>
              {node.config?.max_concurrency || 3}x 并发 ·{" "}
              {providerPool.length >= 2 ? `多 Harness (${providerPool.length})` : providerId}
            </span>
          )}
          {node.kind === "bot_unit" && (
            <>
              <span className="badge badge-accent mono" style={{ height: 18, fontSize: 10 }}>
                {String(node.config?.bot_type || "worker")}
              </span>
              <span className="badge" style={{ height: 18, fontSize: 10 }}>
                {String(node.config?.autonomy || "bounded_auto")}
              </span>
              <span className="badge mono" style={{ height: 18, fontSize: 10 }}>
                D{Number(node.config?.max_depth ?? 3)}·F{Number(node.config?.max_fanout ?? 5)}
              </span>
              {Array.isArray(node.config?.tool_packs) && node.config.tool_packs.length > 0 && (
                <span className="badge badge-violet" style={{ height: 18, fontSize: 10 }}>
                  {node.config.tool_packs.length} 工具包
                </span>
              )}
            </>
          )}
          {selfHealEnabled && (
            <span
              className={`badge ${healedRounds > 0 ? "badge-emerald" : "badge-violet"}`}
              style={{ height: 18, fontSize: 10 }}
            >
              <HeartPulse size={10} />
              <span>{healedRounds > 0 ? `已自愈 ${healedRounds} 轮` : "AI 自愈"}</span>
            </span>
          )}
          {aiPrereviewEnabled && (
            <span className="badge badge-violet" style={{ height: 18, fontSize: 10 }}>
              <Sparkles size={10} />
              <span>AI 预审</span>
            </span>
          )}
          {chosenBranch && node.kind === "agent_router" && (
            <span className="badge badge-rose mono" style={{ height: 18, fontSize: 10 }}>
              → {chosenBranch}
            </span>
          )}
          {skills.length > 0 && (
            <span className="badge" style={{ height: 18, fontSize: 10 }}>
              {skills.length > 1 ? `${skills[0]} +${skills.length - 1}` : skills[0]}
            </span>
          )}
          {step?.duration_ms != null && (
            <span className="badge mono" style={{ height: 18, fontSize: 10 }}>
              {step.duration_ms}ms
            </span>
          )}
          {reworkCount > 0 && (
            <span className="badge badge-amber" style={{ height: 18, fontSize: 10 }}>
              <RotateCcw size={10} />
              {reworkCount}/{maxReworks}
            </span>
          )}
        </div>

        {/* Parallel Swarm live sub-worker session chips */}
        {isRunMode && node.kind === "foreach" && subSessions.length > 0 && onOpenAcp && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, paddingTop: 4, borderTop: "1px solid var(--border)" }}>
            {subSessions.map((sub) => (
              <button
                key={sub.session_id}
                type="button"
                className="btn btn-xs nodrag nopan"
                title={`打开并行子 Agent「${sub.label}」(${sub.provider_id || providerId}) 的 ACP 终端`}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAcp(
                    sub.step_id || node.id,
                    sub.provider_id || providerId,
                    sub.session_id,
                    `Swarm · ${sub.label} (${sub.provider_id || providerId})`
                  );
                }}
              >
                <span className={`dot ${sub.status === "SUCCEEDED" ? "online" : "error"}`} />
                <span className="mono">{sub.item_id}</span>
              </button>
            ))}
          </div>
        )}

        {/* Live in-node AI subagent activity ticker (eliminates black-box waiting) */}
        {isRunMode &&
          (node.kind === "agent_skill" || node.kind === "agent_router") &&
          step?.status === "RUNNING" && (
            <div
              className={`wf-node-live-strip ${(liveActivity?.pendingPerms || 0) > 0 ? "is-perm-wait" : ""}`}
            >
              <span
                className={`wf-node-live-dot ${(liveActivity?.pendingPerms || 0) > 0 ? "amber" : ""}`}
              />
              <span
                className="wf-node-live-text"
                title={liveActivity?.statusText || pick("子代理正在执行节点任务…", "Subagent executing node task…")}
              >
                {liveActivity?.statusText || pick("子代理正在执行节点任务…", "Subagent executing node task…")}
              </span>
              {(liveActivity?.toolCount || 0) > 0 && (
                <span className="wf-node-live-count mono">
                  {pick(`${liveActivity!.toolCount} 步`, `${liveActivity!.toolCount} ops`)}
                </span>
              )}
            </div>
          )}

        {(canOpenAcp || canOpenGate) && (
          <div className="wf-node-actions">
            {canOpenGate && (
              <button
                type="button"
                className="btn btn-xs btn-amber nodrag nopan"
                style={{ flex: 1 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenGate(node.id);
                }}
              >
                <ShieldCheck size={12} />
                <span>{pick("打开审核门", "Review Gate")}</span>
              </button>
            )}
            {canOpenAcp && (
              <button
                type="button"
                className={`btn btn-xs ${
                  (liveActivity?.pendingPerms || 0) > 0
                    ? "btn-amber"
                    : step?.status === "RUNNING"
                      ? "btn-primary"
                      : "btn-secondary"
                } nodrag nopan`}
                style={{ flex: 1 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAcp(
                    node.id,
                    providerId,
                    liveSessionId || step?.output?.session_id || step?.suspend_payload?.snapshot?.session_id
                  );
                }}
              >
                <Bot size={12} />
                <span>
                  {(liveActivity?.pendingPerms || 0) > 0
                    ? pick("处理权限确认", "Approve Permission")
                    : healedRounds > 0
                      ? pick("查看自愈子代理", "Inspect Self-Heal")
                      : step?.status === "RUNNING"
                        ? pick("查看子代理 · 实时", "Inspect Subagent · Live")
                        : pick("查看子代理记录", "Subagent Trace")}
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Output handles */}
      {branchHandles.length > 0 ? (
        branchHandles.map((h, idx) => {
          const pct = Math.round(((idx + 1) / (branchHandles.length + 1)) * 100);
          return (
            <React.Fragment key={h.handle}>
              <span
                className="wf-branch-handle-tag mono"
                style={{ top: `${pct}%` }}
                title={`分支端口: ${h.label} (${h.handle})`}
              >
                {h.label}
              </span>
              <Handle
                type="source"
                position={Position.Right}
                id={h.handle}
                title={`分支: ${h.label}`}
                style={{ top: `${pct}%` }}
              />
            </React.Fragment>
          );
        })
      ) : (
        <Handle type="source" position={Position.Right} id="out" />
      )}

      {/* Gate rework output handle on bottom */}
      {node.kind === "gate" && (
        <Handle
          type="source"
          position={Position.Bottom}
          id="rework"
          className="handle-rework"
          title="从此处拖出打回重做边 (rework)"
        />
      )}
    </div>
  );
};
