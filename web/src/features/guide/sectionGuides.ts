export type BuiltinGuideTab =
  | "studio"
  | "programs"
  | "history"
  | "inbox"
  | "threads"
  | "bots"
  | "plugins"
  | "memory"
  | "settings";

import type { ResolvedLocale } from "../../i18n/types";

export interface SectionGuideCue {
  key: string;
  label: string;
  detail: string;
  isShortcut?: boolean;
}

const SHORTCUT_KEY_RE =
  /^(?:(?:Ctrl|Alt|Shift|Cmd|Meta|Del|Delete|Backspace|Enter|Esc|Tab|Space|F\d+)\b|\/|@|\?)/i;

export function isShortcutCue(cue: SectionGuideCue): boolean {
  if (typeof cue.isShortcut === "boolean") return cue.isShortcut;
  return SHORTCUT_KEY_RE.test(cue.key.trim());
}

export interface SectionGuideSpec {
  id: BuiltinGuideTab;
  title: string;
  summary: string;
  cues: SectionGuideCue[];
}

export const SECTION_GUIDES: SectionGuideSpec[] = [
  {
    id: "threads",
    title: "日常会话",
    summary: "直接对话改代码、查文件，或调用本地工作流和工具。",
    cues: [
      { key: "/", label: "斜杠指令", detail: "输入 / 快速运行工作流、切换主题或提炼记忆。" },
      { key: "@", label: "引用文件", detail: "输入 @ 附上项目文件或目录作为上下文。" },
      { key: "Alt+Z", label: "撤回重编", detail: "将最近一条消息退回输入框重新编辑；按 Ctrl+/ 查看全部快捷键。" },
      { key: "Worktree", label: "分支隔离", detail: "在独立分支副本中改动，右侧按 Ctrl+Shift+D 看 Diff 后合并。" },
    ],
  },
  {
    id: "inbox",
    title: "待办审批",
    summary: "等待人工确认的流程节点和高风险操作会停在这里。",
    cues: [
      { key: "人工确认", label: "节点把关", detail: "涉及关键产出或敏感操作时暂停，由你决定是否继续。" },
      { key: "对比", label: "查看结果", detail: "点开待办可先看产出文件和改动差异。" },
      { key: "续跑", label: "通过即继续", detail: "确认后，流程从当前步骤继续执行。" },
    ],
  },
  {
    id: "studio",
    title: "工作流",
    summary: "把脚本、工具和 AI 步骤编排成可复用的流程。",
    cues: [
      { key: "Del / Ctrl+Z", label: "删除与撤回", detail: "选中节点或连线按 Delete 删除，拖拽与编辑均支持 Ctrl+Z / Ctrl+Y 撤回重做。" },
      { key: "Ctrl+I", label: "AI 改图", detail: "唤起画布 AI 副驾，用自然语言增删节点、修改连线或解释流程。" },
      { key: "Ctrl+D", label: "克隆与整理", detail: "Ctrl+D 克隆节点，Ctrl+C / X / V 复用节点，Ctrl+Shift+L 自动排版。" },
    ],
  },
  {
    id: "programs",
    title: "多工程统筹",
    summary: "跨多个本地仓库推进同一专项，统一跟踪进度和改动。",
    cues: [
      { key: "多项目", label: "按需纳入", detail: "勾选需要联动的本地目录，各自隔离修改。" },
      { key: "评审", label: "方案把关", detail: "跨仓库接口变更发起评审，有分歧时交你裁决。" },
      { key: "明细", label: "子项详情", detail: "点选子项目查看进度与变更。" },
    ],
  },
  {
    id: "history",
    title: "运行历史",
    summary: "查看历史运行的耗时、状态和产出目录。",
    cues: [
      { key: "筛选", label: "按条件查", detail: "按工作流、状态或关键词筛选记录。" },
      { key: "视图", label: "原始 / 脱敏", detail: "切换本地完整结果与隐私脱敏视图。" },
      { key: "续跑", label: "断点重试", detail: "失败或暂停的运行可从当前步骤重试。" },
    ],
  },
  {
    id: "bots",
    title: "自动化",
    summary: "按定时计划、文件变动或 Webhook 自动触发工作流。",
    cues: [
      { key: "触发器", label: "自动运行", detail: "支持定时、文件监听和 Webhook 触发。" },
      { key: "试运行", label: "先测规则", detail: "启用前可试跑一次，不改动正式数据。" },
      { key: "记录", label: "触发日志", detail: "查看命中次数和最近一次执行结果。" },
    ],
  },
  {
    id: "plugins",
    title: "引擎与插件",
    summary: "管理本机 AI 引擎、协作分工、MCP 服务和扩展工具。",
    cues: [
      { key: "检测", label: "登录状态", detail: "检查本机 AI 引擎是否就绪，未登录可直接拉起登录。" },
      { key: "协作", label: "分工配置", detail: "设置多引擎协作预设与委派确认规则。" },
      { key: "扩展", label: "工具插件", detail: "开关 MCP 服务与本地工具小窗。" },
    ],
  },
  {
    id: "memory",
    title: "记忆库",
    summary: "记录你的常用偏好和项目约定，新对话自动参考。",
    cues: [
      { key: "提炼", label: "从对话提取", detail: "把对话中的规范和偏好提取为长期记忆。" },
      { key: "整理", label: "定时归档", detail: "可按设定时间自动整理去重。" },
      { key: "提案", label: "复盘审核", detail: "流程复盘建议会进入待办审批，确认后才生效。" },
    ],
  },
  {
    id: "settings",
    title: "设置与日志",
    summary: "调整交互偏好、主题外观、隐私规则、资源锁与运行日志。",
    cues: [
      { key: "外观", label: "主题配色", detail: "切换明暗模式、配色方案和本地背景图。" },
      { key: "隐私", label: "敏感词过滤", detail: "配置脱敏关键词并查看拦截记录。" },
      { key: "环境", label: "锁与日志", detail: "管理独占资源锁、本机 CLI 和运行日志。" },
    ],
  },
];

