import type { SlashCommandDef } from "../../components/AgentComposer";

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
    desc: "唤起工作流运行弹窗（可接工作流 ID 或配合 @工作流）",
    kind: "action",
    argHint: "[工作流]",
  },
  {
    cmd: "swarm",
    label: "多 Agent 并发扇出",
    desc: "直接按分组/角色并发派发多个子任务（如 /swarm 4 分析任务 或 /swarm 组名 任务1;任务2）",
    argHint: "[组名|数量] <任务>",
    kind: "action",
  },
  {
    cmd: "memory",
    label: "提炼记忆",
    desc: "调用 Agent 从当前会话提炼长期记忆并入库",
    kind: "action",
  },
  {
    cmd: "theme",
    label: "主题定制与切换",
    desc: "切换明暗/预设风格、重置主题，或输入描述让 Agent 定制配色",
    argHint: "[dark|light|reset|<描述>]",
    kind: "action",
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
    desc: "在当前对话钉入实时插件小窗（如 /plugin serialkit 或留空打开底栏小窗）",
    kind: "action",
    argHint: "[插件ID]",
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
];

export const HERO_STARTERS = [
  {
    title: "梳理当前项目与核心脉络",
    desc: "快速读取目录结构、文档与关键内容，生成清晰概览",
    prompt: "帮我梳理当前项目的核心目录结构、关键模块与使用方式，简明扼要列出。",
  },
  {
    title: "检索记忆与可用工作流",
    desc: "联动长期记忆、本地知识与可复用多步骤流水线",
    prompt: "调用 wf_list 和 wf_query_knowledge 列出当前可用工作流和已接入的知识资料。",
  },
  {
    title: "定位问题并给出修复方案",
    desc: "分析运行日志、报错线索或文档逻辑，提出可执行改进",
    prompt: "帮我检查当前工作区最近的变更与运行状态，看看有没有需要修复或优化的地方。",
  },
  {
    title: "在独立分支中安全修改",
    desc: "勾选 Worktree 隔离副本，改动随时审阅 Diff 与回退",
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

export function deriveTitle(raw: string): string {
  const firstLine = raw.trim().split(/\r?\n/)[0] || "日常会话";
  const cleaned = firstLine.replace(/^[\s#*-]+/, "").trim();
  return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned || "日常会话";
}
