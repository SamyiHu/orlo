import React, { useState } from "react";
import { ChevronDown, GitBranch, RefreshCw } from "lucide-react";
import { SmoothCollapse } from "../../components/SmoothCollapse";
import type { SwitchGroupBlock } from "../../utils/messageGrouping";

function formatWorktreeTarget(meta?: Record<string, any>): string {
  if (!meta) return "项目主目录";
  const createdBr = meta.created_branch ? String(meta.created_branch) : "";
  const toWt = meta.to_worktree ? String(meta.to_worktree) : "";
  if (createdBr) return `Worktree (${createdBr})`;
  if (toWt) {
    const tail = toWt.replace(/\\/g, "/").split("/").filter(Boolean).pop() || toWt;
    return `Worktree (${tail})`;
  }
  return "项目主目录";
}

function formatShortClock(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export interface SystemSwitchDividerProps {
  block: SwitchGroupBlock;
}

/**
 * Quiet hairline divider for coalesced engine/worktree switch transitions.
 * Collapses consecutive switches into a single calm line and reveals handoff
 * context metrics & full switch trail on demand.
 */
export const SystemSwitchDivider: React.FC<SystemSwitchDividerProps> = React.memo(({ block }) => {
  const [expanded, setExpanded] = useState(false);
  const { kind, events } = block;
  const first = events[0];
  const latest = events[events.length - 1];
  const latestMeta = (latest?.meta || {}) as Record<string, any>;
  const firstMeta = (first?.meta || {}) as Record<string, any>;
  const count = events.length;

  const isProvider = kind === "provider_switched";
  const turns = Number(latestMeta.handoff_turns || 0);
  const omitted = Number(latestMeta.omitted_turns || 0);
  const chars = Number(latestMeta.handoff_chars || 0);

  let primaryLabel = "";
  let routeText = "";
  let handoffDetail = "";

  if (isProvider) {
    const fromPid = String(firstMeta.from_provider || "旧引擎");
    const toPid = String(latestMeta.to_provider || "新引擎");
    primaryLabel =
      turns > 0
        ? `已切换至 ${toPid} · 移交 ${turns} 轮上下文`
        : `已切换至 ${toPid}`;
    routeText = `${fromPid} → ${toPid}`;
    handoffDetail =
      turns > 0
        ? `已移交 ${turns} 轮脱敏上下文${omitted > 0 ? `（省略更早 ${omitted} 条）` : ""}${chars > 0 ? ` · ${chars} 字符` : ""}`
        : "已在新引擎建立空上下文会话";
  } else {
    const fromLabel = formatWorktreeTarget({ to_worktree: firstMeta.from_worktree });
    const toLabel = formatWorktreeTarget(latestMeta);
    primaryLabel =
      turns > 0
        ? `已切换工作区至 ${toLabel} · 保留 ${turns} 轮上下文`
        : `已切换工作区至 ${toLabel}`;
    routeText = `${fromLabel} → ${toLabel}`;
    handoffDetail =
      turns > 0
        ? `已保留 ${turns} 轮脱敏上下文${chars > 0 ? ` · ${chars} 字符` : ""}`
        : latestMeta.cwd
          ? `工作目录：${String(latestMeta.cwd)}`
          : "已切换至目标工作区";
  }

  return (
    <div
      className={`ade-switch-divider-wrap ${expanded ? "is-open" : ""}`}
      data-testid={`switch-divider-${kind}`}
      data-switch-count={count}
    >
      <div className="ade-switch-divider-row">
        <span className="ade-switch-divider-line is-left" aria-hidden="true" />
        <button
          type="button"
          className="ade-switch-divider-btn"
          aria-expanded={expanded}
          title={`${routeText} · ${handoffDetail}${count > 1 ? `（合并 ${count} 次切换，点击展开明细）` : "（点击查看移交详情）"}`}
          onClick={() => setExpanded((v) => !v)}
        >
          {isProvider ? <RefreshCw size={11} /> : <GitBranch size={11} />}
          <span className="ade-switch-divider-text">{primaryLabel}</span>
          {count > 1 && (
            <span className="ade-switch-divider-count mono">{count} 次</span>
          )}
          <ChevronDown
            size={11}
            className={`ade-switch-divider-caret ${expanded ? "is-open" : ""}`}
            aria-hidden="true"
          />
        </button>
        <span className="ade-switch-divider-line is-right" aria-hidden="true" />
      </div>

      <SmoothCollapse open={expanded}>
        <div className="ade-switch-detail-card">
          <div className="ade-switch-detail-summary">
            <span className="ade-switch-detail-route mono">{routeText}</span>
            <span className="ade-switch-detail-meta">{handoffDetail}</span>
          </div>
          {count > 1 && (
            <div className="ade-switch-detail-trail">
              {events.map((ev, idx) => {
                const em = (ev.meta || {}) as Record<string, any>;
                const stepRoute = isProvider
                  ? `${String(em.from_provider || "旧引擎")} → ${String(em.to_provider || "新引擎")}`
                  : `${formatWorktreeTarget({ to_worktree: em.from_worktree })} → ${formatWorktreeTarget(em)}`;
                const clock = formatShortClock(ev.created_at);
                return (
                  <div key={ev.id ?? idx} className="ade-switch-detail-step">
                    <span className="ade-switch-step-idx mono">#{idx + 1}</span>
                    <span className="ade-switch-step-route mono">{stepRoute}</span>
                    {clock && <span className="ade-switch-step-time mono">{clock}</span>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SmoothCollapse>
    </div>
  );
});
