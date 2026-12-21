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
    cmd: "memory",
    label: "提炼记忆",
    desc: "从当前会话提炼长期记忆与阶段摘要到记忆库",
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
  {
    cmd: "ft",
    label: "FT 不良分析",
    desc: "基于私有手册分析 MCU FT / 串口测试异常",
    kind: "template",
    template: "请结合本地 FT 排障手册分析当前异常现象，列出最可能的根因和验证步骤。",
  },
];

export const HERO_STARTERS = [
  {
    title: "浏览当前仓库并总结架构",
    desc: "直接让本地 ACP Agent 读取代码与目录",
    prompt: "帮我梳理当前项目的核心目录结构、关键模块和启动方式，简明扼要列出。",
  },
  {
    title: "查知识库与可用工作流",
    desc: "通过 orlo-runtime MCP 联动确定性流水线",
    prompt: "调用 orlo_list 和 orlo_query_knowledge 列出当前所有工作流和已接入的工程知识手册。",
  },
  {
    title: "排查异常并提出修复",
    desc: "适合 FT 日志、串口通信或脚本报错定位",
    prompt: "帮我检查当前工作区最近的变更与运行状态，看看有没有需要修复的问题。",
  },
  {
    title: "在独立 Worktree 里改代码",
    desc: "勾选 Worktree 隔离分支，随时审阅 Diff",
    prompt: "我想在当前仓库新增一个功能模块，先帮我读一下现有代码规范并给出设计方案。",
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
