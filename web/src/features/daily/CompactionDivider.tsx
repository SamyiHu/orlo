import React, { useState } from "react";
import { Check, ChevronDown, Copy, Minimize2, RefreshCw, Sparkles } from "lucide-react";
import { AgentMarkdown } from "../../components/AgentMarkdown";
import { SmoothCollapse } from "../../components/SmoothCollapse";
import { useI18n } from "../../i18n";
import type { SupervisorMessage } from "../../types";
import { formatCompactTokens } from "../../utils/contextWindow";

export interface CompactionDividerProps {
  message: SupervisorMessage;
}

function shortFileLabel(path: string): string {
  const norm = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 2) return norm;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * Native-harness-style quiet hairline divider for context compaction events
 * (`session_compacted` and `native_compacted`). Keeps the feed calm by default
 * and expands on click to reveal the distilled handoff summary & active files.
 */
export const CompactionDivider: React.FC<CompactionDividerProps> = React.memo(({ message }) => {
  const { pick } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const meta = (message.meta || {}) as Record<string, any>;
  const isNative = message.kind === "native_compacted";
  const source = String(meta.source || meta.mode || (isNative ? "native_acp" : "rebuild"));
  const isDetectedDrop = isNative && source === "detected_drop";
  const isHandoff = !isNative && (Boolean(meta.model_summarized) || source === "handoff");

  const beforeTok =
    typeof meta.before_tokens === "number" && meta.before_tokens > 0
      ? formatCompactTokens(meta.before_tokens)
      : "";
  const afterTok =
    typeof meta.after_tokens === "number" && meta.after_tokens > 0
      ? formatCompactTokens(meta.after_tokens)
      : "";
  const beforeTurns = Number(meta.before_turns || 0);
  const keptTurns = Number(meta.kept_recent_turns || 0);
  const filesCount = Number(meta.touched_files_count || 0);
  const touchedFiles: string[] = Array.isArray(meta.touched_files)
    ? meta.touched_files.map(String).filter(Boolean)
    : [];
  const fallbackReason =
    typeof meta.fallback_reason === "string" && meta.fallback_reason.trim()
      ? meta.fallback_reason.trim()
      : "";

  const handoffSummary =
    typeof meta.handoff_summary === "string" && meta.handoff_summary.trim()
      ? meta.handoff_summary.trim()
      : typeof meta.summary === "string" && meta.summary.trim()
        ? meta.summary.trim()
        : "";

  const hasDetails = Boolean(handoffSummary || touchedFiles.length > 0 || fallbackReason);

  const tokenSpan = isNative
    ? beforeTok && afterTok
      ? `${beforeTok} → ${afterTok}`
      : beforeTok
        ? pick(`压缩前 ${beforeTok}`, `from ${beforeTok}`)
        : ""
    : beforeTok
      ? pick(`${beforeTok} → 新会话`, `${beforeTok} → clean`)
      : "";

  const headline = isDetectedDrop
    ? pick("检测到引擎自动压缩", "Auto-compaction detected")
    : isNative
      ? pick("原生上下文压缩", "Native compaction")
      : isHandoff
        ? pick("高保真交接压缩", "High-fidelity handoff")
        : pick("本地结构化压实", "Local compaction");

  const primaryParts = [headline];
  if (tokenSpan) primaryParts.push(tokenSpan);
  if (!isNative && beforeTurns > 0) {
    const shownKept = keptTurns > 0 ? Math.min(keptTurns, beforeTurns) : 0;
    primaryParts.push(
      shownKept >= beforeTurns
        ? pick(`保留全部 ${beforeTurns} 轮`, `Kept all ${beforeTurns} turns`)
        : pick(`保留 ${shownKept}/${beforeTurns} 轮`, `Kept ${shownKept}/${beforeTurns} turns`)
    );
  }
  const primaryLabel = primaryParts.join(" · ");

  const modeBadge = isDetectedDrop
    ? pick("引擎自动触发", "Engine Auto")
    : isNative
      ? pick("原生 /compact", "Native /compact")
      : isHandoff
        ? pick("热缓存模型提炼", "Model-Distilled")
        : pick("本地规则快照", "Local Snapshot");

  const handleCopySummary = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!handoffSummary) return;
    void navigator.clipboard?.writeText(handoffSummary).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  const icon = isHandoff ? (
    <Sparkles size={11.5} />
  ) : isNative ? (
    <Minimize2 size={11.5} />
  ) : (
    <RefreshCw size={11.5} />
  );

  return (
    <div
      className={`ade-switch-divider-wrap ade-compact-divider-wrap ${expanded ? "is-open" : ""}`}
      data-testid={`compaction-divider-${message.kind || "session_compacted"}`}
      data-compaction-mode={isHandoff ? "handoff" : isNative ? source : "rebuild"}
    >
      <div className="ade-switch-divider-row">
        <span className="ade-switch-divider-line is-left" aria-hidden="true" />
        <button
          type="button"
          className="ade-switch-divider-btn ade-compact-divider-btn"
          aria-expanded={hasDetails ? expanded : undefined}
          disabled={!hasDetails}
          title={
            hasDetails
              ? pick("点击展开查看上下文交接摘要", "Click to inspect handoff summary")
              : primaryLabel
          }
          onClick={() => {
            if (hasDetails) setExpanded((v) => !v);
          }}
        >
          {icon}
          <span className="ade-switch-divider-text">{primaryLabel}</span>
          {!isNative && filesCount > 0 && (
            <span className="ade-switch-divider-count mono">
              {pick(`${filesCount} 文件`, `${filesCount} files`)}
            </span>
          )}
          {hasDetails && (
            <ChevronDown
              size={11}
              className={`ade-switch-divider-caret ${expanded ? "is-open" : ""}`}
              aria-hidden="true"
            />
          )}
        </button>
        <span className="ade-switch-divider-line is-right" aria-hidden="true" />
      </div>

      {hasDetails && (
        <SmoothCollapse open={expanded}>
          <div className="ade-compact-detail-card" data-testid="compaction-summary-card">
            <div className="ade-compact-detail-head">
              <div className="ade-compact-detail-tags">
                <span className={`ade-compact-mode-pill ${isHandoff ? "is-handoff" : ""}`}>
                  {modeBadge}
                </span>
                {tokenSpan && <span className="ade-compact-meta-item mono">{tokenSpan}</span>}
                {!isNative && (
                  <span className="ade-compact-meta-item">
                    {pick("仅限本会话交接", "Session-local handoff")}
                  </span>
                )}
              </div>
              {handoffSummary && (
                <button
                  type="button"
                  className="ade-compact-copy-btn"
                  onClick={handleCopySummary}
                >
                  {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
                  <span>{copied ? pick("已复制", "Copied") : pick("复制摘要", "Copy Summary")}</span>
                </button>
              )}
            </div>

            {fallbackReason && (
              <div className="ade-compact-fallback-note">{fallbackReason}</div>
            )}

            {handoffSummary && (
              <div
                className="ade-compact-detail-body"
                role="region"
                aria-label={pick("上下文交接摘要", "Context handoff summary")}
                tabIndex={0}
              >
                <AgentMarkdown content={handoffSummary} />
              </div>
            )}

            {touchedFiles.length > 0 && (
              <div className="ade-compact-files-row">
                <span className="ade-compact-files-label">
                  {pick("近期涉及文件", "Recent files")}
                </span>
                <div className="ade-compact-files-list">
                  {touchedFiles.slice(0, 12).map((fp) => (
                    <span
                      key={fp}
                      className="ade-compact-file-chip mono"
                      title={fp}
                    >
                      {shortFileLabel(fp)}
                    </span>
                  ))}
                  {touchedFiles.length > 12 && (
                    <span className="ade-compact-file-chip is-more mono">
                      +{touchedFiles.length - 12}
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        </SmoothCollapse>
      )}
    </div>
  );
});
