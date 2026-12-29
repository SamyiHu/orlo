<div align="center">

# Orlo

**让多个本地 AI 引擎并发干活，但方向盘始终握在你手里。**

纯 Rust + Tauri 打造的 Local-First AI 工程工作台 —— 零 Docker、零云端托管、数据永不出本机。

[![CI](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml/badge.svg)](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/SamyiHu/orlo?include_prereleases&label=Release)](https://github.com/SamyiHu/orlo/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

</div>

<p align="center">
  <img src="docs/images/hero-workbench.png" alt="Orlo 主工作台" width="100%" />
</p>

---

## 为什么是 Orlo

聊天框太散，脚本太碎，全自动又不敢放手 —— **Orlo**（**Or**chestrate + **Lo**cal）把 AI 的灵活推理、多引擎编排调度与关键节点的确定性把关，收进一个纯本地原生应用。

- **编排调度，掌控不脱手**：单会话并行派发、跨仓库矩阵统筹与后台事件哨兵共用同一套本地调度底座，随时可观测、可插队、可打回；异构蜂群建组支持事务化失败回滚（自动清理子会话、Worktree 与临时分支）。
- **大胆自动，底线硬把关**：高风险节点强制停在 **L2 人工确认门**，叠加确定性 Hooks、`orlo eval` 回归评测、OS 轻沙箱、本地 Privacy Gate 与可执行脚本安全拦截定位。
- **纯本地单文件工艺**：Rust + Axum + SQLite FTS5 + Tauri v2 独立运行，自带零门槛模拟引擎 `mock-acp` 与 4 套内置示例，无需 API Key 即可跑通全流程。

---

## 编排与调度

多引擎协同是 Orlo 的核心：一套统一调度层覆盖从「临时拆任务」到「跨仓长流程与 7×24 守护」的四层协作形态。

<p align="center">
  <img src="docs/images/orlo-orchestration-demo.gif" alt="Orlo 多引擎编排与并行调度演示" width="100%" />
</p>

- **会话内多引擎并发调度**：通过标准 ACP 协议直连本机多个 AI 引擎，用 `@角色` / `/swarm` 确定性派发并行任务；支持 128 队列与 Warm 进程池复用、生成中切换「队列等待 / 直接发送」或中途插队引导（`steer`），在顶栏概览下钻子会话、在分屏控制台追踪或中止 ACP 后台长任务。
- **混合并行 DAG 与 `Foreach` Swarm**：将确定性算子、脚本与 AI 节点放进同一张可视化有向无环图并发执行，支持动态任务扇出与多角色汇总；高风险节点强制落入 **L2 人工门**，内联预览交付物后可改字段打回上游重跑或签字放行。
- **多工程 Program 与 Worktree 隔离**：把多个独立 Git 仓库纳入专项统筹矩阵，配合三角色两轮联席评审与 P0/跨接口硬 L2 签字门禁；每个任务自动隔离至独立分支或 Git Worktree，并通过虚拟化 Diff 审查合并，避免多人多 Agent 改写冲突。
- **事件驱动哨兵调度**：支持 Cron 定时、文件监听、Git 变更与 Webhook 触发，先走零 Token 关键词预过滤，命中后再按需拉起隔离 Worktree 下的只读巡检或自动化流水线，并推送审批通知。

---

## 界面一览

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/workbench-v14-features.png" alt="KaTeX 公式、Mermaid 图表、协同插件分屏与精准解码遥测" />
      <p align="center"><sub><b>全新工程阅读与协同分屏</b> · KaTeX / Mermaid 渲染、桌面协同与精准解码遥测</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/workbench-multiagent-dark.png" alt="暗色模式多 Agent 并发委派与子智能体概览" />
      <p align="center"><sub><b>多 Agent 并发协作</b> · <code>/swarm</code> 派发与顶栏子智能体概览</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/studio-dag-v131.png" alt="可视化并行 DAG 工作流画布" />
      <p align="center"><sub><b>可视化并行工作流</b> · 确定性审计、AI 审阅与 L2 打回环</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/governance-hooks-eval.png" alt="确定性 Hooks 护栏与黄金轨迹回归评测" />
      <p align="center"><sub><b>Hooks 护栏与回归评测</b> · 确定性规则与 Golden Eval 指标</sub></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/images/appearance-home-layouts.png" alt="4 套视觉设计语言与 4 种新会话首页布局" width="76%" />
      <p align="center"><sub><b>4 套设计语言 × 4 种首页</b> · Apple HIG / Google M3 / 暖灰柔光 / 极简工程师</sub></p>
    </td>
  </tr>
</table>

<details>
<summary>查看纯本地系统架构图</summary>
<p align="center">
  <img src="docs/images/architecture.svg" alt="Orlo System Architecture" width="100%" />
</p>
</details>

---

## 核心能力速览

| 维度 | 核心能力 | 关键亮点 |
| :--- | :--- | :--- |
| **长对话与工程阅读** | KaTeX 数学公式 · Mermaid 架构图 · `@` 文件拖拽 · `file:///` 安全预览/定位 | 跨会话草稿持久化隔离、`/compact` 原生上下文压缩、实测校准的模型解码速度 `t/s` 与尽力而为 Prompt Cache 遥测、ACP 后台任务分屏与 ConPTY 终端抽屉 |
| **协同浏览器与桌面操控** | 双引擎协同浏览器（`orlo_browser_*`）· Windows 桌面协同操控（`orlo_desktop_*`） | 内置 WebView2 多标签浏览器（独立登录空间、元素点选、控制台抓包）；原生 UIA 桌面操控支持 `@uN` 免截图定位、日志免 OCR 直读、单窗口后台截图与高危动作护栏 |
| **治理、评测与安全** | 确定性 Hooks · `orlo eval` · OS 轻沙箱 · Privacy Gate | PreToolUse / PostTurn / PreMerge 拦截、Harness² 演进提案（`/evolve`）、敏感环境变量脱敏、工具包单调缩权与可执行文件点击安全定位拦截 |
| **共享记忆与视觉系统** | SQLite FTS5 双时态记忆 · 4 套设计语言 × 明暗 + 壁纸 | 跨会话跨引擎共享大脑（一键提炼、主动整合与定时静默提取）、`/theme` 自然语言换肤、Top-Layer 弹窗浮窗分层与全量 `zh-CN / en-US` 实时双语 |
| **MCP 与插件生态** | **41 个 `orlo_*` Stdio MCP 工具** · 原生多形态插件宿主 | 覆盖工作流、记忆、蜂群留言板、后台任务、受控代码执行 `orlo_code_exec`、协同浏览器与桌面操控；支持一级工作台独立页面（如 [serialkit](https://github.com/SamyiHu/serialkit) / [dsh-visio](https://github.com/SamyiHu/dsh-visio)） |

---

## 3 分钟上手

### 方式一：下载桌面安装包（推荐）

前往 [**Releases**](https://github.com/SamyiHu/orlo/releases) 下载 Windows 安装包（`.exe` / `.msi`）或独立 CLI `orlo.exe`，开箱自带 **3 套示例工作流 + 1 个后台哨兵 + `mock-acp`**，无需 Docker、Python、Node.js 或任何 API Key 即可试跑。

### 方式二：从源码运行

需要 [Rust](https://rustup.rs/)（stable）与 [Node.js](https://nodejs.org/) 20+；Windows 编译内置 SQLite 另需 [VS C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)（或 `stable-x86_64-pc-windows-gnu` + MinGW）：

```powershell
git clone https://github.com/SamyiHu/orlo.git && cd orlo
cd web && npm ci && npm run build && cd ..
cargo run -p orlo-cli -- serve            # 启动本地工作台（http://127.0.0.1:8765）
```

> 常用 CLI：`orlo run pr_code_audit`（运行并行审计示例） · `orlo eval run`（执行黄金轨迹回归评测） · `orlo workspace use <目录>`（绑定本机工作区）

---

## 致谢与许可

Orlo 的设计与实现受以下开源项目与开放标准启发，并结合本地优先场景以纯 Rust 独立实现：

- **递归演进与记忆**：[google-research/harness2](https://github.com/google-research/harness2)（Apache-2.0，[arXiv:2610.14224](https://arxiv.org/abs/2610.14224)）、[Mem0](https://github.com/mem0ai/mem0) 与 [Graphiti](https://github.com/getzep/graphiti)。
- **协议与基石**：[ACP](https://agentclientprotocol.com/)、[MCP](https://modelcontextprotocol.io/)、[Rust](https://www.rust-lang.org/)、[Tauri](https://tauri.app/)、[Axum](https://github.com/tokio-rs/axum)、[SQLite](https://www.sqlite.org/)、[React](https://react.dev/) 与 [React Flow](https://reactflow.dev/)。

基于 [**Apache License 2.0**](LICENSE) 开源 · [技术开发指南](docs/DEVELOPMENT.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md)
