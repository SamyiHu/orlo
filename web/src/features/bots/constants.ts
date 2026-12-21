export const RUNTIME_STATUS_META: Record<
  string,
  { label: string; dotClass: string; badgeClass: string }
> = {
  watching: { label: "监听中", dotClass: "online", badgeClass: "badge-emerald" },
  running: { label: "执行中", dotClass: "online", badgeClass: "badge-accent" },
  cooldown: { label: "冷却中", dotClass: "warn", badgeClass: "badge-amber" },
  error: { label: "异常", dotClass: "offline", badgeClass: "badge-danger" },
  paused: { label: "已暂停", dotClass: "", badgeClass: "" },
};

export const TRIGGER_LABELS: Record<string, string> = {
  file_watch: "文件监听",
  cron: "Cron 定时",
  git_watch: "Git 监听",
  webhook: "Webhook",
  manual: "手动触发",
};

export const DELIVERY_LABELS: Record<string, string> = {
  silent_log: "静默记录",
  gate_review: "L2 审批门",
  open_session: "自动开会话",
};

export const RUN_STATUS_META: Record<string, { label: string; badgeClass: string }> = {
  SUCCEEDED: { label: "成功", badgeClass: "badge-emerald" },
  WAITING_HUMAN: { label: "待人工审批", badgeClass: "badge-amber" },
  RUNNING: { label: "运行中", badgeClass: "badge-accent" },
  FAILED: { label: "失败", badgeClass: "badge-danger" },
  FILTERED: { label: "预过滤拦截", badgeClass: "" },
  SKIPPED: { label: "冷却跳过", badgeClass: "" },
};

export function fmtTime(iso?: string | null): string {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 19);
}

export function fmtDuration(ms?: number | null): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function defaultBotDraft(): Record<string, any> {
  return {
    id: `sentinel_${Math.random().toString(36).slice(2, 7)}`,
    name: "新建后台哨兵",
    description: "",
    enabled: false,
    trigger: {
      kind: "file_watch",
      watch_dir: "${ORLO_ROOT}/logs",
      glob: "*.log",
      debounce_sec: 2.0,
      cron: "0 9 * * 1-5",
      git_repo_dir: "${ORLO_ROOT}",
      git_branch: "main",
    },
    prefilter: {
      enabled: true,
      filename_glob: "*.log",
      keywords: ["FAIL", "ERROR"],
      regex: "",
      min_matches: 1,
    },
    target: {
      kind: "workflow",
      workflow_id: "pr_code_audit",
      params: {},
      provider_id: "mock-acp",
      project_id: "orlo-self",
      prompt_template: "",
    },
    delivery: {
      mode: "gate_review",
      notify_desktop: true,
    },
    policy: {
      tool_scope: "read_only",
      max_steps: 10,
      timeout_sec: 300,
      cooldown_sec: 60,
    },
    notify_on: ["waiting_human", "failed"],
  };
}
