import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  CornerDownLeft,
  FileText,
  LockKeyhole,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import type { SupervisorPermission } from "../types";
import { SmoothCollapse } from "./SmoothCollapse";

export interface PermissionApprovalCardProps {
  perm: SupervisorPermission;
  compact?: boolean;
  enableHotkeys?: boolean;
  onSelectOption?: (optionId: string) => void;
  onSelectPermOption?: (perm: SupervisorPermission, optionId: string, guidance?: string) => void;
}

const SUMMARY_KEYS = [
  "purpose",
  "Purpose",
  "reason",
  "Reason",
  "explanation",
  "Explanation",
  "description",
  "Description",
  "toolSummary",
  "tool_summary",
  "summary",
  "Summary",
  "Instruction",
  "instruction",
  "intent",
  "Intent",
];

const CMD_KEYS = ["CommandLine", "command", "cmd", "Command", "script", "Script"];
const PATH_KEYS = [
  "TargetFile",
  "AbsolutePath",
  "Path",
  "path",
  "file_path",
  "filePath",
  "target",
  "DirectoryPath",
  "SearchPath",
];
const URL_KEYS = ["url", "Url", "URL", "uri"];

function pickFirstString(obj: Record<string, any> | undefined, keys: string[]): string {
  if (!obj) return "";
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function inferCategoryFallback(kindRaw: string, titleRaw: string): string {
  const kind = kindRaw.toLowerCase();
  const low = titleRaw.toLowerCase();
  if (low.startsWith("mcp_") || low.includes("mcp")) return "MCP 工具";
  if (kind === "execute") return "执行命令";
  if (kind === "edit") return low.includes("write") || low.includes("create") ? "写入文件" : "修改文件";
  if (kind === "delete") return "删除文件";
  if (kind === "read") return "读取文件";
  if (kind === "search") return "检索代码";
  if (kind === "fetch") return "网络请求";
  return "敏感操作";
}

function inferPurposeFallback(
  kindRaw: string,
  titleRaw: string,
  raw: Record<string, any>,
  targetPreview: string
): string {
  const explicit = pickFirstString(raw, SUMMARY_KEYS);
  if (explicit) return explicit;
  const kind = kindRaw.toLowerCase();
  const target = targetPreview || titleRaw;
  if (kind === "execute") {
    const low = target.toLowerCase();
    if (/\bgit\b.*\bdiff\b/.test(low)) return "查看 Git 文件变更差异（只读检查，不修改代码）";
    if (/\bgit\b.*\bstatus\b/.test(low)) return "检查 Git 仓库工作区状态（只读）";
    if (/\bgit\b.*\b(log|show)\b/.test(low)) return "查看 Git 提交历史或详情（只读）";
    if (/\b(cargo\s+test|pytest|npm\s+test|vitest|jest)\b/.test(low)) return "运行自动化测试以验证代码修改";
    if (/\b(cargo\s+build|cargo\s+check|npm\s+run\s+build|tsc|vite\s+build)\b/.test(low)) {
      return "执行工程编译或类型检查";
    }
    return target ? `在工作目录中执行终端命令：${target.slice(0, 72)}` : "执行本地终端命令";
  }
  if (kind === "edit") return target ? `修改或写入文件 ${target}` : "修改或写入工作区文件";
  if (kind === "delete") return target ? `删除文件 ${target}（不可逆，请确认）` : "删除工作区文件";
  if (kind === "read") return target ? `读取文件 ${target} 以获取上下文` : "读取本地文件内容";
  if (kind === "search") return target ? `检索代码或目录：${target}` : "检索项目代码与文件";
  if (kind === "fetch") return target ? `访问外部资源 ${target}` : "发起外部网络请求";
  return titleRaw ? `调用「${titleRaw}」执行所需操作` : "执行操作前请求人工确认";
}

function inferQuestionTitle(category: string): string {
  switch (category) {
    case "读取文件":
      return "允许读取此文件吗？";
    case "执行命令":
      return "允许执行此命令吗？";
    case "只读检查":
      return "允许执行此只读检查吗？";
    case "修改文件":
      return "允许修改此文件吗？";
    case "写入文件":
      return "允许写入此文件吗？";
    case "删除文件":
      return "允许删除此文件吗？";
    case "检索代码":
      return "允许检索此目录吗？";
    case "网络请求":
      return "允许发起此网络请求吗？";
    case "MCP 工具":
      return "允许调用此工具吗？";
    default:
      return "允许执行此操作吗？";
  }
}

export const PermissionApprovalCard: React.FC<PermissionApprovalCardProps> = React.memo(({
  perm,
  compact = false,
  enableHotkeys = false,
  onSelectOption,
  onSelectPermOption,
}) => {
  const [showRaw, setShowRaw] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [rejectGuidance, setRejectGuidance] = useState("");
  const guideInputRef = useRef<HTMLInputElement | null>(null);

  const orderedOptions = useMemo(() => {
    const opts = perm.options || [];
    const allowOpts = opts.filter((o) => !String(o.kind || "").toLowerCase().includes("reject"));
    const rejectOpts = opts.filter((o) => String(o.kind || "").toLowerCase().includes("reject"));
    return [...allowOpts, ...rejectOpts];
  }, [perm.options]);

  const rejectOption = useMemo(
    () => orderedOptions.find((o) => String(o.kind || "").toLowerCase().includes("reject")),
    [orderedOptions]
  );

  // Reset selection & guidance when a different permission request renders in place
  useEffect(() => {
    setSelectedIndex(0);
    setRejectGuidance("");
    setShowRaw(false);
  }, [perm.request_id]);

  const clampedIndex = orderedOptions.length > 0
    ? Math.max(0, Math.min(selectedIndex, orderedOptions.length - 1))
    : 0;
  const activeOption = orderedOptions[clampedIndex];
  const isActiveReject = Boolean(
    activeOption && String(activeOption.kind || "").toLowerCase().includes("reject")
  );

  const submitOption = useCallback(
    (opt: { optionId: string; kind?: string } | undefined, guidanceText?: string) => {
      if (!opt) return;
      const isRej = String(opt.kind || "").toLowerCase().includes("reject");
      const cleanGuide = isRej ? (guidanceText ?? "").trim() : "";
      if (onSelectPermOption) {
        onSelectPermOption(perm, opt.optionId, cleanGuide || undefined);
      } else if (onSelectOption) {
        onSelectOption(opt.optionId);
      }
    },
    [onSelectOption, onSelectPermOption, perm]
  );

  // Keyboard navigation (1-9, Up/Down, Enter, Esc) when user isn't typing elsewhere
  useEffect(() => {
    if (!enableHotkeys || orderedOptions.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector(".sp-popover, .modal-backdrop, .ade-qsearch-backdrop")) return;
      const target = e.target as HTMLElement | null;
      const inOwnGuide = Boolean(guideInputRef.current && target === guideInputRef.current);
      if (
        !inOwnGuide &&
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (inOwnGuide) {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          submitOption(activeOption, rejectGuidance);
        } else if (e.key === "Escape") {
          e.preventDefault();
          guideInputRef.current?.blur();
        }
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => (i + 1) % orderedOptions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => (i - 1 + orderedOptions.length) % orderedOptions.length);
        return;
      }
      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < orderedOptions.length) {
          e.preventDefault();
          setSelectedIndex(idx);
          const picked = orderedOptions[idx];
          if (String(picked.kind || "").toLowerCase().includes("reject")) {
            window.setTimeout(() => guideInputRef.current?.focus(), 60);
          }
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        submitOption(activeOption, rejectGuidance);
        return;
      }
      if (e.key === "Escape" && rejectOption) {
        e.preventDefault();
        submitOption(rejectOption, "");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enableHotkeys, orderedOptions, activeOption, rejectOption, rejectGuidance, submitOption]);

  const info = useMemo(() => {
    const raw = (perm.raw_input && typeof perm.raw_input === "object" ? perm.raw_input : {}) as Record<string, any>;
    const permTitle = perm.tool_title || perm.title || perm.tool_kind || perm.kind || "敏感操作";
    const kind = String(perm.tool_kind || perm.kind || "other");
    const category = perm.action_category?.trim() || inferCategoryFallback(kind, permTitle);

    const cmdVal = pickFirstString(raw, CMD_KEYS);
    const pathVal = pickFirstString(raw, PATH_KEYS);
    const urlVal = pickFirstString(raw, URL_KEYS);
    const targetPreview =
      perm.target_preview?.trim() || cmdVal || pathVal || urlVal || "";
    const isCommand =
      Boolean(cmdVal) ||
      kind.toLowerCase() === "execute" ||
      category === "执行命令" ||
      category === "只读检查";

    const purpose =
      perm.purpose?.trim() || inferPurposeFallback(kind, permTitle, raw, targetPreview);
    const agentRationale =
      perm.agent_rationale?.trim() &&
      !purpose.includes(perm.agent_rationale.trim()) &&
      !perm.agent_rationale.trim().includes(purpose)
        ? perm.agent_rationale.trim()
        : "";

    const rawKeys = Object.keys(raw);
    const rawJson = rawKeys.length > 0 ? JSON.stringify(raw, null, 2) : "";
    const hasRawParams = rawKeys.length > 0;

    return {
      permTitle,
      category,
      purpose,
      agentRationale,
      targetPreview,
      isCommand,
      hasRawParams,
      rawJson,
    };
  }, [perm]);

  const questionTitle = inferQuestionTitle(info.category);
  const codeBarText = info.targetPreview || info.permTitle;

  return (
    <div
      className={`ade-perm-dock-card ${compact ? "is-compact" : ""} ${
        perm.privacy_warning ? "privacy-danger" : ""
      }`}
    >
      <div className="ade-perm-dock-head">
        <div className="ade-perm-dock-title">
          <span className="ade-perm-ico-badge" aria-hidden="true">
            {perm.privacy_warning ? (
              <ShieldAlert size={14} className="ade-perm-dock-ico" />
            ) : (
              <LockKeyhole size={14} className="ade-perm-dock-ico" />
            )}
          </span>
          <span className="ade-perm-dock-lead">{questionTitle}</span>
          <span
            className={`ade-perm-cat-pill ${
              info.category === "只读检查" || info.category === "读取文件"
                ? "is-readonly"
                : info.category === "删除文件" || info.category === "敏感操作"
                  ? "is-caution"
                  : ""
            }`}
          >
            {info.category}
          </span>
        </div>
      </div>

      {/* Calm rounded code + purpose bar (Antigravity sheet rhythm) */}
      <div className="ade-perm-dock-detail">
        <div className="ade-perm-dock-target-row">
          <div className="ade-perm-dock-target-wrap" title={codeBarText}>
            {info.isCommand ? (
              <Terminal size={12} className="ade-perm-target-ico" />
            ) : (
              <FileText size={12} className="ade-perm-target-ico" />
            )}
            <code className="mono ade-perm-dock-target">{codeBarText}</code>
          </div>
          {info.hasRawParams && (
            <button
              type="button"
              className="ade-perm-raw-toggle"
              onClick={() => setShowRaw((v) => !v)}
              aria-expanded={showRaw}
            >
              <span>{showRaw ? "收起参数" : "原始参数"}</span>
              <span className={`trace-group-caret ${showRaw ? "is-open" : ""}`}>
                <ChevronDown size={11} />
              </span>
            </button>
          )}
        </div>
        <div className="ade-perm-dock-purpose">
          <span className="ade-perm-purpose-tag">目的</span>
          <span className="ade-perm-purpose-text">{info.purpose}</span>
        </div>
        {info.agentRationale && (
          <div className="ade-perm-dock-rationale">
            <span className="ade-perm-rationale-label">上下文</span>
            <span className="ade-perm-rationale-text">{info.agentRationale}</span>
          </div>
        )}
        {info.rawJson && (
          <SmoothCollapse open={showRaw}>
            <pre className="mono ade-perm-dock-cmd">{info.rawJson}</pre>
          </SmoothCollapse>
        )}
      </div>

      {perm.privacy_warning && (
        <div className="ade-perm-dock-warn">
          <AlertTriangle size={12} />
          <span>{perm.privacy_warning}</span>
        </div>
      )}

      {/* Numbered full-width selectable options (1..N) */}
      {orderedOptions.length > 0 && (
        <div className="ade-perm-opt-list" role="radiogroup" aria-label={questionTitle}>
          {orderedOptions.map((opt, idx) => {
            const optKind = String(opt.kind || "").toLowerCase();
            const isReject = optKind.includes("reject");
            const isSelected = idx === clampedIndex;
            return (
              <div key={opt.optionId} className="ade-perm-opt-item">
                <button
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`ade-perm-opt-row ${isSelected ? "is-selected" : ""} ${
                    isReject ? "is-reject" : ""
                  }`}
                  onClick={() => {
                    setSelectedIndex(idx);
                    if (isReject) {
                      window.setTimeout(() => guideInputRef.current?.focus(), 60);
                    }
                  }}
                  onDoubleClick={() => submitOption(opt, rejectGuidance)}
                >
                  <span className="ade-perm-opt-num" aria-hidden="true">
                    {idx + 1}
                  </span>
                  <span className="ade-perm-opt-text">
                    <span className="ade-perm-opt-label">{opt.name}</span>
                    {isReject && (
                      <span className="ade-perm-opt-hint">
                        （取消本次操作，或告诉 AI 改怎么做）
                      </span>
                    )}
                  </span>
                </button>
                {isReject && (
                  <SmoothCollapse open={isSelected}>
                    <div className="ade-perm-reject-guide">
                      <input
                        ref={guideInputRef}
                        type="text"
                        className="ade-perm-guide-input"
                        value={rejectGuidance}
                        onChange={(e) => setRejectGuidance(e.target.value)}
                        placeholder="告诉 AI 改怎么做（可选，直接回车或点「确认拒绝」即拒绝）"
                      />
                    </div>
                  </SmoothCollapse>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Bottom-anchored Submit / Quick Reject bar */}
      <div className="ade-perm-dock-foot">
        {!compact && orderedOptions.length > 1 && (
          <span className="ade-perm-kbd-hint">
            1–{orderedOptions.length} 选择 · Enter 确认 · Esc 拒绝
          </span>
        )}
        <div className="ade-perm-dock-actions">
          {!isActiveReject && rejectOption && (
            <button
              type="button"
              className="btn ade-perm-btn ade-perm-btn-reject"
              onClick={() => submitOption(rejectOption, "")}
            >
              <X size={13} strokeWidth={2.25} aria-hidden="true" />
              <span>{rejectOption.name}</span>
            </button>
          )}
          {activeOption && (
            <button
              type="button"
              className={`btn ade-perm-btn ade-perm-btn-submit ${
                isActiveReject ? "is-reject" : "btn-primary"
              }`}
              onClick={() => submitOption(activeOption, rejectGuidance)}
            >
              <span>{isActiveReject ? "确认拒绝" : "确认"}</span>
              <CornerDownLeft size={13} strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