export const SECTION_GUIDES_EN: SectionGuideSpec[] = [
  {
    id: "threads",
    title: "Daily Chat",
    summary: "Chat directly to edit code, inspect files, or invoke local workflows and tools.",
    cues: [
      { key: "/", label: "Commands", detail: "Type / to launch workflows, switch themes, or extract memory." },
      { key: "@", label: "Mention Files", detail: "Type @ to attach project files or folders as context." },
      { key: "Alt+Z", label: "Rewind", detail: "Pull your last message back into the composer; press Ctrl+/ for all shortcuts." },
      { key: "Worktree", label: "Branch Isolation", detail: "Edit inside an isolated Git worktree and review diffs via Ctrl+Shift+D." },
    ],
  },
  {
    id: "inbox",
    title: "Approvals",
    summary: "Workflow human gates, risky tool calls, and automation alerts wait for your sign-off here.",
    cues: [
      { key: "L2 Gate", label: "Human Sign-Off", detail: "Critical steps pause for explicit human approval before continuing." },
      { key: "Inspect", label: "Review Output", detail: "Inspect generated artifacts and diffs before approving." },
      { key: "Resume", label: "Continue Run", detail: "Approved runs resume immediately from the paused step." },
    ],
  },
  {
    id: "studio",
    title: "Workflows",
    summary: "Compose scripts, deterministic tools, and AI nodes into reusable graphs.",
    cues: [
      { key: "Del / Ctrl+Z", label: "Edit & Undo", detail: "Delete selected nodes/edges and undo or redo layout edits." },
      { key: "Ctrl+I", label: "Canvas Copilot", detail: "Open the graph AI copilot to add nodes, wire edges, or explain flows." },
      { key: "Ctrl+D", label: "Clone & Layout", detail: "Duplicate nodes with Ctrl+D or auto-layout with Ctrl+Shift+L." },
    ],
  },
  {
    id: "programs",
    title: "Programs",
    summary: "Coordinate multi-repository initiatives with unified progress, diffs, and board reviews.",
    cues: [
      { key: "Multi-Repo", label: "Isolated Units", detail: "Select local repositories to track and edit independently." },
      { key: "Board", label: "Review Gate", detail: "Cross-repo interface changes trigger structured review options." },
      { key: "Details", label: "Inspect Diff", detail: "Click any unit to inspect live status and file diffs." },
    ],
  },
  {
    id: "history",
    title: "Run History",
    summary: "Inspect workflow run durations, statuses, step traces, and artifacts.",
    cues: [
      { key: "Filter", label: "Search Runs", detail: "Filter by workflow, status, or keyword." },
      { key: "View", label: "Local / Redacted", detail: "Compare full local output with privacy-redacted AI views." },
      { key: "Retry", label: "Resume Step", detail: "Retry failed or paused runs right from the stopped checkpoint." },
    ],
  },
  {
    id: "bots",
    title: "Automations",
    summary: "Run workflows automatically on schedules, file changes, or webhooks.",
    cues: [
      { key: "Triggers", label: "Auto Run", detail: "Supports cron schedules, file watchers, git watchers, and webhooks." },
      { key: "Dry Run", label: "Test First", detail: "Verify prefilters and payloads safely before enabling." },
      { key: "Feed", label: "Trigger Log", detail: "Review hit counts and recent execution outcomes." },
    ],
  },
  {
    id: "plugins",
    title: "Engines & Plugins",
    summary: "Manage local ACP AI engines, multi-agent profiles, MCP servers, and UI plugins.",
    cues: [
      { key: "Probe", label: "Sign-In Status", detail: "Check CLI readiness and trigger login when needed." },
      { key: "Profiles", label: "Multi-Agent", detail: "Configure multi-engine delegation roles and approval rules." },
      { key: "Tools", label: "MCP & Widgets", detail: "Toggle MCP servers and dockable workbench plugins." },
    ],
  },
  {
    id: "memory",
    title: "Memory",
    summary: "Store persistent engineering conventions and decisions automatically reused in new chats.",
    cues: [
      { key: "Extract", label: "From Chats", detail: "Distill preferences and decisions from any conversation." },
      { key: "Schedule", label: "Auto Tidy", detail: "Run periodic background extraction and deduplication." },
      { key: "Proposals", label: "Review First", detail: "Playbook improvement proposals require Inbox approval." },
    ],
  },
  {
    id: "settings",
    title: "Settings & Logs",
    summary: "Configure language, visual theme, privacy rules, resource locks, and runtime logs.",
    cues: [
      { key: "Theme", label: "Palettes & Wallpapers", detail: "Switch light/dark modes, presets, and custom backgrounds." },
      { key: "Privacy", label: "Redaction Rules", detail: "Manage sensitive patterns and review redaction audit logs." },
      { key: "System", label: "Locks & Logs", detail: "Inspect CLI tools, resource locks, and live structured logs." },
    ],
  },
];

