# Orlo Developer & Architecture Guide

本文档面向 **Orlo 贡献者与二次开发者**，介绍当前纯 Rust + React/TypeScript + Tauri v2 架构的模块边界、本地调试方法、扩展点与必须遵守的安全红线。

---

## 1. 仓库结构与 Crate 边界

```text
orlo/
├── crates/
│   ├── orlo-core/          # 纯 Rust 核心编排引擎（零 Tauri 依赖，独立可测）
│   │   ├── src/ir.rs           # GraphIR v2.0 校验、表达式解析与工作流脚手架
│   │   ├── src/engine.rs       # 真并行 DAG / Foreach Swarm 执行器与 builtin_op 算子
│   │   ├── src/project_audit.rs# 通用只读审计算子（git_diff_audit / encoding_check 等）
│   │   ├── src/workspace.rs    # 外部只读工作区禁锢与系统敏感文件硬拦截
│   │   ├── src/acp.rs          # 标准 ACP v1 协议客户端与连接复用
│   │   ├── src/mock_acp.rs     # 内置零 LLM ACP v1 模拟桩（供测试与零配置试用）
│   │   ├── src/supervisor/     # 日常多会话监督器、权限策略、排队/插队、连接池与流式事件
│   │   ├── src/orchestrator.rs # 多 ACP 角色路由、主从委派与写审分离
│   │   ├── src/bots.rs         # 四段式后台哨兵调度器、预过滤与 Webhook 恒定时间验签
│   │   ├── src/swarm.rs        # Bot Swarm 五项硬熔断守卫（深度/扇出/并发/总量/去重）
│   │   ├── src/tool_packs.rs   # 工具包四级继承与 narrow_only 单调缩权
│   │   ├── src/memory.rs       # SQLite WAL + FTS5 CJK 双时态记忆引擎
│   │   ├── src/evolution.rs    # After-Run Playbook 演进提案（严格禁锢在 knowledge/）
│   │   ├── src/privacy.rs      # Privacy Gate 关键词与正则脱敏
│   │   ├── src/hooks.rs        # 确定性 Hooks 护栏（PreToolUse / PostTurn / PreMerge）
│   │   ├── src/eval.rs         # 黄金轨迹回归评测套件与指标报告
│   │   ├── src/background_tasks.rs # 托管与 ACP 后台命令追踪、日志流与中止控制
│   │   ├── src/embedded_browser.rs # 内置协同浏览器后端（多标签、快照、元素点选与控制台抓取）
│   │   ├── src/desktop_use/    # Windows 原生 UIA 桌面协同引擎、日志直读与单窗口截图
│   │   ├── src/mcp_stdio.rs    # Stdio MCP Server（41 个 orlo_* 工具）
│   │   ├── src/batch_tools.rs  # 纯 Rust 批处理加速与受控代码模式工具（search / read / edit / checks / code_exec）
│   │   ├── src/paths.rs        # data_dir 解析与全局 workspace_pointer.json 指针
│   │   └── src/process_guard.rs# Windows Win32 Job Object 进程树清理守护与轻量 OS 沙箱
│   ├── orlo-server/        # 进程内 Axum HTTP/SSE 服务、Bearer Token 鉴权与 Range 206 流式预览
│   └── orlo-cli/           # 独立二进制 `orlo`（serve / run / approve / eval / mcp / sync / workspace）
├── desktop-tauri/          # Tauri v2 桌面宿主（内嵌 orlo-server + 系统托盘 + 静态前端）
├── web/                    # React 19 + TypeScript + Vite + Zustand + @xyflow/react
│   ├── src/api/client.ts       # 单次消费响应解析器与后端 REST/SSE 客户端
│   ├── src/stores/             # workbenchStore / graphStore / runStore / pluginUiStore / windowStore
│   ├── src/components/         # 工作台、画布、审批门、产物预览、哨兵与插件宿主组件
│   └── src/styles/
│       ├── tokens.css          # 唯一全局令牌真相源（含明暗双色变量）
│       ├── theme-presets.css   # 4 套完整视觉语言（apple / google / soft / graphite）
│       └── views/*.css         # 视图布局样式（禁止声明 :root 或 [data-theme] 块）
├── workflows/              # 声明式 GraphIR v2.0 工作流（*.graph.json）与哨兵（*.bot.json）
├── registry/               # ACP 引擎、插件、隐私规则、编排预设与工具包注册表
└── scripts/                # 本地质量门禁（check.ps1）与桌面打包脚本（build-desktop.ps1）
```

