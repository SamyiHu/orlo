import React, { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Check,
  Eye,
  Inbox,
  RefreshCw,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type { InboxItem } from "../types";
import { BotsMonitorView } from "./BotsMonitorView";
import { DailyWorkbench } from "./DailyWorkbench";

const KIND_META: Record<string, { label: string; badge: string }> = {
  waiting_human: { label: "L2 人工确认门", badge: "badge-amber" },
  pending_board_decision: { label: "联席评审呈批", badge: "badge-amber" },
  pending_permission: { label: "Agent 操作授权", badge: "badge-danger" },
  pending_proposal: { label: "知识进化提案", badge: "badge-violet" },
  bot_alert: { label: "Bot 异常告警", badge: "badge-rose" },
};

export const InboxView: React.FC = () => {
  const showToast = useRunStore((s) => s.showToast);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const refreshRuns = useRunStore((s) => s.refreshRuns);
  const selectRun = useRunStore((s) => s.selectRun);

  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const setMode = useGraphStore((s) => s.setMode);
  const loadGraph = useGraphStore((s) => s.loadGraph);

  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const openWindow = useWindowStore((s) => s.openWindow);

  const [items, setItems] = useState<InboxItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [kindFilter, setKindFilter] = useState<
    "all" | "waiting_human" | "pending_board_decision" | "pending_permission" | "pending_proposal"
  >("all");

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getInbox();
      setItems(res.items || []);
      void refreshOverview();
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleGate = async (runId: string, approve: boolean) => {
    try {
      await api.approveGate(runId, {
        decision: approve ? "approve" : "reject",
        note: approve ? "Approved from Inbox" : "Rejected from Inbox",
      });
      showToast(approve ? `已批准 ${runId} 继续执行` : `已拒绝并中止 ${runId}`, "ok");
      void refreshRuns();
      await load();
    } catch (err: any) {
      showToast(err?.message || "操作失败", "error");
    }
  };

  const handleProposal = async (proposalId: string, accept: boolean) => {
    try {
      await api.reviewProposal(
        proposalId,
        accept,
        accept ? "Accepted from Inbox" : "Rejected from Inbox"
      );
      showToast(accept ? "进化提案已合并写入" : "进化提案已驳回", "ok");
      await load();
    } catch (err: any) {
      showToast(err?.message || "操作失败", "error");
    }
  };

  const handlePerm = async (
    sessionId: string,
    requestId: string,
    optionId?: string,
    cancelled = false
  ) => {
    try {
      await api.resolvePermission(sessionId, requestId, optionId, cancelled);
      showToast(cancelled ? "已拒绝权限请求" : "已授权操作", "ok");
      await load();
    } catch (err: any) {
      showToast(err?.message || "权限操作失败", "error");
    }
  };

  const handleBoardDecision = async (
    programId: string,
    reviewId: string,
    approve: boolean,
    optionId?: string
  ) => {
    try {
      await api.decideProgramBoard(programId, reviewId, {
        approve,
        selected_option_id: optionId,
        note: approve ? "在待办审批中人工签批采纳" : "在待办审批中人工驳回",
      });
      showToast(approve ? "联席评审呈批已签批采纳" : "联席评审呈批已驳回", "ok");
      await load();
    } catch (err: any) {
      showToast(err?.message || "签批操作失败", "error");
    }
  };

  const jumpToRun = async (runId: string) => {
    const rec = await selectRun(runId);
    if (rec?.workflow_id) {
      await loadGraph(rec.workflow_id);
    }
    setMode("run");
    setActiveTab("studio");
  };

  const reviewGate = async (item: InboxItem) => {
    if (!item.run_id) return;
    const rec = await selectRun(item.run_id);
    const stepId =
      item.step_id ||
      rec?.current_step_id ||
      rec?.steps?.find((s) => s.status === "WAITING_HUMAN")?.step_id;
    if (!stepId) {
      await jumpToRun(item.run_id);
      return;
    }
    const stepName = rec?.steps?.find((s) => s.step_id === stepId)?.name || stepId;
    openWindow({
      id: `gate:${item.run_id}:${stepId}`,
      kind: "gate",
      title: `人工审核门 · ${stepName}`,
      runId: item.run_id,
      stepId,
      w: 760,
      h: 640,
    });
  };

  const jumpToThread = (sessionId: string) => {
    selectThread(sessionId);
    setActiveTab("threads");
  };

  const visibleItems = kindFilter === "all" ? items : items.filter((it) => it.kind === kindFilter);

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">待办审批</h2>
            <p className="ade-clean-subtitle">
              工作流人工确认门、操作授权、优化提案与自动化告警都会汇聚于此（当前 {items.length} 项）。
            </p>
          </div>
          <div className="ade-clean-actions">
            <div className="ade-pill-tabs" role="tablist" aria-label="筛选待办类型">
              {([
                ["all", "全部"],
                ["waiting_human", "人工门禁"],
                ["pending_board_decision", "联席呈批"],
                ["pending_permission", "操作授权"],
                ["pending_proposal", "进化提案"],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={kindFilter === key}
                  className={`ade-pill-tab ${kindFilter === key ? "active" : ""}`}
                  onClick={() => setKindFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-sm btn-secondary" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              <span>{loading ? "刷新中..." : "刷新"}</span>
            </button>
          </div>
        </div>

        {visibleItems.length === 0 ? (
          <div className="bot-empty-panel">
            <div className="bot-empty-icon">
              <Inbox size={18} />
            </div>
            <div className="bot-empty-title">{kindFilter === "all" ? "当前没有待处理事项" : "该分类下暂无待处理事项"}</div>
            <p className="bot-empty-desc">
              当工作流触发人工确认门，或 Agent 请求写文件/执行命令权限时，审批项会自动出现在这里。
            </p>
          </div>
        ) : (
        <div className="ade-list-stack">
          {visibleItems.map((item) => {
            const meta = KIND_META[item.kind] || { label: item.kind, badge: "" };
            return (
              <div key={item.id} className="info-card ade-inbox-card">
                <div className="ade-card-top">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <span className={`badge ${meta.badge}`}>{meta.label}</span>
                    <span style={{ fontWeight: 600, fontSize: 13.5 }}>{item.title}</span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)", flexShrink: 0 }}>
                    {item.created_at ? item.created_at.replace("T", " ").slice(0, 19) : ""}
                  </span>
                </div>

                {item.summary && (
                  <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55 }}>
                    {item.summary}
                  </div>
                )}

                <div className="ade-card-actions">
                  {item.kind === "waiting_human" && item.run_id && (
                    <>
                      <button
                        type="button"
                        className="btn btn-xs btn-amber"
                        onClick={() => void reviewGate(item)}
                      >
                        <Eye size={12} />
                        <span>审阅交付物</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-primary"
                        onClick={() => void handleGate(item.run_id!, true)}
                      >
                        <Check size={12} />
                        <span>批准 L2 放行</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        onClick={() => void handleGate(item.run_id!, false)}
                      >
                        <X size={12} />
                        <span>拒绝中止</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => void jumpToRun(item.run_id!)}
                      >
                        <ArrowUpRight size={12} />
                        <span>查看运行画布</span>
                      </button>
                    </>
                  )}
                  {item.kind === "pending_proposal" && item.proposal_id && (
                    <>
                      <button
                        type="button"
                        className="btn btn-xs btn-primary"
                        onClick={() => void handleProposal(item.proposal_id!, true)}
                      >
                        <Check size={12} />
                        <span>合并提案</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        onClick={() => void handleProposal(item.proposal_id!, false)}
                      >
                        <X size={12} />
                        <span>驳回</span>
                      </button>
                    </>
                  )}
                  {item.kind === "pending_board_decision" && item.program_id && item.review_id && (
                    <>
                      {(item.options || []).slice(0, 2).map((opt) => (
                        <button
                          key={opt.optionId}
                          type="button"
                          className="btn btn-xs btn-primary"
                          onClick={() =>
                            void handleBoardDecision(item.program_id!, item.review_id!, true, opt.optionId)
                          }
                        >
                          <Check size={12} />
                          <span>采纳 · {opt.name.slice(0, 18)}</span>
                        </button>
                      ))}
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        onClick={() =>
                          void handleBoardDecision(item.program_id!, item.review_id!, false)
                        }
                      >
                        <X size={12} />
                        <span>驳回</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => setActiveTab("programs")}
                      >
                        <ArrowUpRight size={12} />
                        <span>打开统筹总表</span>
                      </button>
                    </>
                  )}
                  {item.kind === "pending_permission" && item.session_id && item.request_id && (
                    <>
                      {(item.options || []).map((opt) => (
                        <button
                          key={opt.optionId}
                          type="button"
                          className="btn btn-xs btn-primary"
                          onClick={() =>
                            void handlePerm(item.session_id!, item.request_id!, opt.optionId, false)
                          }
                        >
                          {opt.name}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        onClick={() =>
                          void handlePerm(item.session_id!, item.request_id!, undefined, true)
                        }
                      >
                        <X size={12} />
                        <span>拒绝</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => jumpToThread(item.session_id!)}
                      >
                        <ArrowUpRight size={12} />
                        <span>打开会话</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        )}
      </div>
    </div>
  );
};

// Re-export DailyWorkbench as ThreadsView and BotsMonitorView as BotsView
export const ThreadsView = DailyWorkbench;
export const BotsView = BotsMonitorView;