export const SECTION_GUIDE_MAP: Record<BuiltinGuideTab, SectionGuideSpec> = SECTION_GUIDES.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<BuiltinGuideTab, SectionGuideSpec>
);

export const SECTION_GUIDE_MAP_EN: Record<BuiltinGuideTab, SectionGuideSpec> = SECTION_GUIDES_EN.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<BuiltinGuideTab, SectionGuideSpec>
);

export function getSectionGuide(tab: string, locale?: ResolvedLocale): SectionGuideSpec | undefined {
  const map = locale === "en-US" ? SECTION_GUIDE_MAP_EN : SECTION_GUIDE_MAP;
  return (map as Record<string, SectionGuideSpec | undefined>)[tab];
}

const SEEN_STORAGE_KEY = "wf_section_guides_seen_v1";
export const OPEN_SECTION_GUIDE_EVENT = "wf:open_section_guide";
export const SECTION_GUIDES_CHANGED_EVENT = "wf:section_guides_changed";

export function loadSeenSectionGuides(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(SEEN_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

export function markSectionGuideSeen(tab: string): Set<string> {
  const next = loadSeenSectionGuides();
  next.add(tab);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(Array.from(next)));
      window.dispatchEvent(new CustomEvent(SECTION_GUIDES_CHANGED_EVENT));
    } catch {
      // ignore storage quota errors
    }
  }
  return next;
}

export function resetAllSectionGuides(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(SEEN_STORAGE_KEY);
    window.dispatchEvent(new CustomEvent(SECTION_GUIDES_CHANGED_EVENT));
  } catch {
    // ignore
  }
}

export function openSectionGuide(tab?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_SECTION_GUIDE_EVENT, { detail: { tab } }));
}
