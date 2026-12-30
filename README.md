<div align="center">

# Orlo

**把你的工作流、记忆与工具链从单一厂商 Harness 中解耦，让多份 AI 订阅在同一张本地工作台上协同干活。**

纯 Rust + Tauri v2 打造的 Local-First 多引擎工程工作台 —— 零 Docker、零云端中转，底层订阅随切随换，工程资产始终留在本地。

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

现在的 AI 编程会员订阅大多把**套餐额度与自家专属 CLI / IDE Harness 强绑定**；再叠加上日常配合使用的按量计费 API 渠道（如通过 OpenCode / DSH 接入 DeepSeek 等 API），在实际工程里，这很快会带来一连串摩擦：

1. **多份订阅割裂，混用成本极高**：同时订了两三家会员，却要在不同终端和界面间来回切窗口、手动搬运上下文，既没法统一看各家剩余额度，也很难让「A 订阅做架构拆解 / 独立交叉审查、B 订阅并行改代码」。
2. **工作流与资产被单一 Harness 锁定**：模型能力常随版本波动，周额度或 5 小时窗口也随时可能见底；一旦把自己的工作流、项目规范、MCP 工具链与自定义面板绑死在某家私有配置里，想换订阅就得推倒重配。
3. **跨工具记忆断层，重复交学费**：在 A 工具里刚踩过的坑、沉淀的仓库约束，切到 B 工具又得从头交代一遍；会话分叉、跨会话 `@` 引用与上下文压缩体验也参差不齐。
4. **放手自动化缺少本地硬护栏**：当多引擎开始并发改代码或跑后台任务时，单靠 Prompt 约束不够安全，需要独立于任何模型的本地硬门禁。

**Orlo**（**Or**chestrate + **Lo**cal）通过标准 **ACP 协议**把本机各家官方 CLI 引擎收进同一个纯本地桌面宿主——**底层模型与订阅只是可热插拔的算力节点，上层工程资产永久属于你自己**：

- **多订阅同台混排，零摩擦热切换**：在同一工作台直连并复用多个本地 ACP 引擎；新对话首页即可预选模型与思考深度，支持跨会话 `@` 引用、无损会话分叉、`Ctrl+E` 侧边只读追问、`/swarm` 异构并发派发以及多家额度同屏盯盘。
- **工作流、记忆与插件彻底脱离厂商绑定**：可视化 DAG 工作流、SQLite FTS5 双时态共享记忆库、MCP 工具集以及桌面操控 / 协同浏览器插件全部沉淀在本地；今天哪家模型稳、哪家有额度，一键切过去就能接着跑同一套流程。
- **确定性本地硬护栏 + 纯 Rust 单二进制**：高风险动作强制停在不可绕过的 **L2 人工确认门**，叠加确定性 Hooks、`orlo eval` 黄金轨迹回归、OS 轻沙箱与本地 Privacy Gate 脱敏出口；Rust + Axum + Tauri v2 原生驱动，开箱自带 `mock-acp` 与 4 套示例流程，不配 API Key 也能跑通全链路。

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
| **开放协议与插件宿主** | **41 个 `orlo_*` Stdio MCP 工具** · 多形态原生插件宿主 | 覆盖工作流、记忆、蜂群留言板、后台任务、受控代码执行 `orlo_code_exec`、浏览器与桌面操控；支持分屏、坞栏、悬浮窗与独立一级工作台扩展 |

---

## 引擎适配支持与接入文档

Orlo 通过标准 **[ACP v1 (Agent Client Protocol)](https://agentclientprotocol.com/)**（JSON-RPC over Stdio）直连本机 CLI 引擎。下表**仅列出已完成实机全链路验证的引擎**（未实机跑通的 CLI 绝不虚标）：

| 引擎 ID | 启动命令 | 渠道形态 | 状态 | 核心已验证能力 |
| :--- | :--- | :--- | :---: | :--- |
| **`agy-acp`** | `agy acp` | 官方会员订阅（`agy login`） | ✅ **已实机验证** | 单进程多路复用、首页模型/思考深度/模式预选、原生 `/compact`、5h/周额度盯盘、MCP 挂载 |
| **`dsh-acp`** | `dsh --profile acp` | 按量 API（自动复用 DSH Desktop 配置的 DeepSeek 等 API） | ✅ **已实机验证** | 单进程多路复用、自动同步自定义模型与密钥、API 余额监控、MCP 挂载 |
| **`opencode-acp`** | `opencode acp` | 按量 API / OpenRouter 多模型路由（`opencode auth login`） | ✅ **已实机验证** | 标准 ACP 会话、多渠道按量 API 路由、MCP 工具挂载 |
| **`mock-acp`** | `orlo mock-acp` | 内置零依赖（免登录 / 零额度） | ✅ **内置开箱即用** | 本地协议参考桩，免 API Key 体验流式对话、权限审批与工作流编排 |

**接入其他标准 ACP v1 引擎 / 自定义桥接器**：凡实现 ACP v1 Stdio 协议的 CLI（包括各类社区 ACP 桥接器），均可在 **`设置 → 引擎与环境`** 可视化添加，或在 `registry/local.overrides.json`（已 `.gitignore`，升级不覆盖）中免改代码声明接入：

```json
{
  "acp_providers": {
    "my-custom-acp": {
      "enabled": true,
      "label": "My Custom ACP CLI",
      "command": "my-agent-cli",
      "args": ["acp"],
      "multiplex": false,
      "pass_mcp_servers": true
    }
  }
}
```

完整协议字段说明、遥测映射、自定义额度脚本与排障清单请参阅 👉 **[ACP 引擎适配支持与接入指南 (`docs/ACP_ADAPTER_GUIDE.md`)](docs/ACP_ADAPTER_GUIDE.md)**（开发自定义插件请参阅 **[插件开发指南 (`docs/PLUGIN_DEVELOPMENT_GUIDE.md`)](docs/PLUGIN_DEVELOPMENT_GUIDE.md)**）。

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
