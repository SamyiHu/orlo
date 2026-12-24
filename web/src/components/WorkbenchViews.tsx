import React, { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Check,
  CheckCheck,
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
import type { InboxItem, ProposalRecord } from "../types";
import { BotsMonitorView } from "./BotsMonitorView";
import { DailyWorkbench } from "./DailyWorkbench";
import { HarnessProbeCard } from "./HarnessProbeCard";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";
import { useI18n } from "../i18n";

const KIND_RISK: Record<string, { badge: string; risk: "critical" | "high" | "info" }> = {
  waiting_human: { badge: "badge-amber", risk: "high" },
  pending_board_decision: { badge: "badge-amber", risk: "high" },
  pending_permission: { badge: "badge-danger", risk: "critical" },
  pending_proposal: { badge: "badge-violet", risk: "info" },
  bot_failed: { badge: "badge-danger", risk: "critical" },
  bot_alert: { badge: "badge-rose", risk: "critical" },
};

export const InboxView: React.FC = () => {
  const { t, pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const refreshRuns = useRunStore((s) => s.refreshRuns);
  const selectRun = useRunStore((s) => s.selectRun);

  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const setMode = useGraphStore((s) => s.setMode);
  const loadGraph = useGraphStore((s) => s.loadGraph);

  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const openWindow = useWindowStore((s) => s.openWindow);

  type InboxFilterKind =
    | "all"
    | "waiting_human"
    | "pending_board_decision"
    | "pending_permission"
    | "pending_proposal"
    | "bot_failed";

  const [items, setItems] = useState<InboxItem[]>([]);
  const [proposalMap, setProposalMap] = useState<Record<string, ProposalRecord>>({});
  const [loading, setLoading] = useState(false);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<InboxFilterKind>(() => {
    try {
      const saved = window.sessionStorage.getItem("wf_inbox_filter") as InboxFilterKind | null;
      if (
        saved &&
        ["all", "waiting_human", "pending_board_decision", "pending_permission", "pending_proposal", "bot_failed"].includes(saved)
      ) {
        window.sessionStorage.removeItem("wf_inbox_filter");
        return saved;
      }
    } catch {
      // ignore
    }
    return "all";
  });

  useEffect(() => {
    const onOpenFilter = (e: Event) => {
      const next = (e as CustomEvent<InboxFilterKind>).detail;
      if (
        next &&
        ["all", "waiting_human", "pending_board_decision", "pending_permission", "pending_proposal", "bot_failed"].includes(next)
      ) {
        try {
          window.sessionStorage.removeItem("wf_inbox_filter");
        } catch {
          // ignore
        }
        setKindFilter(next);
      }
    };
    window.addEventListener("wf:open-inbox-filter", onOpenFilter);
    return () => window.removeEventListener("wf:open-inbox-filter", onOpenFilter);
  }, []);

  const load = async () => {
    setLoading(true);
    try {
      const [res, proposals] = await Promise.all([
        api.getInbox(),
        api.listProposals().catch(() => [] as ProposalRecord[]),
      ]);
      setItems(res.items || []);
      const pMap: Record<string, ProposalRecord> = {};
      for (const p of proposals) {
        if (p?.proposal_id) pMap[p.proposal_id] = p;
      }
      setProposalMap(pMap);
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

  const handleDismissAlert = async (botRunId?: string | null) => {
    const busyKey = botRunId || "__all__";
    setDismissingId(busyKey);
    try {
      const res = await api.dismissInboxAlert(
        botRunId ? { bot_run_id: botRunId } : { all_alerts: true }
      );
      showToast(
        botRunId
          ? "已确认并清除该异常提醒"
          : `已清除 ${res.dismissed || 0} 条异常提醒`,
        "ok"
      );
      await load();
    } catch (err: any) {
      showToast(err?.message || "清除提醒失败", "error");
    } finally {
      setDismissingId(null);
    }
  };

  const jumpToThread = (sessionId: string) => {
    selectThread(sessionId);
    setActiveTab("threads");
  };

  const botAlertCount = items.filter((it) => it.kind === "bot_failed").length;
  const visibleItems = kindFilter === "all" ? items : items.filter((it) => it.kind === kindFilter);

  return (
    <div className="secondary-view">
      <div className="ade-page-container ade-inbox-page">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">{t("inbox.title")}</h2>
            <p className="ade-clean-subtitle">
              {t("inbox.subtitle", { n: items.length })}
            </p>
          </div>
          <div className="ade-clean-actions">
            <SlidingIndicatorTrack activeKey={kindFilter} className="ade-pill-tabs" role="tablist" ariaLabel={t("inbox.title")}>
              {([
                ["all", t("inbox.filterAll")],
                ["waiting_human", t("inbox.filterGate")],
                ["pending_board_decision", t("inbox.filterBoard")],
                ["pending_permission", t("inbox.filterPerm")],
                ["pending_proposal", t("inbox.filterProposal")],
                ["bot_failed", t("inbox.filterAlert")],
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
            </SlidingIndicatorTrack>
            {botAlertCount > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                data-testid="inbox-dismiss-all-alerts-btn"
                disabled={dismissingId !== null}
                onClick={() => void handleDismissAlert(null)}
              >
                <CheckCheck size={13} />
                <span>{t("inbox.clearAllAlerts", { n: botAlertCount })}</span>
              </button>
            )}
            <button type="button" className="btn btn-sm btn-secondary" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              <span>{loading ? t("common.loading") : t("common.refresh")}</span>
            </button>
          </div>
        </div>

        {visibleItems.length === 0 ? (
          <div className="bot-empty-panel">
            <div className="bot-empty-icon">
              <Inbox size={18} />
            </div>
            <div className="bot-empty-title">
              {kindFilter === "all" ? t("inbox.emptyTitle") : pick("该分类下暂无待处理事项", "No items in this category")}
            </div>
            <p className="bot-empty-desc">
              {t("inbox.emptyDesc")}
            </p>
          </div>
        ) : (
        <div className="ade-list-stack">
          {visibleItems.map((item) => {
            const base = KIND_RISK[item.kind] || { badge: "", risk: "info" as const };
            const kindKey = `inbox.kind.${item.kind}` as any;
            const kindLabel = KIND_RISK[item.kind] ? t(kindKey) : item.kind;
            return (
              <article
                key={item.id}
                className={`info-card ade-inbox-card is-risk-${base.risk}`}
                data-inbox-kind={item.kind}
              >
                <div className="ade-card-top ade-inbox-card-top">
                  <div className="ade-inbox-title-group">
                    <span className={`badge ${base.badge}`}>{kindLabel}</span>
                    <h3 className="ade-inbox-title">{item.title}</h3>
                  </div>
                  <time className="mono ade-inbox-time">
                    {item.created_at ? item.created_at.replace("T", " ").slice(0, 19) : ""}
                  </time>
                </div>

                {item.summary && (
                  <p className="ade-inbox-summary">
                    {item.summary}
                  </p>
                )}

                {item.kind === "pending_permission" && item.target_preview && (
                  <div className="ade-perm-dock-target-wrap" title={item.target_preview}>
                    <code className="mono ade-perm-dock-target">{item.target_preview}</code>
                  </div>
                )}

                {item.kind === "pending_permission" && item.privacy_warning && (
                  <div className="ade-perm-dock-warn">
                    <span>{item.privacy_warning}</span>
                  </div>
                )}

                {item.kind === "pending_proposal" && item.proposal_id && (() => {
                  const full = proposalMap[item.proposal_id];
                  if (!full) return null;
                  const comparison = full.payload?.comparison;
                  const rawDiff =
                    full.diff_preview ||
                    (typeof full.payload?.diff_preview === "string" ? full.payload.diff_preview : "") ||
                    (full.payload && !comparison ? JSON.stringify(full.payload, null, 2) : "");
                  return (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {full.target_file && (
                        <div className="ade-perm-dock-target-wrap" title={full.target_file}>
                          <code className="mono ade-perm-dock-target">{full.target_file}</code>
                        </div>
                      )}
                      {comparison ? (
                        <HarnessProbeCard comparison={comparison} keptBase={false} compact />
                      ) : rawDiff ? (
                        <pre
                          className="mono ade-inbox-diff-pre"
                          tabIndex={0}
                          role="region"
                          aria-label={pick("提案变更预览", "Proposal diff preview")}
                        >
                          {rawDiff}
                        </pre>
                      ) : null}
                    </div>
                  );
                })()}

                <div className="ade-card-actions">
                  {item.kind === "waiting_human" && item.run_id && (
                    <>
                      <button
                        type="button"
                        className="btn btn-xs btn-amber"
                        onClick={() => void reviewGate(item)}
                      >
                        <Eye size={12} />
                        <span>{t("inbox.reviewDetails")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-primary"
                        onClick={() => void handleGate(item.run_id!, true)}
                      >
                        <Check size={12} />
                        <span>{t("inbox.approve")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        onClick={() => void handleGate(item.run_id!, false)}
                      >
                        <X size={12} />
                        <span>{t("inbox.reject")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => void jumpToRun(item.run_id!)}
                      >
                        <ArrowUpRight size={12} />
                        <span>{pick("查看运行画布", "Open Run")}</span>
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
                        <span>{t("inbox.acceptProposal")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        onClick={() => void handleProposal(item.proposal_id!, false)}
                      >
                        <X size={12} />
                        <span>{t("inbox.rejectProposal")}</span>
                      </button>
                    </>
                  )}
                  {item.kind === "pending_board_decision" && item.program_id && item.review_id && (
                    <>
                      {(item.options || []).slice(0, 2).map((opt, idx) => (
                        <button
                          key={opt.optionId}
                          type="button"
                          className={`btn btn-xs ${idx === 0 ? "btn-primary" : "btn-secondary"}`}
                          onClick={() =>
                            void handleBoardDecision(item.program_id!, item.review_id!, true, opt.optionId)
                          }
                        >
                          <Check size={12} />
                          <span>{pick("采纳", "Adopt")} · {opt.name.slice(0, 18)}</span>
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
                        <span>{t("inbox.rejectProposal")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => setActiveTab("programs")}
                      >
                        <ArrowUpRight size={12} />
                        <span>{pick("打开统筹总表", "Open Programs")}</span>
                      </button>
                    </>
                  )}
                  {item.kind === "pending_permission" && item.session_id && item.request_id && (() => {
                    const opts = item.options || [];
                    const hasRejectOpt = opts.some((o) =>
                      String(o.kind || "").toLowerCase().includes("reject")
                    );
                    return (
                      <>
                        {opts.map((opt) => {
                          const optKind = String(opt.kind || "").toLowerCase();
                          const isReject = optKind.includes("reject");
                          const isAllowAlways = optKind === "allow_always";
                          return (
                            <button
                              key={opt.optionId}
                              type="button"
                              className={`btn btn-xs ${
                                isReject
                                  ? "btn-danger-tinted"
                                  : isAllowAlways
                                    ? "btn-tinted"
                                    : "btn-primary"
                              }`}
                              onClick={() =>
                                void handlePerm(item.session_id!, item.request_id!, opt.optionId, false)
                              }
                            >
                              {isReject && <X size={12} />}
                              <span>{opt.name}</span>
                            </button>
                          );
                        })}
                        {!hasRejectOpt && (
                          <button
                            type="button"
                            className="btn btn-xs btn-danger-tinted"
                            onClick={() =>
                              void handlePerm(item.session_id!, item.request_id!, undefined, true)
                            }
                          >
                            <X size={12} />
                            <span>{t("inbox.reject")}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => jumpToThread(item.session_id!)}
                        >
                          <ArrowUpRight size={12} />
                          <span>{t("inbox.openChat")}</span>
                        </button>
                      </>
                    );
                  })()}
                  {item.kind === "bot_failed" && (
                    <>
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        data-testid={`inbox-dismiss-bot-${item.bot_run_id || item.id}`}
                        disabled={dismissingId !== null}
                        onClick={() => void handleDismissAlert(item.bot_run_id)}
                      >
                        <Check size={12} />
                        <span>{t("inbox.acknowledge")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => setActiveTab("bots")}
                      >
                        <ArrowUpRight size={12} />
                        <span>{pick("前往自动化排查", "Inspect Automation")}</span>
                      </button>
                    </>
                  )}
                </div>
              </article>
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
