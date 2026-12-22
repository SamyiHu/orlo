import type { StudioTab } from "../../stores/graphStore";

export interface SectionGuideCue {
  key: string;
  label: string;
  detail: string;
}

export interface SectionGuideSpec {
  id: StudioTab;
  title: string;
  summary: string;
  cues: SectionGuideCue[];
}

export const SECTION_GUIDES: SectionGuideSpec[] = [
  {
    id: "threads",
    title: "日常会话",
    summary: "直接对话改代码、查项目，或随时调用工作流与插件。",
    cues: [
      { key: "/", label: "斜杠命令", detail: "输入 / 唤出记忆提炼、/theme 定制外观等快捷命令。" },
      { key: "@", label: "引用上下文", detail: "在输入框引用目录文件或项目上下文，减少重复说明。" },
      { key: "Worktree", label: "分支隔离", detail: "Git 仓库可勾选独立分支修改，随时在右侧审阅变更。" },
    ],
  },
  {
    id: "inbox",
    title: "待办审批",
    summary: "高风险改动与人工确认门会在这里挂起，等你拍板后继续。",
    cues: [
      { key: "L2", label: "硬人工门", detail: "命中关键门禁或联席评审分歧时自动拦截，Agent 不可跳过。" },
      { key: "Diff", label: "审阅摘要", detail: "点开条目查看关联产出与差异，可附加批注后批准或打回。" },
      { key: "续跑", label: "批准即恢复", detail: "确认通过后，挂起的工作流节点会自动从断点继续执行。" },
    ],
  },
  {
    id: "studio",
    title: "工作流",
    summary: "把脚本、工具和 Agent 串成可复用的可视化流程。",
    cues: [
      { key: "悬停", label: "聚焦连线", detail: "鼠标悬停或选中节点与连线时，自动淡化无关路径方便读图。" },
      { key: "Ctrl+K", label: "AI 副驾", detail: "用自然语言直接补节点、改连线，或让副驾解释当前流程。" },
      { key: "编排 / 监控", label: "切换视图", detail: "顶栏切到监控视图可实时查看各步耗时、产物与审核门。" },
    ],
  },
  {
    id: "programs",
    title: "多工程统筹",
    summary: "围绕跨仓库目标只读对账，分片推进复杂变更。",
    cues: [
      { key: "托盘", label: "纳入子仓库", detail: "新建专项时按需勾选多个本地项目，默认只读隔离防误写。" },
      { key: "评审", label: "联席对账", detail: "跨仓库接口或协议变更由多角色只读评审，分歧直转审批。" },
      { key: "下钻", label: "切片进度", detail: "点选单个子项目可查看任务切片状态与分块 Diff 底稿。" },
    ],
  },
  {
    id: "history",
    title: "运行历史",
    summary: "回看每次流程运行的耗时、输出产物与异常现场。",
    cues: [
      { key: "筛选", label: "按状态定位", detail: "按工作流、执行状态或关键词快速找到目标记录。" },
      { key: "本地 / 脱敏", label: "对照输出", detail: "进入运行监控检视节点时，可切换原始输出与脱敏视图。" },
      { key: "续跑", label: "断点恢复", detail: "失败或挂起的任务可直接从当前节点重试或继续执行。" },
    ],
  },
  {
    id: "bots",
    title: "自动化",
    summary: "按定时计划、目录变动或 Webhook 静默触发工作流。",
    cues: [
      { key: "Cron", label: "定时调度", detail: "配置定时表达式或目录监听规则，命中后后台自动拉起流程。" },
      { key: "试运行", label: "先验条件", detail: "正式启用前可试跑一次，核对前置过滤规则是否命中。" },
      { key: "动态", label: "触发记录", detail: "顶部概览与触发流实时展示命中次数与近期执行状态。" },
    ],
  },
  {
    id: "plugins",
    title: "引擎与插件",
    summary: "统一管理本地 CLI 引擎登录态、MCP 工具与扩展插件。",
    cues: [
      { key: "检测", label: "查登录态", detail: "一键探测各本机 CLI / ACP 引擎可用性，未登录直接拉起登录。" },
      { key: "主从", label: "多引擎编排", detail: "维护委派角色与多 Agent 审批开关，按需控制委派确认。" },
      { key: "MCP", label: "热加载扩展", detail: "支持停靠侧栏或浮窗运行的本地插件与工具服务器。" },
    ],
  },
  {
    id: "memory",
    title: "记忆库",
    summary: "沉淀长期工程偏好和项目事实，新会话自动带上。",
    cues: [
      { key: "智能提取", label: "手动提炼", detail: "随时从近期会话或笔记里提炼偏好、规则与关键决策。" },
      { key: "定时", label: "静默归档", detail: "开启后台静默提取后按周期增量扫描，免手动整理。" },
      { key: "脱敏", label: "过滤密钥", detail: "入库前自动经隐私门禁脱敏去重，支持中英文混合检索。" },
    ],
  },
  {
    id: "proposals",
    title: "进化提案",
    summary: "收拢复盘产出的流程与规则改进，看过 Diff 再决定是否采纳。",
    cues: [
      { key: "Diff", label: "先审后用", detail: "所有提案均不会私自覆盖正式文件，需人工审阅后生效。" },
      { key: "采纳", label: "沉淀复用", detail: "把排障经验合入知识库或工作流，后续同类任务直接复用。" },
      { key: "留痕", label: "可追溯", detail: "保留每条采纳与驳回记录，方便回看演进历史。" },
    ],
  },
  {
    id: "locks",
    title: "资源锁",
    summary: "给共享环境、分支、端口或配额上互斥锁，避免并行冲突。",
    cues: [
      { key: "+ 预占", label: "维护锁定", detail: "手动预占任意资源键并设置租约时长，阻止并发写入冲突。" },
      { key: "续期", label: "延长租约", detail: "任务尚未结束时可一键续期，避免锁提前过期。" },
      { key: "清理", label: "释放死锁", detail: "一键清理过期锁，或在异常中断后强制解锁恢复调度。" },
    ],
  },
  {
    id: "settings",
    title: "设置与日志",
    summary: "偏好习惯、外观主题库、隐私门禁与本机环境排障都在这里。",
    cues: [
      { key: "外观", label: "主题库", detail: "自定义明暗配色与本地背景图，可打包保存到我的主题库。" },
      { key: "隐私", label: "脱敏规则", detail: "维护敏感词脱敏规则与外部通知渠道。" },
      { key: "常规", label: "界面开关", detail: "控制性能监控图标显隐，以及随时开关或重置本页提示。" },
    ],
  },
];

export const SECTION_GUIDE_MAP: Record<StudioTab, SectionGuideSpec> = SECTION_GUIDES.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<StudioTab, SectionGuideSpec>
);

const SEEN_STORAGE_KEY = "wf_section_guides_seen_v1";
export const OPEN_SECTION_GUIDE_EVENT = "wf:open_section_guide";
export const SECTION_GUIDES_CHANGED_EVENT = "wf:section_guides_changed";

export function loadSeenSectionGuides(): Set<StudioTab> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(SEEN_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((x): x is StudioTab => typeof x === "string"));
  } catch {
    return new Set();
  }
}

export function markSectionGuideSeen(tab: StudioTab): Set<StudioTab> {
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

export function openSectionGuide(tab?: StudioTab): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_SECTION_GUIDE_EVENT, { detail: { tab } }));
}
