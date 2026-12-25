import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Code2, FileText } from "lucide-react";
import type { ProposalRecord } from "../types";
import { useI18n } from "../i18n";
import { AgentMarkdown } from "./AgentMarkdown";
import { HarnessProbeCard } from "./HarnessProbeCard";

const KIND_LABELS_ZH: Record<string, string> = {
  playbook_note: "经验手册笔记",
  skill_note: "技能沉淀",
  rule_add: "新增规则",
  rule_patch: "规则修订",
  prompt_patch: "提示词优化",
  graph_patch: "工作流补丁",
  harness_patch: "Harness 协同优化",
  config_patch: "配置建议",
};

const KIND_LABELS_EN: Record<string, string> = {
  playbook_note: "Playbook Note",
  skill_note: "Skill Note",
  rule_add: "Rule Addition",
  rule_patch: "Rule Patch",
  prompt_patch: "Prompt Patch",
  graph_patch: "Workflow Patch",
  harness_patch: "Harness Patch",
  config_patch: "Config Patch",
};

const FIELD_LABELS_ZH: Record<string, string> = {
  id: "条目编号",
  title: "标题",
  summary: "摘要",
  rationale: "变更依据",
  description: "说明",
  pattern: "匹配模式",
  root_cause: "根因分析",
  recommended_action: "建议动作",
  action: "执行动作",
  command: "命令",
  scope: "生效范围",
  target_file: "目标文件",
  severity: "级别",
  note: "备注",
};

function isUnifiedDiff(text: string): boolean {
  const t = text.trim();
  return (
    /^---\s+/m.test(t) &&
    /^\+\+\+\s+/m.test(t) &&
    /^@@\s+/m.test(t)
  );
}

