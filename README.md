<div align="center">

# Orlo

**本地优先的 AI 工程工作台**

把多 Agent 对话、可视化并行工作流、后台哨兵与人工确认门，装进一个轻量原生桌面应用。

[![CI](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml/badge.svg)](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/SamyiHu/orlo?include_prereleases&label=Release)](https://github.com/SamyiHu/orlo/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

</div>

<p align="center">
  <img src="docs/images/hero-new-session.png" alt="Orlo 主工作台" width="100%" />
</p>

---

**Orlo**（**Or**chestrate + **Lo**cal）是一款面向工程师与创作者的 **Local-First 原生桌面工作台**。

日常使用 AI 工具时，你往往在命令行、聊天窗口、脚本与各种自动化平台之间反复切换；复杂的任务既需要 AI 的灵活推理，又需要确定的步骤约束与关键节点的人工把关。**Orlo 将这些能力统一在一个纯本地运行的轻量应用中**——无需 Docker、无需云端托管，所有数据、会话、记忆与运行产物完全留在你的电脑上。

---

## 系统架构

<p align="center">
  <img src="docs/images/architecture.svg" alt="Orlo System Architecture" width="100%" />
</p>

---

## 全流程演示

从新建会话开始，通过 `/` 快捷命令唤起并行工作流，实时追踪并发分支状态，在 **L2 人工确认门** 中直接预览交付产物并签字放行：

<p align="center">
  <img src="docs/images/demo-walkthrough.gif" alt="Orlo 全流程交互演示" width="100%" />
</p>

---

## 核心功能

### 1. 多引擎统一对话工作台与自定义大规模多 Agent 编排
- **热插拔本机 AI 引擎**：通过标准 ACP 协议直连本机 Antigravity、DeepSeek Harness、Trae、CodeBuddy、OpenCode 等引擎（内置登录态检查与一键登录），并自带零门槛本地模拟引擎 `mock-acp`，无需 API Key 即可体验完整交互。
- **单会话多 Agent 编排（自定义角色 / 分组 / 128 队列 / Warm 进程池）**：支持单引擎直连、主从委派、写审分离与完全自定义多角色/分组路由（单轮最高支持 128–256 任务队列与 Warm ACP 会话池复用）；在单会话内直接输入 `@角色`、`@分组` 或 `/swarm [数量|分组] <任务>` 即可确定性派发并发协作。
- **为长对话与工程任务打磨**：左侧无边框时间轴 Minimap、极简 `/` 命令菜单、多图粘贴/拖拽、Git Worktree 隔离开发与右侧虚拟化 Diff 审查、动态水池球模型额度与独立上下文/缓存明细浮窗。

### 2. 可视化并行工作流（DAG / Swarm）与多工程统筹（Program）
- **确定性与 AI 混合编排**：将输入表单、确定性脚本/代码审计、AI 推理、条件路由与人工确认门自由组合成可视化有向无环图，支持一键切换「圆角正交折线 / 平滑贝塞尔 S 曲线」全局画布风格。
- **真并行与动态扇出**：独立分支自动并发执行；支持 `Foreach` Swarm 节点按任务清单动态拆解并并发调度多个子 Agent。
- **多工程专项统筹与联席评审（Program）**：支持将多个独立本地仓库纳入只读隔离的专项矩阵统筹，内置总办派发、三角色两轮联席评审与 P0/跨工程接口硬 L2 签字门禁。

### 3. Harness² 递归自我进化、硬 L2 人工门禁与隐私边界
- **Harness² 隔离探测与客观 Verifier**：运行结束后可手动或自动触发隔离四列对照探测（Base / Invariant / Domain / Composed），结合客观 `verifier_cmd` 校验打分，所有进化提案仍严格经过硬 L2 人工签批，绝不绕过隐私或人工门禁。
- **关键节点强制把关**：任何 L2 人工确认门都会自动暂停流程并在弹窗中**内联预览最终产物**（Markdown、HTML、JSON、图片、视频），你可以直接修改关键字段、附批注打回上游重做，或确认无误后签字放行。
- **本地隐私脱敏与一键快捷开关**：侧边栏底栏提供全局 `隐私门禁` 一键开关；返回给 AI 的上下文自动过滤敏感词、密钥与本机路径；外部代码仓库默认按只读方式审计，防止误改生产文件。

### 4. 后台哨兵自动化（Automation）
- **四段式守护管线**：`触发源（定时 Cron / 文件监听 / Git / Webhook） → 零成本关键词预过滤 → 拉起工作流或只读 Agent → 审批交付与桌面通知`。
- **先过滤再唤醒**：不命中规则零消耗，支持 Dry Run 演练验证，避免无效触发。

### 5. 本地共享记忆库、开放主题与插件/MCP 生态
- **跨会话、跨引擎共享大脑**：内置本地全文检索记忆库，沉淀项目规范、决策与踩坑经验，支持一键 Agent 提炼、后台定时静默提取与历史版本追溯。
- **开放主题系统与自定义壁纸**：内置 4 套设计语言 × 明暗双色，支持保存用户自定义配色与本地壁纸主题，提供 `/theme` 指令与 `orlo_theme` MCP 工具让 AI 实时生成并切换主题。
- **插件与 MCP 自由导入开关与一级工作台扩展（`ui.surface: ["workbench"]`）**：支持 MCP JSON 批量导入与逐项/会话级快捷开关，支持导入本地目录与第三方工具插件；原生插件宿主支持 **一级工作台独立页面**（通过 `ui.surface: ["workbench"]` 与 `ctx.get("workbench")` 宿主 SDK 直接挂载至侧边栏，仓库内附可选可移除参考 Demo `plugins/project-mode/`）、侧边 Dock、悬浮球与对话内嵌四种形态，例如：
  - [**serialkit**](https://github.com/SamyiHu/serialkit) — 实时串口调试、波形与时序采集插件
  - [**dsh-visio**](https://github.com/SamyiHu/dsh-visio) — 交互式 `.vsdx` / SVG 架构图预览与编辑插件
- **工程生产力全链路体验**：内置按需 ConPTY 本地终端抽屉（``Ctrl+` ``）、代码分屏预览、结构化 Diff 批注与 Worktree 一键合并、全键盘流快捷键与可逆撤回（`Ctrl+Z` / `Alt+Z` / `Delete`）、双栏画册使用指南与 60 秒空闲资源自动回收。

---

## 4 套设计语言 × 明暗双色

Orlo 内置 **4 套完整独立的设计系统**，每套均支持 **浅色 / 深色** 无闪烁即时切换（共 8 种视觉风格），全局统一圆角几何、字体层级、控件形态与表面质感：

<p align="center">
  <img src="docs/images/themes-showcase.gif" alt="Orlo 四套设计系统与明暗主题切换" width="96%" />
</p>

| 设计语言 | 风格特点 |
| :--- | :--- |
| **Apple HIG** | macOS 同心圆角、纯净分层与克制系统蓝（默认） |
| **Google M3** | Material 3 大圆角容器、全胶囊控件与柔和色调填充 |
| **暖灰柔光** | 暖米灰纸感底色、大圆角曲线与低对比度柔和微光 |
| **极简工程师** | 利落方角、1px 高对比细描边与高密度专业排版 |

<details>
<summary>查看更多高清界面截图（日常对话 / 并行 DAG / L2 审批门 / 暗色 Swarm 画布）</summary>
<br />
<table>
  <tr>
    <td width="50%">
      <img src="docs/images/daily-workbench-light.png" alt="日常多引擎对话工作台" />
      <p align="center"><sub><b>日常多引擎对话工作台</b></sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/l2-gate-review-light.png" alt="硬 L2 人工审批门与产物预览" />
      <p align="center"><sub><b>L2 人工审批门与产物内联预览</b></sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/studio-dag-light.png" alt="并行 DAG 实时监控画布" />
      <p align="center"><sub><b>并行 DAG 实时监控画布</b></sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/studio-dark.png" alt="暗色主题 AI Swarm 并发扇出画布" />
      <p align="center"><sub><b>暗色主题 · AI Swarm 并发扇出编排</b></sub></p>
    </td>
  </tr>
</table>
</details>

---

## 开箱即用的内置示例

安装或启动后自带 3 套完整示例工作流与 1 个后台哨兵，配合内置 `mock-acp` **无需任何 API Key 即可直接试跑**：

| 内置示例 | 体验亮点 |
| :--- | :--- |
| **快速入门 · 人机协同示例流水线** | 表单输入 → 确定性产物 → AI 摘要 → L2 确认门与打回环 → 最终报告 |
| **仓库代码审计与发布门禁（并行 DAG）** | 两路并行只读审计 → AI 独立审阅 → L2 签字门禁 → 归档审计报告 |
| **多维度并行调研与报告合成（AI Swarm）** | 动态拆解 3 路并发调研切片 → Swarm 汇聚 → L2 编辑复核 → 合成报告 |
| **仓库定时审计哨兵 Bot** | 定时/演练触发 → 预过滤 → 自动驱动审计流程并推送审批通知 |

---

## 安装与使用

### 方式一：下载桌面安装包（推荐）

前往 [**Releases**](https://github.com/SamyiHu/orlo/releases) 下载对应版本的 Windows 安装包（`.exe` / `.msi`）或独立命令行程序 `orlo.exe`，安装后即可直接打开使用，无需安装 Docker、Python 或 Node.js。

### 方式二：从源码运行

需要本机已安装 [Rust](https://rustup.rs/)（stable）与 [Node.js](https://nodejs.org/) 20+；在 Windows 下源码编译还需安装 C/C++ 编译工具链（[Visual Studio C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) 以提供 `link.exe` 并编译内置 SQLite，或切换至 `stable-x86_64-pc-windows-gnu` + MinGW）：

```powershell
git clone https://github.com/SamyiHu/orlo.git
cd orlo

# 构建前端静态页面
cd web && npm ci && npm run build && cd ..

# 启动本地 Web 工作台（默认 http://127.0.0.1:8765）
cargo run -p orlo-cli -- serve
```

> 也可以直接通过命令行运行工作流：`cargo run -p orlo-cli -- run pr_code_audit`，或在桌面端运行 `orlo workspace use <目录>` 绑定自己的工作区目录。

---

## 致谢与灵感来源

Orlo 的设计与实现受益于多个优秀的开源项目与开放标准：

- **递归 Harness 演进思路**：Harness² 隔离四列探测与组件树哈希演进架构受 [google-research/harness2](https://github.com/google-research/harness2)（Apache-2.0，[arXiv:2610.14224](https://arxiv.org/abs/2610.14224)）启发，并结合本地优先场景与硬 L2 人工签批门禁以纯 Rust 独立实现。
- **记忆与上下文演进思路**：受 [Mem0](https://github.com/mem0ai/mem0)（作用域隔离与混合召回）与 [Graphiti](https://github.com/getzep/graphiti)（双时态有效期与软失效审计链）启发，并结合本地优先场景以纯 Rust + SQLite FTS5 独立实现。
- **开放协议生态**：基于 [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) 与 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) 连接本地引擎与工具生态。
- **核心开源基石**：[Rust](https://www.rust-lang.org/)、[Tauri](https://tauri.app/)、[Axum](https://github.com/tokio-rs/axum)、[SQLite](https://www.sqlite.org/)、[React](https://react.dev/) 与 [React Flow](https://reactflow.dev/)。

---

## 开源许可

Orlo 基于 [**Apache License 2.0**](LICENSE) 开源。欢迎查看 [技术开发指南](docs/DEVELOPMENT.md)、[贡献指南](CONTRIBUTING.md) 与 [安全策略](SECURITY.md)。
