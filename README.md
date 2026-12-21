<div align="center">

# Orlo

**Local-First Pure-Rust Agentic Development Environment & Visual DAG Workflow Runtime**

本地优先的纯 Rust 多 Agent 编排工作台与确定性 DAG 工作流底座

[![CI](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml/badge.svg)](https://github.com/SamyiHu/orlo/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-2021-orange.svg)](Cargo.toml)
[![Tauri](https://img.shields.io/badge/Desktop-Tauri_v2-24C8DB.svg)](desktop-tauri)
[![React](https://img.shields.io/badge/Studio-React_19_+_TypeScript-61DAFB.svg)](web)

</div>

---

**Orlo**（**Or**chestrate + **Lo**cal）是一个零 Docker、零 Python、零云端强依赖的本地优先 AI 工程工作台。它将 **日常多 ACP 会话**、**可视化真并行 DAG 工作流**、**硬 L2 人工确认门禁**、**四段式后台哨兵 Bot**、**本地 FTS5 双时态记忆库** 与 **原生插件宿主** 整合在单一纯 Rust 运行时和 Tauri v2 桌面应用中。

> 内置零 LLM 协议桩 `mock-acp` 与 3 套开箱即用的示例工作流——**无需配置任何 API Key**，30 秒即可完整体验流式对话、图片输入、并行 DAG 执行、AI Swarm 扇出、L2 人工审批与产物预览。

<p align="center">
  <img src="docs/images/hero-new-session.png" alt="Orlo 新建会话主工作台" width="100%" />
</p>

---

## 系统架构

<p align="center">
  <img src="docs/images/architecture.svg" alt="Orlo System Architecture" width="100%" />
</p>

---

## 实操演示（从新建会话到 L2 门禁交付）

> 演示路径：**新建会话** → 极简 `/` 斜杠命令 → 发起 **并行 DAG 代码审计** → 并发分支跑通并停在 **硬 L2 发布门禁** → 打开审批门 **内联预览产物** → 人工签字放行并归档报告。

<p align="center">
  <img src="docs/images/demo-walkthrough.gif" alt="Orlo 全流程交互操作演示" width="100%" />
</p>

---

## 核心特性

- **纯 Rust 零依赖运行时（`orlo-core` + `orlo-server` + `orlo-cli`）**
  - 单二进制 `orlo` 同时承担 CLI、本地 Web 控制台（Axum HTTP/SSE）、Stdio MCP Server（`orlo mcp`，暴露 19 个工具）与后台守护调度，内置 SQLite（WAL + FTS5），无需 Docker 或外部数据库。
  - Windows 下集成 Win32 Job Object 进程守护，主进程退出时自动清理全部子进程，杜绝孤儿 ACP 进程。
- **多 ACP 引擎统一编排与日常工作台**
  - 原生支持通过标准 ACP v1 协议直连本机 **Antigravity (`agy acp`)**、**DeepSeek Harness (`dsh`)**、**Trae CLI**、**CodeBuddy**、**OpenCode** 以及内置 **`mock-acp`**。
  - 支持主从委派（Lead/Worker）、写审分离（Builder/Reviewer）、多角色路由，以及时间轴 Minimap 导航、极简 `/` 斜杠菜单、多图粘贴/拖拽输入、Git Worktree 隔离开发与右侧 Diff 审查。
- **确定性 DAG 引擎 + 硬 L2 人工门禁 + 隐私脱敏网关**
  - 支持 `input` / `script`（内置 `encoding_check`、`git_diff_audit`、`json_transform`、`template_file`、`csv_aggregate` 等纯 Rust 算子）/ `agent_skill` / `router` / `foreach`（Swarm 并发扇出）/ `gate` / `bot_unit` 节点与批注打回环。
  - **硬 L2 门禁红线**：任何 `WAITING_HUMAN` 节点均不可被 AI 或 MCP 工具绕过，必须在桌面端审阅产物后人工签字或执行 `orlo approve <run_id>`。
  - **Privacy Gate**：所有返回给 AI / MCP 的运行视图统一经过关键词与正则脱敏，原始运行日志与产物仅留本机 `runs/`（已 gitignore）。
  - **外部只读工作区治理**：支持原地只读审计外部代码仓库，写操作严格限制在 `runs/<run_id>/` 内，防止越权修改。
- **四段式后台哨兵 Bot（Automation）**
  - `触发源（Cron / 文件监听 / Git / Webhook） → 零成本预过滤 → 执行工作流或只读 Agent → L2 交付与桌面通知`，支持 Dry Run 演练与 Webhook Fail-Closed 密钥校验。
- **原生插件宿主与开源硬件/绘图生态**
  - 内置 Dock / 悬浮球 / 对话内嵌三态插件宿主，开箱对接以下同作者 MIT 开源生态：
    - [**serialkit**](https://github.com/SamyiHu/serialkit) — Rust 串口守护进程 `uartd` + 实时波形/时序采集 + MCP
    - [**dsh-visio**](https://github.com/SamyiHu/dsh-visio) — 纯 Python `.vsdx` / SVG 架构图引擎与交互式画布预览

---

## 设计系统与多主题（4 套视觉语言 × 明暗双色）

Orlo 内置 **4 套完整且正交的设计系统**，均原生支持 **浅色 / 深色** 无闪烁即时切换（共计 8 种视觉形态），统一覆盖圆角几何、字体层级、按钮胶囊、阴影与画布表面：

<p align="center">
  <img src="docs/images/themes-showcase.gif" alt="Orlo 四套设计系统与明暗主题切换演示" width="96%" />
</p>

| 视觉风格 | 标识 (`data-style`) | 设计特点 |
| :--- | :--- | :--- |
| **Apple HIG** | `apple` | macOS 同心圆角（18/12/8px）、克制系统蓝与通透分层（默认） |
| **Google M3** | `google` | Material 3 24/16px 容器、全胶囊控件与蓝调 Tonal 表面填充 |
| **暖灰柔光** | `soft` | 暖米灰纸感底色、大圆角同心曲线与低对比度柔和弥散光 |
| **极简工程师** | `graphite` | 对标 Linear / Raycast 的利落方角、1px 高对比细描边与密集排版 |

<details>
<summary>展开查看更多高清静态界面截图（日常对话 / 并行 DAG / L2 审批门 / 暗色 Swarm 编排）</summary>
<br />
<table>
  <tr>
    <td width="50%">
      <img src="docs/images/daily-workbench-light.png" alt="日常多 ACP 对话工作台" />
      <p align="center"><sub><b>日常多 ACP 对话工作台</b></sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/l2-gate-review-light.png" alt="硬 L2 人工审批门与产物预览" />
      <p align="center"><sub><b>硬 L2 人工审批门与产物内联预览</b></sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/studio-dag-light.png" alt="并行 DAG 实时监控画布" />
      <p align="center"><sub><b>并行 DAG 实时监控画布</b></sub></p>
    </td>
    <td width="50%">
      <img src="docs/images/studio-dark.png" alt="Obsidian-Graphite 暗色主题 AI Swarm 编排画布" />
      <p align="center"><sub><b>暗色主题 · AI Swarm 并发扇出编排</b></sub></p>
    </td>
  </tr>
</table>
</details>

---

## 快速开始（30 秒零配置体验）

### 环境要求

- [Rust](https://rustup.rs/)（stable, edition 2021）
- [Node.js](https://nodejs.org/) 20+（仅构建前端 Studio 时需要；运行时零 Node.js 依赖）

### 1. 克隆并构建前端与 CLI

```powershell
git clone https://github.com/SamyiHu/orlo.git
cd orlo

# 构建静态前端资产（输出到 desktop-tauri/dist）
cd web
npm ci
npm run build
cd ..

# 运行全套 Rust 契约测试
cargo test --workspace
```

### 2. 启动本地 Web 工作台

```powershell
# 在仓库目录启动（浏览器访问 http://127.0.0.1:8765）
cargo run -p orlo-cli -- serve

# 或使用隔离沙箱模式试用（不污染本机 runs/runtime.db）
cargo run -p orlo-cli -- serve --test-mode --port 8766
```

### 3. 命令行直接体验示例工作流（零 API Key）

```powershell
# 查看内置示例工作流
cargo run -p orlo-cli -- list

# 运行「仓库代码审计与发布门禁（并行 DAG）」，自动在 L2 门禁挂起
cargo run -p orlo-cli -- run pr_code_audit

# 人工审阅并批准放行（将 <run_id> 替换为上一步输出）
cargo run -p orlo-cli -- approve <run_id> --yes
```

### 4. 构建原生桌面安装包（Tauri v2）与自动化 CI/CD

```powershell
.\scripts\build-desktop.ps1
```

仓库内置两套 GitHub Actions 流水线：
- [**CI (`.github/workflows/ci.yml`)**](.github/workflows/ci.yml)：每次推送或 PR 自动执行 CSS 主题令牌门禁、Web Studio 构建、`cargo test --workspace` 与 `orlo.exe` 产物验证。
- [**Release (`.github/workflows/release.yml`)**](.github/workflows/release.yml)：推送 `v*` 标签（如 `git tag v1.0.0 && git push origin v1.0.0`）时自动编译 Windows `orlo.exe`、NSIS/MSI 桌面安装包并生成 `SHA256SUMS.txt` 草稿 Release。

> **提示（桌面端工作区指针）**：安装正式桌面端后，若希望双击桌面快捷方式与命令行共用指定仓库工作区，可执行：
> ```powershell
> orlo workspace use "<你的仓库路径>"
> ```
> 指针会固化在 `%LOCALAPPDATA%\Orlo\workspace_pointer.json`（Linux/macOS 为 `~/.config/Orlo/workspace_pointer.json`）。

---

## 内置展示工作流

| 工作流 / 哨兵 | 文件 | 演示核心能力 |
| :--- | :--- | :--- |
| **快速入门 · 人机协同示例** | [`workflows/quickstart_demo.graph.json`](workflows/quickstart_demo.graph.json) | 表单输入 → 确定性产物 → `mock-acp` 分析 → L2 硬确认门（支持批注打回）→ 最终报告 |
| **仓库代码审计与发布门禁** | [`workflows/pr_code_audit.graph.json`](workflows/pr_code_audit.graph.json) | 真并行 DAG + `readonly_external` 只读外部目录 + `encoding_check` / `json_transform` 内置算子 + L2 签字 |
| **多维度并行调研与报告合成** | [`workflows/research_swarm_report.graph.json`](workflows/research_swarm_report.graph.json) | `foreach` 动态任务扇出（3 路并发 Worker）+ L2 编辑复核门 + Markdown 报告合成 |
| **仓库定时审计哨兵 Bot** | [`workflows/repo_watch_sentinel.bot.json`](workflows/repo_watch_sentinel.bot.json) | 四段式后台守护（Cron 触发 / Dry Run 演练 → 预过滤 → 驱动 `pr_code_audit` → 收件箱通知） |

---

## 接入可选插件与跨客户端同步

1. 复制 [`registry/local.overrides.example.json`](registry/local.overrides.example.json) 为 `registry/local.overrides.json`（已被 `.gitignore` 忽略，绝不入库）。
2. 按需填入本机 [`serialkit`](https://github.com/SamyiHu/serialkit)（`uartd.exe`）或 [`dsh-visio`](https://github.com/SamyiHu/dsh-visio)（`visio_bridge.py`）路径，设为 `"enabled": true`。
3. 如需把 `orlo-runtime` MCP 与 `orlo-operator` Skill 同步到本机其他客户端：
   ```powershell
   orlo sync --dry-run
   orlo sync
   ```

---

## 仓库目录结构

```text
orlo/
├── crates/
│   ├── orlo-core/          # 通用纯 Rust 编排内核（DAG / Swarm / ACP / MCP / Memory / Privacy）
│   ├── orlo-server/        # 进程内 Axum HTTP/SSE 服务与 Token 鉴权
│   └── orlo-cli/           # 独立命令行与 Stdio MCP Server (`orlo`)
├── desktop-tauri/          # Tauri v2 原生桌面壳与系统托盘
├── web/                    # React 19 + TypeScript + Vite Studio 前端
├── workflows/              # 声明式 GraphIR v2.0 工作流与哨兵 Bot 示例
├── registry/               # ACP 引擎、插件总线、隐私脱敏与工具包注册表
├── knowledge/              # Skill 与插件配置说明
├── docs/                   # 设计系统、记忆架构、多 ACP 编排与 Bot Swarm 文档
└── scripts/                # 本地质量门禁与桌面打包脚本
```

## 更多文档

- [设计系统与双主题规范](docs/DESIGN_SYSTEM.md)
- [四层持久化记忆架构](docs/MEMORY_ARCHITECTURE.md)
- [多 ACP 组合调用与角色路由](docs/MULTI_ACP_ORCHESTRATOR.md)
- [Bot Swarm 架构设计](docs/BOT_SWARM_ARCHITECTURE.md)
- [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md)

---

## 开源许可

本项目采用 [**Apache License 2.0**](LICENSE) 开源许可发布。详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
