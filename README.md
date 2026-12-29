<div align="center">

# Orlo

**让多个本地 AI 引擎并发干活，但方向盘始终握在你手里。**

纯 Rust + Tauri v2 打造的 Local-First AI 工程工作台 —— 零 Docker、零云端托管、数据永不出本机。

[![CI](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml/badge.svg)](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/SamyiHu/orlo?include_prereleases&label=Release)](https://github.com/SamyiHu/orlo/releases)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**简体中文** · [English](README.en.md)

</div>

<p align="center">
  <img src="docs/images/hero-workbench.png" alt="Orlo 主工作台" width="100%" />
</p>

---

## 为什么做 Orlo

聊天窗太零散，自动化脚本太脆弱，全托管 Agent 又不敢放手 —— **Orlo**（**Or**chestrate + **Lo**cal）把多引擎并发协作、可视化工作流编排与关键节点的确定性把关，收进一个轻量级纯本地桌面应用。

- **多引擎协同，过程始终可控**：通过标准 ACP 协议直连本机多个 AI 引擎，从单会话 `/swarm` 并行派发、跨仓库矩阵统筹到 7×24 后台哨兵，全流程可观测、可插队、可打回。
- **大胆放手自动，底线硬把关**：高风险节点强制停在不可绕过的 **L2 人工确认门**，叠加确定性 Hooks 护栏、`orlo eval` 黄金轨迹回归评测、OS 轻沙箱与本地 Privacy Gate 脱敏出口。
- **纯本地单二进制工艺**：核心内核与桌面壳完全由 Rust + Axum + SQLite FTS5 + Tauri v2 驱动，开箱内置模拟引擎 `mock-acp` 与 4 套示例流程，无需配置 API Key 即可跑通完整链路。

---

## 编排与调度

统一调度内核覆盖从「日常拆任务」到「跨仓长流程与持续巡检」的四层协作形态：

<p align="center">
  <img src="docs/images/orlo-orchestration-demo.gif" alt="Orlo 多引擎编排与协同操控演示" width="100%" />
</p>

- **会话内多引擎并发（`/swarm` & `@角色`）**：用标准 ACP v1 协议热插拔本机多个 AI CLI/引擎，一条指令并行派发多角色子智能体；支持进程池暖复用、生成中排队或中途插队引导（`steer`），在顶栏概览一键下钻子会话、在后台任务面板追踪或中止长耗时命令。
- **混合并行 DAG 与 `Foreach` 扇出**：把确定性审计算子、本地脚本与 AI 节点放进同一张可视化有向无环图并发运行；高风险节点强制落入 **L2 人工门**，内联预览产物后可改参数打回上游重跑或签字放行。
- **Worktree 隔离与多仓库 Program**：高改动任务自动隔离至独立分支或 Git Worktree，配合侧栏虚拟化 Diff 面板逐行审查合并；支持将多个独立 Git 仓库纳入专项统筹矩阵，执行跨仓联席评审与 P0 硬门禁。
- **事件驱动后台哨兵**：支持 Cron 定时、文件变更、Git 提交与 Webhook 触发；先走零 Token 关键词预过滤，命中后再按需拉起隔离 Worktree 下的只读巡检流水线并推送桌面审批通知。

---

## 界面一览

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/workbench-swarm-dark.png" alt="暗色模式 /swarm 多引擎并发协作与子智能体概览" />
      <p align="center"><sub><b>多引擎并发协作（暗色）</b> · <code>/swarm</code> 并行派发、结果汇总与子智能体概览</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/workbench-computer-use.png" alt="桌面协同操控（Windows 原生 UIA）与 Mermaid / KaTeX 工程阅读分屏" />
      <p align="center"><sub><b>桌面协同操控与工程阅读</b> · 原生 UIA 语义树（<code>@uN</code>）、高危护栏与公式/图表渲染</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/studio-dag-canvas.png" alt="可视化并行 DAG 工作流画布与 L2 打回重审环" />
      <p align="center"><sub><b>可视化并行工作流</b> · 确定性审计、AI 独立审阅与 L2 打回重审环</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/governance-hooks-eval.png" alt="确定性 Hooks 护栏与黄金轨迹回归评测" />
      <p align="center"><sub><b>Hooks 护栏与回归评测</b> · 工具调用前正则阻断与 Golden Eval 指标验收</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/workbench-diff-dark.png" alt="侧栏 Git 代码变更审查与 Worktree 隔离管理" />
      <p align="center"><sub><b>代码审查与 Worktree 隔离</b> · 实时追踪仓库变更、分支与独立工作树</sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/appearance-home-layouts.png" alt="4 套视觉设计语言与 4 种首页布局" />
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

| 维度 | 能力模块 | 关键体验 |
| :--- | :--- | :--- |
| **日常工程工作台** | Mermaid 架构图 · KaTeX 数学公式 · `@` 拖拽引用 · 实时遥测 | 跨会话草稿独立持久化、`/compact` 上下文压缩、实时解码速度 `t/s` 与 Prompt Cache 命中状态、虚拟化 Diff 审查与内置 ConPTY 终端 |
| **桌面与浏览器协同** | Windows 桌面协同操控（`orlo_desktop_*`）· 双引擎协同浏览器（`orlo_browser_*`） | 原生 UIA 控件语义树（`@uN` 免截图定位）、日志免 OCR 直读、单窗口局部标尺图与高危操作护栏；内置 WebView2 多标签浏览器支持元素点选与控制台抓取 |
| **安全治理与演进** | 硬 L2 人工门 · 确定性 Hooks · `orlo eval` · Harness² `/evolve` | `PreToolUse / PostTurn / PreMerge` 规则拦截、轻量 OS 沙箱、Privacy Gate 敏感信息脱敏、工具包单调缩权与基于真实轨迹的闭环演进提案 |
| **共享大脑与主题系统** | SQLite FTS5 双时态记忆 · 4 套设计语言 × 明暗 + 壁纸 | 跨会话跨引擎共享工程记忆（一键提炼、主动整合与定期静默提取）、`/theme` 自然语言换肤、Top-Layer 弹窗分层与完整中英双语切换 |
| **开放协议与插件宿主** | **41 个 `orlo_*` Stdio MCP 工具** · 多形态原生插件宿主 | 覆盖工作流、记忆、蜂群留言板、后台任务、受控代码执行 `orlo_code_exec`、浏览器与桌面操控；支持分屏、坞栏、悬浮窗与独立一级工作台（如 [serialkit](https://github.com/SamyiHu/serialkit) / [dsh-visio](https://github.com/SamyiHu/dsh-visio)） |

---

## 3 分钟快速上手

### 方式一：下载桌面安装包（推荐）

前往 [**Releases**](https://github.com/SamyiHu/orlo/releases) 下载 Windows 安装包（`.exe` / `.msi`）或独立 CLI `orlo.exe`。安装包开箱自带 **3 套示例工作流 + 1 个后台哨兵 + `mock-acp`**，无需 Docker、Python、Node.js 或任何 API Key 即可体验完整流程。

### 方式二：从源码运行

需要 [Rust](https://rustup.rs/)（stable）与 [Node.js](https://nodejs.org/) 20+；Windows 编译内置 SQLite 另需 [VS C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)（或 `stable-x86_64-pc-windows-gnu` + MinGW）：

```powershell
git clone https://github.com/SamyiHu/orlo.git && cd orlo
cd web && npm ci && npm run build && cd ..
cargo run -p orlo-cli -- serve            # 启动本地工作台（http://127.0.0.1:8765）
```

常用 CLI 命令：

```powershell
orlo run pr_code_audit        # 零 LLM 运行并行审计示例并停在 L2 人工门
orlo eval run                 # 执行黄金轨迹回归评测
orlo workspace use <项目目录>  # 绑定外部只读/协作工作区
orlo mcp                      # 启动 41 工具 Stdio MCP 服务端
```

---

## 致谢与开源协议

Orlo 的设计与实现受以下开源项目与开放标准启发，并结合本地优先工程场景以纯 Rust 独立实现：

- **递归演进与记忆**：[google-research/harness2](https://github.com/google-research/harness2)（Apache-2.0，[arXiv:2610.14224](https://arxiv.org/abs/2610.14224)）、[Mem0](https://github.com/mem0ai/mem0) 与 [Graphiti](https://github.com/getzep/graphiti)。
- **协议与基石**：[ACP](https://agentclientprotocol.com/)、[MCP](https://modelcontextprotocol.io/)、[Rust](https://www.rust-lang.org/)、[Tauri](https://tauri.app/)、[Axum](https://github.com/tokio-rs/axum)、[SQLite](https://www.sqlite.org/)、[React](https://react.dev/) 与 [React Flow](https://reactflow.dev/)。

基于 [**Apache License 2.0**](LICENSE) 开源 · [技术开发指南](docs/DEVELOPMENT.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md)
