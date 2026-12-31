import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  CornerDownLeft,
  FileText,
  GitFork,
  LockKeyhole,
  MessageSquareText,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import type { SupervisorPermission } from "../types";
import { useI18n, type ResolvedLocale } from "../i18n";
import { SmoothCollapse } from "./SmoothCollapse";
import {
  classifySubagentTool,
  formatManageSubagentsAction,
  formatSubagentTargetPreview,
  formatSubagentWho,
} from "../utils/toolCallDescribe";

export interface PermissionApprovalCardProps {
  perm: SupervisorPermission;
  compact?: boolean;
  enableHotkeys?: boolean;
  highlighted?: boolean;
  onSelectOption?: (optionId: string) => void;
  onSelectPermOption?: (perm: SupervisorPermission, optionId: string, guidance?: string) => void;
}

export function usePermissionDockFlash(
  sessionId: string | null | undefined,
  permissions: SupervisorPermission[],
  dockRef: React.RefObject<HTMLDivElement | null>
): string | null {
  const pendingRef = useRef<{ until: number; sessionId: string; requestId: string }>({
    until: 0,
    sessionId: "",
    requestId: "",
  });
  const permissionsRef = useRef(permissions);
  permissionsRef.current = permissions;
  const [flashState, setFlashState] = useState<{ id: string; seq: number } | null>(null);

  const triggerFlash = useCallback(
    (reqId?: string) => {
      const list = permissionsRef.current;
      if (!list || list.length === 0) return;
      const cleanReq = (reqId || "").trim();
      const matched =
        (cleanReq && list.find((p) => p.request_id === cleanReq)?.request_id) ||
        list[0]?.request_id ||
        null;
      if (!matched) return;
      const dockEl = dockRef.current;
      if (dockEl) {
        const escapedId =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(matched)
            : matched.replace(/["\\]/g, "\\$&");
        const targetCard =
          dockEl.querySelector<HTMLElement>(`.ade-perm-dock-card[data-request-id="${escapedId}"]`) ||
          dockEl;
        targetCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
      setFlashState((prev) => ({ id: matched, seq: (prev?.seq ?? 0) + 1 }));
    },
    [dockRef]
  );

  useEffect(() => {
    if (!flashState) return;
    const timer = window.setTimeout(() => setFlashState(null), 1500);
    return () => window.clearTimeout(timer);
  }, [flashState]);

  useEffect(() => {
    const onFocusDock = (ev: Event) => {
      const detailObj = (ev as CustomEvent<{ sessionId?: string; requestId?: string }>).detail;
      const targetSid = (detailObj?.sessionId || "").trim();
      const targetReq = (detailObj?.requestId || "").trim();
      const curSid = (sessionId || "").trim();
      if (targetSid && curSid && targetSid !== curSid) {
        pendingRef.current = { until: Date.now() + 2500, sessionId: targetSid, requestId: targetReq };
        return;
      }
      pendingRef.current = {
        until: Date.now() + 2500,
        sessionId: targetSid || curSid,
        requestId: targetReq,
      };
      if (permissionsRef.current.length > 0) {
        pendingRef.current.until = 0;
        window.requestAnimationFrame(() => triggerFlash(targetReq));
      }
    };
    window.addEventListener("wf:focus-permission-dock", onFocusDock);
    return () => window.removeEventListener("wf:focus-permission-dock", onFocusDock);
  }, [sessionId, triggerFlash]);

  useEffect(() => {
    const pending = pendingRef.current;
    const curSid = (sessionId || "").trim();
    if (
      permissions.length > 0 &&
      pending.until > Date.now() &&
      (!pending.sessionId || !curSid || pending.sessionId === curSid)
    ) {
      const reqId = pending.requestId;
      pending.until = 0;
      window.requestAnimationFrame(() => triggerFlash(reqId));
    }
  }, [permissions.length, sessionId, triggerFlash]);

  return flashState?.id ?? null;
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

function inferCategoryFallback(
  kindRaw: string,
  titleRaw: string,
  raw: Record<string, any>,
  isEn: boolean
): string {
  const kind = kindRaw.toLowerCase();
  const low = titleRaw.trim().toLowerCase();
  if (
    classifySubagentTool(titleRaw, raw) !== null ||
    low.includes("orlo_acp_delegate") ||
    low.includes("orlo_acp_fanout")
  ) {
    return isEn ? "Subagent" : "子智能体协作";
  }
  if (low.startsWith("mcp_") || low.includes("mcp")) return isEn ? "MCP Tool" : "MCP 工具";
  if (kind === "execute") return isEn ? "Run Command" : "执行命令";
  if (kind === "edit") {
    return low.includes("write") || low.includes("create")
      ? isEn ? "Write File" : "写入文件"
      : isEn ? "Edit File" : "修改文件";
  }
  if (kind === "delete") return isEn ? "Delete File" : "删除文件";
  if (kind === "read") return isEn ? "Read File" : "读取文件";
  if (kind === "search") return isEn ? "Search Code" : "检索代码";
  if (kind === "fetch") return isEn ? "Network" : "网络请求";
  return isEn ? "Sensitive Action" : "敏感操作";
}

function normalizeCategoryDisplay(rawCategory: string, isEn: boolean): string {
  const c = rawCategory.trim();
  if (!isEn) {
    const enToZh: Record<string, string> = {
      "Read File": "读取文件",
      "Run Command": "执行命令",
      "Read-only Check": "只读检查",
      "MCP · Read-only": "MCP · 只读",
      "Edit File": "修改文件",
      "Write File": "写入文件",
      "Delete File": "删除文件",
      "Search Code": "检索代码",
      "Network": "网络请求",
      "MCP Tool": "MCP 工具",
      "Subagent": "子智能体协作",
      "Sensitive Action": "敏感操作",
    };
    return enToZh[c] || c;
  }
  const zhToEn: Record<string, string> = {
    "读取文件": "Read File",
    "执行命令": "Run Command",
    "只读检查": "Read-only Check",
    "MCP · 只读": "MCP · Read-only",
    "修改文件": "Edit File",
    "写入文件": "Write File",
    "删除文件": "Delete File",
    "检索代码": "Search Code",
    "网络请求": "Network",
    "MCP 工具": "MCP Tool",
    "子智能体协作": "Subagent",
    "敏感操作": "Sensitive Action",
  };
  return zhToEn[c] || c;
}

function inferPurposeFallback(
  kindRaw: string,
  titleRaw: string,
  raw: Record<string, any>,
  targetPreview: string,
  isEn: boolean
): string {
  const subKind = classifySubagentTool(titleRaw, raw);
  if (subKind) {
    const explicitSub = pickFirstString(raw, ["purpose", "Purpose", "reason", "Reason", "toolSummary", "tool_summary"]);
    if (explicitSub) return explicitSub;
    if (subKind === "invoke") {
      const who = formatSubagentWho(raw);
      const prompt = pickFirstString(raw, ["Prompt", "prompt", "prompt_preview"]);
      const snippet = prompt.length > 56 ? `${prompt.slice(0, 55)}…` : prompt;
      if (isEn) {
        if (who && snippet) return `Launch background subagent "${who}": ${snippet}`;
        if (who) return `Launch background subagent "${who}" to assist with task`;
        return snippet ? `Launch background subagent: ${snippet}` : "Launch background subagent to assist with task";
      }
      if (who && snippet) return `在后台派发子智能体「${who}」执行任务：${snippet}`;
      if (who) return `在后台启动并派发子智能体「${who}」协助执行任务`;
      return snippet ? `在后台派发子智能体执行任务：${snippet}` : "在后台启动并派发子智能体协助执行当前任务";
    }
    if (subKind === "define") {
      const name = pickFirstString(raw, ["Name", "name"]);
      if (isEn) return name ? `Define subagent type "${name}" for this conversation` : "Define a new subagent type";
      return name ? `定义子智能体类型「${name}」以供当前会话调用` : "定义新的子智能体角色与能力配置";
    }
    if (subKind === "manage") {
      const actLabel = formatManageSubagentsAction(raw, isEn);
      if (isEn) return actLabel || "Inspect or manage active subagent lifecycle";
      return actLabel || "查询或管理当前会话的子智能体生命周期";
    }
    const msg = pickFirstString(raw, ["Message", "message"]);
    const snippet = msg.length > 56 ? `${msg.slice(0, 55)}…` : msg;
    if (isEn) return snippet ? `Send message to active subagent: ${snippet}` : "Send a follow-up message to an active subagent";
    return snippet ? `向子智能体发送协作指令：${snippet}` : "向运行中的子智能体发送后续协作消息";
  }

  const explicit = pickFirstString(raw, SUMMARY_KEYS);
  if (explicit) return explicit;
  const kind = kindRaw.toLowerCase();
  const target = targetPreview || stripRunPrefix(titleRaw);
  if (isEn) {
    if (kind === "execute") return target ? `Run command: ${target.slice(0, 72)}` : "Run local shell command";
    if (kind === "edit") return target ? `Modify file ${target}` : "Modify workspace file";
    if (kind === "delete") return target ? `Delete ${target} (irreversible)` : "Delete workspace file";
    if (kind === "read") return target ? `Read ${target}` : "Read local file contents";
    if (kind === "search") return target ? `Search ${target}` : "Search workspace files & code";
    if (kind === "fetch") return target ? `Request ${target}` : "Make external network request";
    return target ? `Invoke tool \`${target}\`` : "Requesting approval before running action";
  }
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
  return target ? `调用「${target}」执行所需操作` : "执行操作前请求人工确认";
}

function localizePermissionOptionName(rawName: string | undefined, kind: string | undefined, isEn: boolean): string {
  const trimmed = String(rawName || "").trim();
  const norm = trimmed.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (norm === "allow" || norm === "approve" || norm === "yes" || norm === "accept" || trimmed === "允许") {
    return isEn ? "Allow" : "允许";
  }
  if (norm === "allow once" || norm === "approve once" || trimmed === "仅本次允许" || trimmed === "允许一次") {
    return isEn ? "Allow Once" : trimmed === "允许一次" ? "允许一次" : "仅本次允许";
  }
  if (
    norm === "allow always" ||
    norm === "always allow" ||
    norm === "allow session" ||
    norm === "allow for session" ||
    trimmed === "始终允许" ||
    trimmed === "本会话始终允许" ||
    trimmed === "本会话始终允许写入"
  ) {
    if (isEn) {
      return trimmed === "本会话始终允许写入"
        ? "Always Allow Writes"
        : trimmed === "本会话始终允许"
          ? "Always Allow in Session"
          : "Always Allow";
    }
    return trimmed || "始终允许";
  }
  if (norm === "deny" || norm === "reject" || norm === "reject once" || norm === "deny once" || norm === "cancel" || norm === "no" || trimmed === "拒绝") {
    return isEn ? "Reject" : "拒绝";
  }
  if (norm === "deny always" || norm === "reject always" || norm === "always deny" || norm === "always reject" || trimmed === "始终拒绝") {
    return isEn ? "Always Reject" : "始终拒绝";
  }
  if (!trimmed) {
    const k = String(kind || "").toLowerCase();
    if (k.includes("reject_always")) return isEn ? "Always Reject" : "始终拒绝";
    if (k.includes("reject")) return isEn ? "Reject" : "拒绝";
    if (k.includes("allow_always")) return isEn ? "Always Allow" : "始终允许";
    if (k.includes("allow_once")) return isEn ? "Allow Once" : "仅本次允许";
    return isEn ? "Allow" : "允许";
  }
  return trimmed;
}

function stripRunPrefix(title: string): string {
  const trimmed = title.trim();
  if (trimmed.toLowerCase() === "invoke subagent") return trimmed;
  return trimmed.replace(/^(run|call|invoke|use)\s+/i, "").trim() || trimmed;
}

function inferQuestionTitle(category: string, _locale: ResolvedLocale, isEn: boolean): string {
  switch (category) {
    case "读取文件":
    case "Read File":
      return isEn ? "Allow reading this file?" : "允许读取此文件吗？";
    case "执行命令":
    case "Run Command":
      return isEn ? "Allow running this command?" : "允许执行此命令吗？";
    case "只读检查":
    case "Read-only Check":
      return isEn ? "Allow this read-only check?" : "允许执行此只读检查吗？";
    case "MCP · 只读":
    case "MCP · Read-only":
      return isEn ? "Allow this read-only tool?" : "允许调用此只读工具吗？";
    case "修改文件":
    case "Edit File":
      return isEn ? "Allow editing this file?" : "允许修改此文件吗？";
    case "写入文件":
    case "Write File":
      return isEn ? "Allow writing this file?" : "允许写入此文件吗？";
    case "删除文件":
    case "Delete File":
      return isEn ? "Allow deleting this file?" : "允许删除此文件吗？";
    case "检索代码":
    case "Search Code":
      return isEn ? "Allow searching this workspace?" : "允许检索此目录吗？";
    case "网络请求":
    case "Network":
      return isEn ? "Allow this network request?" : "允许发起此网络请求吗？";
    case "MCP 工具":
    case "MCP Tool":
      return isEn ? "Allow running this tool?" : "允许调用此工具吗？";
    case "子智能体协作":
    case "Subagent":
      return isEn ? "Allow this subagent action?" : "允许执行此子智能体协作吗？";
    default:
      return isEn ? "Allow this action?" : "允许执行此操作吗？";
  }
}

export const PermissionApprovalCard: React.FC<PermissionApprovalCardProps> = React.memo(({
  perm,
  compact = false,
  enableHotkeys = false,
  highlighted = false,
  onSelectOption,
  onSelectPermOption,
}) => {
  const { locale, isEn, t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);
  const [showRejectGuide, setShowRejectGuide] = useState(false);
  const [rejectGuidance, setRejectGuidance] = useState("");
  const guideInputRef = useRef<HTMLInputElement | null>(null);

  const { allowOptions, rejectOptions, primaryAllow, secondaryAllows, primaryReject } = useMemo(() => {
    const opts = perm.options || [];
    const allows = opts.filter((o) => !String(o.kind || "").toLowerCase().includes("reject"));
    const rejects = opts.filter((o) => String(o.kind || "").toLowerCase().includes("reject"));
    // Prefer allow_once / first allow as primary rightmost CTA; extra allows (e.g. allow_always) as secondary buttons
    const primaryAllowIdx = allows.findIndex((o) => {
      const k = String(o.kind || "").toLowerCase();
      return k.includes("allow_once") || k === "allow";
    });
    const resolvedIdx = primaryAllowIdx >= 0 ? primaryAllowIdx : 0;
    const primary = allows[resolvedIdx];
    const secondaries = allows.filter((_, idx) => idx !== resolvedIdx);
    const primReject =
      rejects.find((o) => !String(o.kind || "").toLowerCase().includes("always")) || rejects[0];
    return {
      allowOptions: allows,
      rejectOptions: rejects,
      primaryAllow: primary,
      secondaryAllows: secondaries,
      primaryReject: primReject,
    };
  }, [perm.options]);

  // Reset state when a different permission request renders in place
  useEffect(() => {
    setShowRejectGuide(false);
    setRejectGuidance("");
    setShowRaw(false);
  }, [perm.request_id]);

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

  // Direct keyboard shortcuts: Enter approves primary, Esc rejects (or closes guidance input)
  useEffect(() => {
    if (!enableHotkeys || (allowOptions.length === 0 && rejectOptions.length === 0)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector(".sp-popover, dialog[open], .modal-backdrop, .ade-qsearch-backdrop")) {
        return;
      }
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
        if (e.key === "Enter" && !e.shiftKey && primaryReject) {
          e.preventDefault();
          submitOption(primaryReject, rejectGuidance);
        } else if (e.key === "Escape") {
          e.preventDefault();
          setShowRejectGuide(false);
          guideInputRef.current?.blur();
        }
        return;
      }
      if (e.key === "Enter" && primaryAllow) {
        e.preventDefault();
        submitOption(primaryAllow);
        return;
      }
      if (e.key === "Escape" && primaryReject) {
        e.preventDefault();
        submitOption(primaryReject, "");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enableHotkeys, allowOptions.length, rejectOptions.length, primaryAllow, primaryReject, rejectGuidance, submitOption]);

  const info = useMemo(() => {
    const raw = (perm.raw_input && typeof perm.raw_input === "object" ? perm.raw_input : {}) as Record<string, any>;
    const localizeFanout = (s: string) =>
      isEn
        ? s.replace(/多 Agent 并行扇出审批\s*[·・-]\s*(\d+)\s*个子任务/g, "Multi-Agent Parallel Fan-Out Approval · $1 subtasks")
        : s;
    const rawPermTitle = perm.tool_title || perm.title || perm.tool_kind || perm.kind || (isEn ? "Sensitive Action" : "敏感操作");
    const permTitle = localizeFanout(String(rawPermTitle));
    const kind = String(perm.tool_kind || perm.kind || "other");
    const rawCat = perm.action_category?.trim() || inferCategoryFallback(kind, permTitle, raw, isEn);
    const category = normalizeCategoryDisplay(rawCat, isEn);

    const cmdVal = pickFirstString(raw, CMD_KEYS);
    const pathVal = pickFirstString(raw, PATH_KEYS);
    const urlVal = pickFirstString(raw, URL_KEYS);
    const subagentPreview = formatSubagentTargetPreview(permTitle, raw, isEn);
    const targetPreview = localizeFanout(
      perm.target_preview?.trim() || subagentPreview || cmdVal || pathVal || urlVal || ""
    );
    const isSubagent = category === "子智能体协作" || category === "Subagent";
    const isCommand =
      Boolean(cmdVal) ||
      kind.toLowerCase() === "execute" ||
      category === "执行命令" ||
      category === "Run Command" ||
      category === "只读检查" ||
      category === "Read-only Check";

    const purpose = localizeFanout(
      perm.purpose?.trim() || inferPurposeFallback(kind, permTitle, raw, targetPreview, isEn)
    );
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
      isSubagent,
      isCommand,
      hasRawParams,
      rawJson,
    };
  }, [perm, isEn]);

  const questionTitle = inferQuestionTitle(info.category, locale, isEn);
  const codeBarText = info.targetPreview || stripRunPrefix(info.permTitle);
  const canGuideReject = Boolean(primaryReject && onSelectPermOption);
  const isReadonlyCategory =
    info.category === "只读检查" ||
    info.category === "读取文件" ||
    info.category.includes("只读") ||
    info.category.toLowerCase().includes("read");
  const isCautionCategory =
    info.category === "删除文件" ||
    info.category === "敏感操作" ||
    info.category === "Delete File" ||
    info.category === "Sensitive Action";

  return (
    <div
      data-request-id={perm.request_id}
      className={`ade-perm-dock-card ${compact ? "is-compact" : ""} ${
        perm.privacy_warning ? "privacy-danger" : ""
      } ${highlighted ? "is-notif-flash" : ""}`.trim()}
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
              isReadonlyCategory
                ? "is-readonly"
                : isCautionCategory
                  ? "is-caution"
                  : ""
            }`}
          >
            {info.category}
          </span>
        </div>
      </div>

      {/* Calm rounded target + human-readable purpose bar */}
      <div className="ade-perm-dock-detail">
        <div className="ade-perm-dock-target-row">
          <div className="ade-perm-dock-target-wrap" title={codeBarText}>
            {info.isSubagent ? (
              <GitFork size={12} className="ade-perm-target-ico" />
            ) : info.isCommand ? (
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
              <span>{showRaw ? t("perm.hideParams") : t("perm.rawParams")}</span>
              <span className={`trace-group-caret ${showRaw ? "is-open" : ""}`}>
                <ChevronDown size={11} />
              </span>
            </button>
          )}
        </div>
        <div className="ade-perm-dock-purpose">
          <span className="ade-perm-purpose-tag">{t("perm.purpose")}</span>
          <span className="ade-perm-purpose-text" title={info.purpose}>{info.purpose}</span>
        </div>
        {info.agentRationale && (
          <div className="ade-perm-dock-rationale">
            <span className="ade-perm-rationale-label">{t("perm.context")}</span>
            <span className="ade-perm-rationale-text">{info.agentRationale}</span>
          </div>
        )}
        {info.rawJson && (
          <SmoothCollapse open={showRaw}>
            <pre className="mono ade-perm-dock-cmd" tabIndex={0} role="region" aria-label={t("perm.rawParams")}>{info.rawJson}</pre>
          </SmoothCollapse>
        )}
      </div>

      {perm.privacy_warning && (
        <div className="ade-perm-dock-warn">
          <AlertTriangle size={12} />
          <span>{perm.privacy_warning}</span>
        </div>
      )}

      {/* Optional reject-with-guidance drawer (only opens when user clicks "Guide AI…") */}
      {canGuideReject && primaryReject && (
        <SmoothCollapse open={showRejectGuide}>
          <div className="ade-perm-reject-bar">
            <input
              ref={guideInputRef}
              type="text"
              className="ade-perm-guide-input"
              value={rejectGuidance}
              onChange={(e) => setRejectGuidance(e.target.value)}
              placeholder={t("perm.guidePlaceholder")}
            />
            <button
              type="button"
              className="btn ade-perm-btn ade-perm-btn-reject-send"
              onClick={() => submitOption(primaryReject, rejectGuidance)}
            >
              <span>{t("perm.rejectWithGuide")}</span>
              <CornerDownLeft size={12} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </div>
        </SmoothCollapse>
      )}

      {/* Direct 1-click interactive Allow / Reject action footer */}
      <div className="ade-perm-dock-foot">
        <div className="ade-perm-foot-left">
          {!compact && canGuideReject && (
            <button
              type="button"
              className={`ade-perm-guide-toggle ${showRejectGuide ? "is-open" : ""}`}
              onClick={() => {
                setShowRejectGuide((prev) => {
                  const next = !prev;
                  if (next) {
                    window.setTimeout(() => guideInputRef.current?.focus(), 60);
                  }
                  return next;
                });
              }}
              aria-expanded={showRejectGuide}
              title={t("perm.guideToggleTip")}
            >
              <MessageSquareText size={12} aria-hidden="true" />
              <span>{showRejectGuide ? t("perm.guideClose") : t("perm.guideToggle")}</span>
            </button>
          )}
          {!compact && enableHotkeys && (primaryAllow || primaryReject) && (
            <span className="ade-perm-kbd-hint">
              {primaryAllow && primaryReject
                ? t("perm.kbdBoth")
                : primaryAllow
                  ? t("perm.kbdAllow")
                  : t("perm.kbdReject")}
            </span>
          )}
        </div>
        <div className="ade-perm-dock-actions">
          {rejectOptions.map((opt) => (
            <button
              key={opt.optionId}
              type="button"
              className="btn ade-perm-btn ade-perm-btn-reject"
              onClick={() => submitOption(opt, showRejectGuide ? rejectGuidance : "")}
            >
              <X size={13} strokeWidth={2.25} aria-hidden="true" />
              <span>{localizePermissionOptionName(opt.name, opt.kind, isEn)}</span>
            </button>
          ))}
          {secondaryAllows.map((opt) => (
            <button
              key={opt.optionId}
              type="button"
              className="btn ade-perm-btn ade-perm-btn-secondary"
              onClick={() => submitOption(opt)}
            >
              <span>{localizePermissionOptionName(opt.name, opt.kind, isEn)}</span>
            </button>
          ))}
          {primaryAllow && (
            <button
              type="button"
              className="btn btn-primary ade-perm-btn ade-perm-btn-submit"
              onClick={() => submitOption(primaryAllow)}
            >
              <Check size={13} strokeWidth={2.4} aria-hidden="true" />
              <span>{localizePermissionOptionName(primaryAllow.name, primaryAllow.kind, isEn)}</span>
              {enableHotkeys && !compact && (
                <CornerDownLeft size={12} strokeWidth={2.1} aria-hidden="true" className="ade-perm-enter-ico" />
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
