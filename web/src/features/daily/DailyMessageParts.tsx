import React, { useState } from "react";
import { AlertCircle, CheckCircle2, ChevronRight, Loader2, Wrench } from "lucide-react";
import type { SupervisorMessage } from "../../types";
import { SmoothCollapse } from "../../components/SmoothCollapse";

export const DiffColorized: React.FC<{ text: string }> = ({ text }) => {
  if (!text || !text.trim()) {
    return <div className="ade-drawer-empty">当前工作区干净，没有未提交的代码变更。</div>;
  }
  const lines = text.split("\n");
  return (
    <div className="ade-diff-code mono">
      {lines.map((line, idx) => {
        let cls = "diff-ctx";
        if (line.startsWith("+++") || line.startsWith("---")) cls = "diff-file";
        else if (line.startsWith("@@")) cls = "diff-hunk";
        else if (line.startsWith("+")) cls = "diff-add";
        else if (line.startsWith("-")) cls = "diff-del";
        else if (line.startsWith("diff --git")) cls = "diff-head";
        return (
          <div key={idx} className={`ade-diff-line ${cls}`}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
};

export const ToolCallCard: React.FC<{ msg: SupervisorMessage }> = React.memo(({ msg }) => {
  const [open, setOpen] = useState(false);
  const tc = msg.toolCall;
  const title = tc?.title || msg.content;
  const status = String(tc?.status || "completed").toLowerCase();
  const isRunning = status === "in_progress" || status === "running" || status === "pending";
  const isFailed = status === "failed" || status === "error";
  const hasDetail = Boolean(
    (tc?.raw_input !== undefined && tc?.raw_input !== null && tc?.raw_input !== "") ||
      tc?.result_text
  );

  return (
    <div className={`ade-tool-card ${isFailed ? "failed" : isRunning ? "running" : ""}`}>
      <button
        type="button"
        className="ade-tool-head"
        onClick={() => hasDetail && setOpen((v) => !v)}
        style={{ cursor: hasDetail ? "pointer" : "default" }}
      >
        <span className="ade-tool-status-ico">
          {isRunning ? (
            <Loader2 size={12} className="spin" style={{ color: "var(--accent)" }} />
          ) : isFailed ? (
            <AlertCircle size={12} style={{ color: "var(--danger)" }} />
          ) : (
            <CheckCircle2 size={12} style={{ color: "var(--emerald)" }} />
          )}
        </span>
        <Wrench size={11} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
        <span className="ade-tool-title mono">{title}</span>
        {tc?.kind && tc.kind !== "other" && <span className="ade-tool-kind mono">{tc.kind}</span>}
        <span className="ade-tool-state">{isRunning ? "执行中" : isFailed ? "失败" : "完成"}</span>
        {hasDetail && (
          <span className={`trace-step-chevron ${open ? "is-open" : ""}`}>
            <ChevronRight size={12} />
          </span>
        )}
      </button>
      {hasDetail && (
        <SmoothCollapse open={open}>
          <div className="ade-tool-body">
            {tc?.raw_input !== undefined && tc?.raw_input !== null && tc?.raw_input !== "" && (
              <div className="ade-tool-sec">
                <div className="ade-tool-sec-label">参数</div>
                <pre className="mono">
                  {typeof tc.raw_input === "string"
                    ? tc.raw_input
                    : JSON.stringify(tc.raw_input, null, 2)}
                </pre>
              </div>
            )}
            {tc?.result_text && (
              <div className="ade-tool-sec">
                <div className="ade-tool-sec-label">输出</div>
                <pre className="mono">{tc.result_text}</pre>
              </div>
            )}
          </div>
        </SmoothCollapse>
      )}
    </div>
  );
});