function extractReadableMarkdown(proposal: ProposalRecord): string {
  const payload = proposal.payload;
  if (!payload || typeof payload !== "object") return "";
  for (const key of ["markdown", "content", "note", "body", "patch_markdown", "summary_markdown"]) {
    const val = payload[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function extractPatchList(proposal: ProposalRecord): Array<Record<string, any>> {
  const payload = proposal.payload;
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.patches) && payload.patches.length > 0) {
    return payload.patches.filter((x: any) => x && typeof x === "object");
  }
  return [];
}

function extractStructuredEntries(proposal: ProposalRecord): Array<{ key: string; label: string; value: string; isMultiline: boolean }> {
  const payload = proposal.payload;
  if (!payload || typeof payload !== "object") return [];
  const skip = new Set(["id", "title", "comparison", "diff_preview", "markdown", "content", "note", "body", "patches"]);
  const out: Array<{ key: string; label: string; value: string; isMultiline: boolean }> = [];
  for (const [k, v] of Object.entries(payload)) {
    if (skip.has(k) || v === null || v === undefined || v === "") continue;
    const str =
      typeof v === "string"
        ? v.trim()
        : typeof v === "number" || typeof v === "boolean"
        ? String(v)
        : Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")
        ? v.join("、")
        : JSON.stringify(v, null, 2);
    if (!str) continue;
    out.push({
      key: k,
      label: FIELD_LABELS_ZH[k] || k,
      value: str,
      isMultiline: str.includes("\n") || str.length > 100,
    });
  }
  return out;
}

export interface ProposalPreviewBodyProps {
  proposal: ProposalRecord;
}

export const ProposalPreviewBody: React.FC<ProposalPreviewBodyProps> = ({ proposal }) => {
  const { locale, pick } = useI18n();
  const [showRawJson, setShowRawJson] = useState(false);

  const comparison = proposal.payload?.comparison;
  const readableMd = useMemo(() => extractReadableMarkdown(proposal), [proposal]);
  const patchList = useMemo(() => extractPatchList(proposal), [proposal]);
  const structuredEntries = useMemo(
    () => (readableMd || patchList.length > 0 || comparison ? [] : extractStructuredEntries(proposal)),
    [proposal, readableMd, patchList.length, comparison]
  );

  const diffPreview = useMemo(() => {
    const raw =
      proposal.diff_preview ||
      (typeof proposal.payload?.diff_preview === "string" ? proposal.payload.diff_preview : "");
    return raw.trim();
  }, [proposal]);

  const rawJson = useMemo(() => {
    if (!proposal.payload || typeof proposal.payload !== "object") return "";
    try {
      return JSON.stringify(proposal.payload, null, 2);
    } catch {
      return "";
    }
  }, [proposal.payload]);

  const kindKey = proposal.kind || "";
  const kindLabel =
    locale === "en-US"
      ? KIND_LABELS_EN[kindKey] || kindKey
      : KIND_LABELS_ZH[kindKey] || kindKey;

  const entryId =
    typeof proposal.payload?.id === "string" && proposal.payload.id.trim()
      ? proposal.payload.id.trim()
      : "";

  const cleanRationale = (proposal.rationale || "").trim();
  const showRationale =
    Boolean(cleanRationale) &&
    cleanRationale !== proposal.title?.trim() &&
    !readableMd.includes(cleanRationale);

  const hasReadableView = Boolean(
    comparison || readableMd || patchList.length > 0 || diffPreview || structuredEntries.length > 0
  );

  const openTargetFilePreview = () => {
    if (!proposal.target_file) return;
    window.dispatchEvent(
      new CustomEvent("wf:preview-local-file", {
        detail: {
          path: proposal.target_file,
          label: proposal.target_file.split(/[\\/]/).pop() || proposal.target_file,
        },
      })
    );
  };

  return (
    <div className="ade-proposal-preview" data-testid="proposal-readable-preview">
      {/* Compact deduplicated metadata strip */}
      {(proposal.target_file || entryId || kindLabel) && (
        <div className="ade-proposal-meta-strip">
          {kindLabel && <span className="badge ade-proposal-kind-pill">{kindLabel}</span>}
          {proposal.target_file && (
            <button
              type="button"
              className="ade-proposal-file-pill mono"
              title={proposal.target_file}
              onClick={openTargetFilePreview}
            >
              <FileText size={12} style={{ flexShrink: 0 }} />
              <span>{proposal.target_file}</span>
            </button>
          )}
          {entryId && <span className="badge mono ade-proposal-id-pill">{entryId}</span>}
        </div>
      )}

      {/* Rationale line when meaningful */}
      {showRationale && <p className="ade-proposal-rationale">{cleanRationale}</p>}

      {/* Primary human-readable content */}
      {comparison ? (
        <HarnessProbeCard comparison={comparison} keptBase={false} compact />
      ) : readableMd ? (
        <div
          className="ade-proposal-readable"
          tabIndex={0}
          role="region"
          aria-label={pick("提案可读内容", "Readable proposal content")}
        >
          <AgentMarkdown content={readableMd} />
        </div>
      ) : patchList.length > 0 ? (
        <div className="ade-proposal-patch-list">
          {patchList.map((p, idx) => {
            const pTarget = String(p.target_file || p.path || p.file || `补丁 #${idx + 1}`);
            const pTitle = String(p.title || p.summary || p.rationale || "");
            const pMd = String(p.markdown || p.content || p.patch || "");
            return (
              <div key={idx} className="ade-proposal-readable">
                <div className="ade-proposal-meta-strip" style={{ marginBottom: 6 }}>
                  <span className="badge mono">#{idx + 1}</span>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    {pTarget}
                  </span>
                </div>
                {pTitle && <p className="ade-proposal-rationale" style={{ marginBottom: 6 }}>{pTitle}</p>}
                {pMd && <AgentMarkdown content={pMd} />}
              </div>
            );
          })}
        </div>
      ) : diffPreview ? (
        isUnifiedDiff(diffPreview) ? (
          <pre
            className="mono ade-inbox-diff-pre"
            tabIndex={0}
            role="region"
            aria-label={pick("提案变更预览", "Proposal diff preview")}
          >
            {diffPreview}
          </pre>
        ) : (
          <div className="ade-proposal-readable">
            <AgentMarkdown content={diffPreview} />
          </div>
        )
      ) : structuredEntries.length > 0 ? (
        <div className="ade-proposal-readable ade-proposal-kv-list">
          {structuredEntries.map((ent) => (
            <div key={ent.key} className="ade-proposal-kv-item">
              <span className="ade-proposal-kv-label">{ent.label}</span>
              {ent.isMultiline ? (
                <div className="ade-proposal-kv-val">
                  <AgentMarkdown content={ent.value} />
                </div>
              ) : (
                <span className="ade-proposal-kv-val">{ent.value}</span>
              )}
            </div>
          ))}
        </div>
      ) : rawJson ? (
        <pre
          className="mono ade-inbox-diff-pre"
          tabIndex={0}
          role="region"
          aria-label={pick("提案数据预览", "Proposal payload preview")}
        >
          {rawJson}
        </pre>
      ) : null}

      {/* Optional quiet raw JSON disclosure when a readable view is shown */}
      {hasReadableView && rawJson && (
        <div className="ade-proposal-raw-wrap">
          <button
            type="button"
            className="ade-proposal-raw-toggle"
            data-testid="proposal-raw-json-toggle"
            aria-expanded={showRawJson}
            onClick={() => setShowRawJson((v) => !v)}
          >
            {showRawJson ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <Code2 size={11.5} />
            <span>{showRawJson ? pick("收起原始 JSON", "Hide Raw JSON") : pick("查看原始 JSON", "View Raw JSON")}</span>
          </button>
          {showRawJson && (
            <pre
              className="mono ade-inbox-diff-pre"
              style={{ marginTop: 6 }}
              tabIndex={0}
              role="region"
              aria-label={pick("提案原始 JSON", "Raw proposal JSON")}
            >
              {rawJson}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};
