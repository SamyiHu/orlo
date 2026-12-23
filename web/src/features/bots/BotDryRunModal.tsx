import React, { useEffect } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, FlaskConical, X, XCircle } from "lucide-react";
import type { BotDryRunResult, BotInfo } from "../../types";

interface BotDryRunModalProps {
  target: BotInfo;
  sampleFile: string;
  sampleText: string;
  executeTarget: boolean;
  running: boolean;
  result: BotDryRunResult | null;
  onChangeSampleFile: (v: string) => void;
  onChangeSampleText: (v: string) => void;
  onChangeExecuteTarget: (v: boolean) => void;
  onRun: () => void;
  onClose: () => void;
}

export const BotDryRunModal: React.FC<BotDryRunModalProps> = ({
  target,
  sampleFile,
  sampleText,
  executeTarget,
  running,
  result,
  onChangeSampleFile,
  onChangeSampleText,
  onChangeExecuteTarget,
  onRun,
  onClose,
}) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const modal = (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={`演练哨兵：${target.name}`} style={{ width: 580, maxWidth: "94vw" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <FlaskConical size={16} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <span>演练哨兵：{target.name}</span>
          </div>
          <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">
          <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.55 }}>
            零副作用验证「触发源 → 预过滤 → 执行器 → 交付动作」整条链路。留空样本路径时将自动选取监听目录首个匹配文件或默认测试样本。
          </div>
          <div className="field-group">
            <span className="field-label">样本文件路径（可选）</span>
            <input
              className="input mono"
              value={sampleFile}
              onChange={(e) => onChangeSampleFile(e.target.value)}
              placeholder="默认自动选取监听目录首个匹配文件，或填写样本文件路径"
            />
          </div>
          <div className="field-group">
            <span className="field-label">或直接粘贴测试日志 / 消息片段（可选，优先于样本文件）</span>
            <textarea
              className="textarea mono"
              rows={3}
              value={sampleText}
              onChange={(e) => onChangeSampleText(e.target.value)}
              placeholder="粘贴一段用于验证预过滤规则的日志、消息或 JSON 文本..."
            />
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer", color: "var(--text-secondary)" }}>
            <input
              type="checkbox"
              checked={executeTarget}
              onChange={(e) => onChangeExecuteTarget(e.target.checked)}
            />
            <span>预过滤通过后，实际触发下游执行器（工作流 / Agent）</span>
          </label>

          {result && (
            <div className="bot-dryrun-result">
              <div className="bot-dryrun-stages">
                {result.stages.map((st) => {
                  const ok = st.status === "ok" || st.status === "simulated";
                  const blocked = st.status === "blocked" || st.status === "error";
                  return (
                    <div key={st.stage} className="bot-dryrun-stage-row">
                      {blocked ? (
                        <XCircle size={14} style={{ color: "var(--danger)", flexShrink: 0 }} />
                      ) : (
                        <CheckCircle2
                          size={14}
                          style={{ color: ok ? "var(--emerald)" : "var(--text-subtle)", flexShrink: 0 }}
                        />
                      )}
                      <span className="mono" style={{ fontWeight: 600, width: 76, textTransform: "uppercase", fontSize: 11 }}>
                        {st.stage}
                      </span>
                      <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{st.detail}</span>
                    </div>
                  );
                })}
              </div>
              {result.prefilter.snippets.length > 0 && (
                <div className="bot-dryrun-snippets mono">
                  <div style={{ fontSize: 11, color: "var(--text-subtle)", marginBottom: 4 }}>
                    预过滤命中片段（前 {result.prefilter.snippets.length} 行）
                  </div>
                  {result.prefilter.snippets.map((s, i) => (
                    <div key={i} className="bot-snippet-line">
                      {s}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-sm" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-sm btn-primary" disabled={running} onClick={onRun}>
            <FlaskConical size={13} />
            <span>{running ? "演练中..." : "开始演练"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
};