---

## 2. 本地开发环境与热重载

### 环境要求
- Rust stable（edition 2021）
- Node.js 20+（仅构建/调试 `web/` 前端需要；运行时零 Node.js 依赖）
- **Windows 源码编译需 C/C++ 工具链**：因 `orlo-core` 启用了 `rusqlite` 的 `bundled` 特性（需编译内置 SQLite C 源码）且 MSVC 目标依赖 `link.exe`，请预先安装 [Visual Studio C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)（或使用 `stable-x86_64-pc-windows-gnu` + MinGW）

### 前后端联调（推荐 `--test-mode` 隔离沙箱）

```powershell
# 1. 启动后端隔离沙箱（在系统临时目录创建干净数据，绝不污染本机 runs/runtime.db）
cargo run -p orlo-cli -- serve --test-mode --port 8766

# 2. 另一终端启动 Vite 前端热重载
cd web
npm ci
npm run dev
```

### 静态构建与全量自检

```powershell
# 一键执行 CSS 令牌边界检查 + TypeScript/Vite 构建 + Rust 全量契约测试
.\scripts\check.ps1

# 或分步执行
cd web && npm run build && cd ..
cargo test --workspace
```

### 打包原生桌面端（Windows NSIS / MSI）

```powershell
.\scripts\build-desktop.ps1
```

---

## 3. 常见扩展点指南

### A. 新增确定性内置算子（`builtin_op`）
1. 在 `crates/orlo-core/src/project_audit.rs`（或新模块）实现领域无关的纯 Rust 函数，不硬编码私有路径或业务规则。
2. 在 `crates/orlo-core/src/engine.rs` 的 `exec_builtin_op` 中注册分支，外部文件访问**必须**通过 `ws.resolve_read(...)` / `ws.resolve_write(...)` 走工作区边界校验。
3. 在 `crates/orlo-core/tests/contracts.rs` 添加契约测试。

### B. 新增工作流或后台哨兵模板
- 工作流使用 GraphIR v2.0 JSON（参考 `workflows/pr_code_audit.graph.json`），支持节点类型：`input`、`script`、`agent_skill`、`router`、`foreach`、`gate`、`bot_unit`。
- 默认示例中的 AI 节点请使用 `"provider_id": "mock-acp"`，保证无 API Key 也能完整跑通测试与演示。

### C. 新增 ACP 引擎或外部插件
- 在 `registry/harnesses.json` 的 `acp_providers` 中声明标准 ACP v1 启动命令与超时参数。
- 在 `registry/tools.json` 中注册可选插件的 `ui` 挂载能力（`surface`: `dock` / `floating` / `inline`）与 `mcp` 配置；本机绝对路径与密钥应放在被 `.gitignore` 忽略的 `registry/local.overrides.json` 中。

### D. 前端样式与多设计系统规范
- **所有颜色、圆角、阴影必须使用 CSS 变量**（`var(--...)`），禁止在组件或 `views/*.css` 中硬编码色值。
- **CSS 令牌边界门禁**：CI 会强制校验 `web/src/styles/views/*.css` 中不得出现顶层 `:root {` 或 `[data-theme=...] {` 块，新令牌统一声明在 `web/src/styles/tokens.css` 或 `web/src/styles/theme-presets.css`。

---

## 4. 不可突破的架构与安全红线

所有 PR 都必须满足以下硬约束（已有自动化契约测试守卫）：

1. **硬 L2 人工门禁（`WAITING_HUMAN`）**：禁止添加任何允许 AI、MCP 工具或非 `human` 角色绕过/自动批准 `WAITING_HUMAN` 的接口或参数。
2. **Privacy Gate 脱敏出口**：所有通过 `orlo mcp` 返回给 AI 的运行视图必须经过 `RunEngine::build_ai_view()` / `PrivacyGate` 脱敏；`orlo_list` 必须剥离本机路径与环境变量等敏感键。
3. **外部工作区禁锢**：外部项目默认只读（`readonly_external`），写入严格限制在 `runs/<run_id>/`；系统敏感文件（`runtime.db*`、`local.overrides.json`、`custom_providers.json`、`.env*`）无条件拒绝读写。
4. **Webhook Fail-Closed**：未配置 `webhook_secret` 或密钥校验失败一律返回 `401 Unauthorized`，校验必须使用恒定时间比较。
5. **SQLite 兼容升级**：`store::ensure_runtime_tables` 保持增量幂等迁移并保留 `PRAGMA user_version = 0` 兼容性。
