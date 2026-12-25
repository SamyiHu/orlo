import type { SlashCommandDef } from "../../components/AgentComposer";
import type { ResolvedLocale } from "../../i18n/types";

export const THREAD_SLASH_COMMANDS: SlashCommandDef[] = [
  // ---- 真实本地动作命令（点击或回车立刻执行） ----
  {
    cmd: "new",
    label: "新建会话",
    desc: "立即开启一条新的空白工程会话",
    kind: "action",
  },
  {
    cmd: "diff",
    label: "打开变更审阅",
    desc: "展开右侧 Git Diff 与变更文件列表",
    kind: "action",
  },
  {
    cmd: "run",
    label: "运行工作流",
    desc: "选择并唤起工作流运行弹窗（支持直接选择工作流）",
    kind: "action",
    argHint: "[工作流]",
    expectsArgs: true,
  },
  {
    cmd: "swarm",
    label: "多 Agent 并发扇出",
    desc: "按分组或数量并发派发多个子任务（选中后自动补全 /swarm ）",
    argHint: "[组名|数量] <任务>",
    kind: "action",
    expectsArgs: true,
    subOptions: [
      { value: "4 ", label: "4 <任务>", desc: "4 路并行分片执行（补全后直接输入任务）", execute: false },
      { value: "2 ", label: "2 <任务>", desc: "2 路并行分片执行（补全后直接输入任务）", execute: false },
    ],
  },
  {
    cmd: "memory",
    label: "提炼记忆",
    desc: "调用 Agent 从当前会话提炼长期记忆并入库",
    kind: "action",
  },
  {
    cmd: "compact",
    label: "语义压缩上下文",
    desc: "提炼阶段要点写入长期记忆并重建紧凑上下文，恢复高缓存命中",
    kind: "action",
  },
  {
    cmd: "evolve",
    label: "会话复盘演进",
    desc: "基于本会话轨迹生成脱敏 Playbook 改进提案（送入待办 L2 人工审批）",
    kind: "action",
  },
  {
    cmd: "theme",
    label: "主题定制与切换",
    desc: "选中后可选预设一键切换，或直接输入自然语言描述让 Agent 定制配色",
    argHint: "[预设 | 定制描述]",
    kind: "action",
    expectsArgs: true,
    subOptions: [
      { value: "dark", desc: "立即切换为深色主题", execute: true },
      { value: "light", desc: "立即切换为浅色主题", execute: true },
      { value: "apple", desc: "切换视觉风格 · Apple HIG 极简", execute: true },
      { value: "google", desc: "切换视觉风格 · Google Material 3", execute: true },
      { value: "soft", desc: "切换视觉风格 · 柔和卡片", execute: true },
      { value: "graphite", desc: "切换视觉风格 · 石墨工程", execute: true },
      { value: "reset", desc: "重置为默认主题", execute: true },
    ],
  },
  {
    cmd: "reconnect",
    label: "重连会话",
    desc: "重新拉起当前离线 ACP 会话连接",
    kind: "action",
  },
  {
    cmd: "plugin",
    label: "载入插件小窗",
    desc: "在当前对话钉入实时插件小窗（选中后可直接点选插件）",
    kind: "action",
    argHint: "[插件ID]",
    expectsArgs: true,
  },
  {
    cmd: "studio",
    label: "打开画布",
    desc: "切换到工作流编排画布视图",
    kind: "action",
  },
  {
    cmd: "clear",
    label: "清空输入",
    desc: "清空当前输入框文字和已挂载的上下文芯片",
    kind: "action",
  },
  // ---- 快捷提示词模板（自动展开并可附加补充说明） ----
  {
    cmd: "status",
    label: "项目体检",
    desc: "查看当前项目结构、git 状态和关键文件",
    kind: "template",
    template: "先帮我快速浏览当前工作区目录结构、git 变更和核心模块，总结当前项目状态。",
  },
  {
    cmd: "review",
    label: "代码审阅",
    desc: "审阅当前 git diff 潜在风险与边界问题",
    kind: "template",
    template: "请审阅当前工作区的未提交变更（git diff），指出潜在 Bug、并发或安全风险。",
  },
  {
    cmd: "test",
    label: "执行检查",
    desc: "运行测试或检查并总结失败原因",
    kind: "template",
    template: "帮我检查当前仓库的测试状态，如有报错请定位根因并给出修复方案。",
  },
  {
    cmd: "ft",
    label: "FT 不良分析",
    desc: "基于私有手册分析 MCU FT / 串口测试异常",
    kind: "template",
    template: "请结合本地 FT 排障手册分析当前异常现象，列出最可能的根因和验证步骤。",
  },
];

export interface HeroStarterItem {
  id: "structure" | "workflows" | "diagnose" | "worktree";
  title: string;
  shortTitle: string;
  desc: string;
  prompt: string;
}

