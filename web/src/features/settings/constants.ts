import type { SelectOption } from "../../components/SelectPopover";
import type { ResolvedLocale } from "../../i18n/types";

export type SettingsSubTab =
  | "general"
  | "appearance"
  | "theme"
  | "shortcuts"
  | "notifications"
  | "agent"
  | "usage"
  | "security"
  | "env"
  | "remote"
  | "logs";

export const PERMISSION_OPTIONS: SelectOption[] = [
  { value: "auto_safe_all", label: "编辑与只读放行", subtitle: "自动放行读取与安全编辑，危险命令需审批" },
  { value: "auto_wf_read", label: "安全只读放行", subtitle: "仅自动放行读取操作，写入与命令需审批" },
  { value: "ask_all", label: "严格审批", subtitle: "所有工具调用均需人工确认" },
];

export function getPermissionOptions(locale: ResolvedLocale): SelectOption[] {
  if (locale === "en-US") {
    return [
      { value: "auto_safe_all", label: "Auto-Allow Safe Edits & Reads", subtitle: "Allows reads & safe workspace edits; asks for risky commands" },
      { value: "auto_wf_read", label: "Read-Only Auto-Allow", subtitle: "Allows reads only; asks before edits or shell commands" },
      { value: "ask_all", label: "Ask Every Time", subtitle: "Requires manual confirmation for every tool call" },
    ];
  }
  return PERMISSION_OPTIONS;
}

export const LOG_LEVEL_OPTIONS: SelectOption[] = [
  { value: "DEBUG", label: "DEBUG", subtitle: "包含最详尽的调试诊断信息" },
  { value: "INFO", label: "INFO", subtitle: "常规启动、接口与工作流运行日志（推荐）" },
  { value: "WARNING", label: "WARNING", subtitle: "仅记录警告、慢请求与错误" },
  { value: "ERROR", label: "ERROR", subtitle: "仅记录异常与失败" },
];

export function getLogLevelOptions(locale: ResolvedLocale): SelectOption[] {
  if (locale === "en-US") {
    return [
      { value: "DEBUG", label: "DEBUG", subtitle: "Verbose diagnostic and trace logs" },
      { value: "INFO", label: "INFO", subtitle: "Standard startup, API, and workflow logs (recommended)" },
      { value: "WARNING", label: "WARNING", subtitle: "Warnings, slow APIs, and errors only" },
      { value: "ERROR", label: "ERROR", subtitle: "Errors and failures only" },
    ];
  }
  return LOG_LEVEL_OPTIONS;
}

export const LOG_FILTER_LEVELS: SelectOption[] = [
  { value: "ALL", label: "全部级别" },
  { value: "DEBUG", label: "DEBUG" },
  { value: "INFO", label: "INFO" },
  { value: "WARNING", label: "WARNING" },
  { value: "ERROR", label: "ERROR" },
];

export function getLogFilterLevels(locale: ResolvedLocale): SelectOption[] {
  if (locale === "en-US") {
    return [
      { value: "ALL", label: "All Levels" },
      { value: "DEBUG", label: "DEBUG" },
      { value: "INFO", label: "INFO" },
      { value: "WARNING", label: "WARNING" },
      { value: "ERROR", label: "ERROR" },
    ];
  }
  return LOG_FILTER_LEVELS;
}

export const LOG_SOURCE_OPTIONS: SelectOption[] = [
  { value: "all", label: "全部来源" },
  { value: "sidecar", label: "引擎启动" },
  { value: "server", label: "Server 核心" },
  { value: "http", label: "HTTP 请求" },
  { value: "overview", label: "Overview 聚合" },
  { value: "system", label: "系统操作" },
];

export function getLogSourceOptions(locale: ResolvedLocale): SelectOption[] {
  if (locale === "en-US") {
    return [
      { value: "all", label: "All Sources" },
      { value: "sidecar", label: "Engine Boot" },
      { value: "server", label: "Server Core" },
      { value: "http", label: "HTTP Requests" },
      { value: "overview", label: "Overview" },
      { value: "system", label: "System" },
    ];
  }
  return LOG_SOURCE_OPTIONS;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
