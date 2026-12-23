import React, { useState } from "react";
import { ChevronDown, ChevronRight, GitCompareArrows, Layers, ShieldAlert, Sparkles } from "lucide-react";
import type { HarnessProbeComparison, ProbeColumnSummary } from "../types";

interface HarnessProbeCardProps {
  comparison: HarnessProbeComparison;
  mode?: string;
  k?: number;
  dryRun?: boolean;
  keptBase?: boolean;
  proposalId?: string | null;
  compact?: boolean;
  onOpenProposals?: () => void;
}

function shortHash(h?: string): string {
  if (!h) return "--";
  return h.length > 8 ? h.slice(0, 8) : h;
}

function formatMs(ms?: number): string {
  if (!ms || ms <= 0) return "0ms";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function statusBadgeClass(status?: string): string {
  const s = (status || "").toUpperCase();
  if (s === "SUCCEEDED") return "badge-emerald";
  if (s === "WAITING_HUMAN") return "badge-amber";
  if (s === "FAILED" || s === "CANCELLED") return "badge-danger";
  return "badge-accent";
}

function statusBadgeLabel(status?: string): string {
  const s = (status || "").toUpperCase();
  if (s === "SUCCEEDED") return "通过";
  if (s === "WAITING_HUMAN") return "待确认";
  if (s === "FAILED") return "失败";
  if (s === "CANCELLED") return "已取消";
  if (s === "RUNNING") return "运行中";
  return status || "-";
}

export const HarnessProbeCard: React.FC<HarnessProbeCardProps> = React.memo(
  ({
    comparison,
    mode,
    k,
    dryRun,
    keptBase,
    proposalId,
    compact = false,
    onOpenProposals,
  }) => {
    const [diffOpen, setDiffOpen] = useState(!compact);

    const columns: Array<{ key: string; label: string; col: ProbeColumnSummary | null | undefined }> = [
      { key: "base", label: "当前基准", col: comparison.base },
      { key: "invariant", label: "通用规则优化", col: comparison.invariant },
      { key: "domain", label: "场景经验优化", col: comparison.domain },
      { key: "composed", label: "综合优化方案", col: comparison.composed },
    ];

    const baseScore = comparison.base?.score ?? 0;

    return (
      <div className={`h2-probe-card ${compact ? "is-compact" : ""}`}>
        <div className="h2-probe-head">
          <div className="h2-probe-title">
            <GitCompareArrows size={13.5} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <span>优化方案效果对比</span>
            {mode && (
              <span className="h2-probe-chip">
                {mode === "parallel" ? "并行对比" : mode === "serial" ? "串行对比" : mode}
                {typeof k === "number" && k > 1 ? ` · ${k} 轮` : ""}
              </span>
            )}
            {dryRun && <span className="h2-probe-chip is-accent">模拟演练</span>}
            {keptBase && <span className="h2-probe-chip is-muted">维持原方案</span>}
          </div>
          <div className="h2-probe-head-right">
            {proposalId && onOpenProposals && (
              <button
                type="button"
                className="btn btn-xs btn-tinted"
                onClick={onOpenProposals}
                title="前往待办审批查看并决定是否采用此优化方案"
              >
                <Sparkles size={11} />
                <span>审批提案</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setDiffOpen((v) => !v)}
            >
              {diffOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>{diffOpen ? "收起改动" : "查看改动详情"}</span>
            </button>
          </div>
        </div>

        <div className="h2-probe-grid">
          {columns.map(({ key, label, col }) => {
            const delta = col ? Number((col.score - baseScore).toFixed(1)) : 0;
            const isWinner = key === "composed" && col && !col.kept_base && !col.fell_back;
            return (
              <div
                key={key}
                className={`h2-probe-col ${isWinner ? "is-winner" : ""} ${col?.fell_back ? "is-fallback" : ""}`}
              >
                <div className="h2-probe-col-top">
                  <span className="h2-probe-col-name">{label}</span>
                  {col ? (
                    <span className={`badge ${statusBadgeClass(col.metrics.status)}`}>
                      {statusBadgeLabel(col.metrics.status)}
                    </span>
                  ) : (
                    <span className="badge">--</span>
                  )}
                </div>

                {col ? (
                  <>
                    <div className="h2-probe-score-row mono">
                      <span className="h2-probe-score">{col.score.toFixed(1)}</span>
                      {key !== "base" && delta !== 0 && (
                        <span className={`h2-probe-delta ${delta > 0 ? "pos" : "neg"}`}>
                          {delta > 0 ? `+${delta}` : delta}
                        </span>
                      )}
                    </div>
                    <div className="h2-probe-kv-list mono">
                      <div>
                        <span>完成步骤</span>
                        <strong>
                          {col.metrics.succeeded_steps}/{col.metrics.total_steps}
                        </strong>
                      </div>
                      <div>
                        <span>耗时</span>
                        <strong>{formatMs(col.metrics.duration_ms)}</strong>
                      </div>
                      <div>
                        <span>规则/产物</span>
                        <strong>
                          {col.metrics.rule_hits} / {col.metrics.artifact_count}
                        </strong>
                      </div>
                      <div>
                        <span>方案标识</span>
                        <strong title={col.tree_hash || undefined}>{shortHash(col.tree_hash)}</strong>
                      </div>
                    </div>
                    {col.fell_back && (
                      <div className="h2-probe-fallback-note" title={col.failure_reason || undefined}>
                        <ShieldAlert size={11} />
                        <span>未通过验证，已自动回退（{col.attempts} 次）</span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="h2-probe-empty">暂无对比项</div>
                )}
              </div>
            );
          })}
        </div>

        {comparison.changed_components && comparison.changed_components.length > 0 && (
          <div className="h2-probe-comps">
            <Layers size={11.5} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
            <span className="h2-probe-comps-label">涉及组件：</span>
            {comparison.changed_components.map((c) => (
              <span key={c} className="h2-probe-chip mono">
                {c}
              </span>
            ))}
          </div>
        )}

        {diffOpen && comparison.diff_preview && (
          <pre className="h2-probe-diff mono">{comparison.diff_preview}</pre>
        )}
      </div>
    );
  }
);
HarnessProbeCard.displayName = "HarnessProbeCard";