export const HERO_STARTERS: readonly HeroStarterItem[] = [
  {
    id: "structure",
    title: "了解项目结构",
    shortTitle: "了解项目结构",
    desc: "查看目录布局、核心模块和入口文件",
    prompt: "帮我梳理当前项目的核心目录结构、关键模块与使用方式，简明扼要列出。",
  },
  {
    id: "workflows",
    title: "查看可用工作流",
    shortTitle: "查看可用工作流",
    desc: "列出当前工作流和已接入的知识文档",
    prompt: "调用 orlo_list 和 orlo_query_knowledge 列出当前可用工作流和已接入的知识资料。",
  },
  {
    id: "diagnose",
    title: "排查最近变更与报错",
    shortTitle: "排查变更与报错",
    desc: "检查工作区改动和日志，定位异常原因",
    prompt: "帮我检查当前工作区最近的变更与运行状态，看看有没有需要修复或优化的地方。",
  },
  {
    id: "worktree",
    title: "用独立分支开发",
    shortTitle: "独立分支开发",
    desc: "在 Worktree 副本里改动，确认后再合并",
    prompt: "我想在当前项目中推进一个新改动，先帮我了解现有约定并给出分步方案。",
  },
];

export const POLICY_OPTIONS = [
  {
    value: "auto_all",
    label: "完全放行",
    description: "读写与命令全放行，仅守隐私与 L2",
    dot: "warn" as const,
    badge: undefined,
  },
  {
    value: "auto_workspace_edit",
    label: "编辑放行",
    description: "工作区读写放行，终端命令审批",
    dot: "online" as const,
    badge: undefined,
  },
  {
    value: "auto_safe_all",
    label: "只读放行",
    description: "仅放行只读检索，改写与命令审批",
    dot: "online" as const,
    badge: "推荐",
  },
  {
    value: "auto_wf_read",
    label: "仅工作流查询",
    description: "仅放行 wf_* 查询，其余均审批",
    dot: "warn" as const,
    badge: undefined,
  },
  {
    value: "ask_all",
    label: "严格审批",
    description: "所有工具调用均逐条确认",
    dot: "offline" as const,
    badge: undefined,
  },
] as const;

export const HERO_STARTERS_EN: readonly HeroStarterItem[] = [
  {
    id: "structure",
    title: "Explore Project Structure",
    shortTitle: "Project Structure",
    desc: "Map directory layout, core modules, and entry points",
    prompt: "Give me a concise overview of this repository's directory structure, core modules, and entry points.",
  },
  {
    id: "workflows",
    title: "Inspect Available Workflows",
    shortTitle: "Workflows",
    desc: "List declarative workflows and local knowledge playbooks",
    prompt: "Call orlo_list and orlo_query_knowledge to summarize available workflows and indexed knowledge docs.",
  },
  {
    id: "diagnose",
    title: "Review Recent Changes & Logs",
    shortTitle: "Review & Diagnose",
    desc: "Inspect workspace diffs and runtime status for issues",
    prompt: "Inspect recent workspace changes and current runtime status, and highlight any bugs or improvements.",
  },
  {
    id: "worktree",
    title: "Plan an Isolated Branch Change",
    shortTitle: "Worktree Plan",
    desc: "Develop safely in a Git worktree before merging back",
    prompt: "I want to build a new feature in this project. Review repo conventions and propose a step-by-step plan.",
  },
];

export function getHeroStarters(locale: ResolvedLocale): readonly HeroStarterItem[] {
  return locale === "en-US" ? HERO_STARTERS_EN : HERO_STARTERS;
}

export const POLICY_OPTIONS_EN = [
  {
    value: "auto_all",
    label: "Allow All",
    description: "Auto-allow reads, edits & commands (keeps privacy & L2)",
    dot: "warn" as const,
    badge: undefined,
  },
  {
    value: "auto_workspace_edit",
    label: "Auto Edits",
    description: "Auto-allow workspace reads & edits; ask for commands",
    dot: "online" as const,
    badge: undefined,
  },
  {
    value: "auto_safe_all",
    label: "Read-Only Auto",
    description: "Auto-allow read-only search; ask for edits & commands",
    dot: "online" as const,
    badge: "Default",
  },
  {
    value: "auto_wf_read",
    label: "Workflow Read Only",
    description: "Auto-allow wf_* queries only; ask for everything else",
    dot: "warn" as const,
    badge: undefined,
  },
  {
    value: "ask_all",
    label: "Ask Every Time",
    description: "Require manual approval for every tool call",
    dot: "offline" as const,
    badge: undefined,
  },
] as const;

export function getPolicyOptions(locale: ResolvedLocale) {
  return locale === "en-US" ? POLICY_OPTIONS_EN : POLICY_OPTIONS;
}

export function deriveTitle(raw: string): string {
  const firstLine = raw.trim().split(/\r?\n/)[0] || "日常会话";
  const cleaned = firstLine.replace(/^[\s#*-]+/, "").trim();
  return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned || "日常会话";
}
