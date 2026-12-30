import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Circle,
  MinusCircle,
  XCircle,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  extractAgentPlanFromMessages,
  type AgentPlanStep,
  type ExtractedAgentPlan,
} from "../utils/agentPlanExtractor";
import type { ChatRenderBlock } from "../utils/messageGrouping";
import {
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type PlanDisplayMode,
} from "../utils/uiPrefs";
import { MiniRing } from "./ContextUsagePopover";

export function usePlanDisplayMode(): [PlanDisplayMode, (next: PlanDisplayMode) => void] {
  const [mode, setMode] = useState<PlanDisplayMode>(() => loadUiPrefs().planDisplayMode || "inline");

  useEffect(() => {
    return subscribeUiPrefs((prefs) => {
      setMode(prefs.planDisplayMode || "inline");
    });
  }, []);

  const updateMode = useCallback((next: PlanDisplayMode) => {
    saveUiPrefs({ planDisplayMode: next });
    setMode(next);
  }, []);

  return [mode, updateMode];
}

function StepStatusIcon({
  status,
  turnActive,
}: {
  status: AgentPlanStep["status"];
  turnActive: boolean;
}) {
  if (status === "done") {
    return <CheckCircle2 size={14.5} className="ade-step-ico is-done" aria-hidden="true" />;
  }
  if (status === "failed") {
    return <XCircle size={14.5} className="ade-step-ico is-failed" aria-hidden="true" />;
  }
  if (status === "skipped") {
    return <MinusCircle size={14.5} className="ade-step-ico is-skipped" aria-hidden="true" />;
  }
  if (status === "in_progress") {
    if (turnActive) {
      // 2x2 pulsing grid dots matching Antigravity live in-progress indicator
      return (
        <span className="ade-step-dots-ico" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </span>
      );
    }
    // Paused two-bar icon when turn ended/paused while step remained in_progress
    return (
      <span className="ade-step-pause-ico" aria-hidden="true">
        <span />
        <span />
      </span>
    );
  }
  return <Circle size={14} className="ade-step-ico is-pending" aria-hidden="true" />;
}

export const AgentStepsInlineBadge: React.FC<{
  plan: ExtractedAgentPlan;
  open: boolean;
  onToggle: () => void;
}> = ({ plan, open, onToggle }) => {
  const { pick } = useI18n();
  const pct = plan.totalCount > 0 ? Math.round((plan.doneCount / plan.totalCount) * 100) : 0;
  return (
    <button
      type="button"
      className={`ade-steps-inline-pill ${open ? "is-open" : ""}`}
      data-testid="agent-steps-inline-pill"
      aria-expanded={open}
      title={pick(
        `任务步骤进度 ${plan.doneCount}/${plan.totalCount}（点击展开或收起清单）`,
        `Steps ${plan.doneCount}/${plan.totalCount} (click to toggle checklist)`
      )}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <MiniRing
        percent={pct}
        size={13}
        strokeWidth={2}
        tone={plan.allDone ? "good" : "default"}
      />
      <span className="mono">
        {plan.doneCount}/{plan.totalCount} {pick("步", "steps")}
      </span>
    </button>
  );
};

export const AgentStepsCard: React.FC<{
  plan: ExtractedAgentPlan;
  turnActive: boolean;
  variant: "inline" | "floating";
  onSwitchPlacement: () => void;
}> = ({ plan, turnActive, variant, onSwitchPlacement }) => {
  const { pick } = useI18n();
  const [floatingCollapsed, setFloatingCollapsed] = useState(false);
  const pct = plan.totalCount > 0 ? Math.round((plan.doneCount / plan.totalCount) * 100) : 0;

  return (
    <div
      className={`ade-steps-card is-${variant} ${floatingCollapsed ? "is-collapsed" : ""}`}
      data-testid={`agent-steps-card-${variant}`}
      role="region"
      aria-label={pick("任务执行步骤清单", "Task execution checklist")}
    >
      {variant === "floating" ? (
        <div className="ade-steps-float-head">
          <button
            type="button"
            className="ade-steps-float-summary"
            aria-expanded={!floatingCollapsed}
            onClick={() => setFloatingCollapsed((v) => !v)}
          >
            <MiniRing
              percent={pct}
              size={13.5}
              strokeWidth={2.1}
              tone={plan.allDone ? "good" : "default"}
            />
            <span className="ade-steps-float-title">{pick("执行步骤", "Steps")}</span>
            <span className="ade-steps-float-count mono">
              {plan.doneCount}/{plan.totalCount}
            </span>
          </button>
          <div className="ade-steps-float-actions">
            <button
              type="button"
              className="ade-steps-pin-btn"
              data-testid="agent-steps-dock-inline-btn"
              title={pick("嵌回对话流内展示", "Dock inline in chat stream")}
              aria-label={pick("嵌回对话流内展示", "Dock inline in chat stream")}
              onClick={onSwitchPlacement}
            >
              <ArrowDownLeft size={12.5} />
            </button>
            <button
              type="button"
              className={`ade-steps-pin-btn ade-steps-fold-btn ${floatingCollapsed ? "is-folded" : ""}`}
              aria-label={floatingCollapsed ? pick("展开步骤", "Expand steps") : pick("收起步骤", "Collapse steps")}
              onClick={() => setFloatingCollapsed((v) => !v)}
            >
              <ChevronDown size={13} />
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="ade-steps-inline-float-btn"
          data-testid="agent-steps-pin-floating-btn"
          title={pick("悬浮到右上角卡片", "Pin as top-right floating card")}
          aria-label={pick("悬浮到右上角卡片", "Pin as top-right floating card")}
          onClick={onSwitchPlacement}
        >
          <ArrowUpRight size={12.5} />
        </button>
      )}

      {(!floatingCollapsed || variant === "inline") && (
        <>
          <ul className="ade-steps-list" role="list">
            {plan.steps.map((st, idx) => (
              <li
                key={`${idx}-${st.title}`}
                className={`ade-steps-row status-${st.status}`}
              >
                <StepStatusIcon status={st.status} turnActive={turnActive} />
                <span className="ade-steps-row-title">{st.title}</span>
              </li>
            ))}
          </ul>
          {turnActive && plan.focusText && (
            <div className="ade-steps-focus-line" title={plan.focusText}>
              <span className="ade-bg-shimmer-text">{plan.focusText}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export const AgentStepsFloatingOverlay: React.FC<{
  blocks: ReadonlyArray<ChatRenderBlock>;
  turnActive: boolean;
}> = ({ blocks, turnActive }) => {
  const [mode, setMode] = usePlanDisplayMode();
  const plan = useMemo<ExtractedAgentPlan | null>(() => {
    let lastUserIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i].type === "user") {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = blocks.length - 1; i > lastUserIdx; i--) {
      const b = blocks[i];
      if (b.type === "trace") {
        const p = b.turnPlan ?? extractAgentPlanFromMessages(b.items);
        if (p) return p;
      }
    }
    for (let i = lastUserIdx - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.type === "trace") {
        const p = b.turnPlan ?? extractAgentPlanFromMessages(b.items);
        if (p) return p;
      }
    }
    return null;
  }, [blocks]);
  if (mode !== "top_right" || !plan) return null;
  return (
    <div className="ade-steps-floating-host" data-testid="agent-steps-floating-host">
      <AgentStepsCard
        plan={plan}
        turnActive={turnActive}
        variant="floating"
        onSwitchPlacement={() => setMode("inline")}
      />
    </div>
  );
};
