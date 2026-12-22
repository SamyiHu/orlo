import type { SelectOption } from "../../components/SelectPopover";

export type SettingsSubTab = "general" | "theme" | "security" | "env" | "logs";

export const PERMISSION_OPTIONS: SelectOption[] = [
  { value: "auto_safe_all", label: "编辑与只读放行", subtitle: "自动放行读取与安全编辑，危险命令需审批" },
  { value: "auto_wf_read", label: "安全只读放行", subtitle: "仅自动放行读取操作，写入与命令需审批" },
  { value: "ask_all", label: "严格审批", subtitle: "所有工具调用均需人工确认" },
];

export const LOG_LEVEL_OPTIONS: SelectOption[] = [
  { value: "DEBUG", label: "DEBUG", subtitle: "包含最详尽的调试诊断信息" },
  { value: "INFO", label: "INFO", subtitle: "常规启动、接口与工作流运行日志（推荐）" },
  { value: "WARNING", label: "WARNING", subtitle: "仅记录警告、慢请求与错误" },
  { value: "ERROR", label: "ERROR", subtitle: "仅记录异常与失败" },
];

export const LOG_FILTER_LEVELS: SelectOption[] = [
  { value: "ALL", label: "全部级别" },
  { value: "DEBUG", label: "DEBUG" },
  { value: "INFO", label: "INFO" },
  { value: "WARNING", label: "WARNING" },
  { value: "ERROR", label: "ERROR" },
];

export const LOG_SOURCE_OPTIONS: SelectOption[] = [
  { value: "all", label: "全部来源" },
  { value: "sidecar", label: "引擎启动" },
  { value: "server", label: "Server 核心" },
  { value: "http", label: "HTTP 请求" },
  { value: "overview", label: "Overview 聚合" },
  { value: "system", label: "系统操作" },
];

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
