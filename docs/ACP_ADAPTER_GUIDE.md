# Orlo ACP 引擎适配支持与接入指南（ACP Adapter & Onboarding Guide）

Orlo 通过开放的 **[Agent Client Protocol (ACP v1)](https://agentclientprotocol.com/)**（JSON-RPC 2.0 over Stdio）连接本机各类 AI 编程 CLI 引擎。宿主本身不硬编码任何单一模型供应商 API，所有引擎均以独立本地子进程运行，由 Orlo 的 `SupervisorManager` 统一管理连接池、会话历史、权限门禁（L2 Gate / Hooks）、MCP 工具注入与实时遥测。

---

## 1. 引擎实测支持矩阵（Verified Compatibility Matrix）

> **严谨性原则**：下表**仅列出已在真实机器与真实工程任务中完整跑通全链路测试**的引擎。未在维护者环境中完成实机端到端回归的第三方 CLI 不会列入「已实测」名单；欢迎社区通过 Issue / PR 提交新的实机验证报告。

| 引擎 ID | 对应 CLI / 启动命令 | 计费 / 鉴权形态 | 验证状态 | 多路复用 (`multiplex`) | 首页预选 (`model` / `effort` / `mode`) | MCP 自动挂载 | 原生 `/compact` | 额度 / 余额监控 |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **`agy-acp`** | `agy acp` | 官方会员订阅（`agy login` OAuth） | ✅ **已完整实测** | ✅ | ✅ | ✅（自动去重全局同名 MCP） | ✅ | ✅（5h / 周额度） |
| **`dsh-acp`** | `dsh --profile acp` | 按量 API（自动同步 DSH Desktop 配置的 DeepSeek 等 Provider） | ✅ **已完整实测** | ✅ | ✅ | ✅ | 走宿主摘要重建 | ✅（API 余额） |
| **`opencode-acp`** | `opencode acp` | 按量 API / OpenRouter / 多供应商（`opencode auth login`） | ✅ **已实测** | 单会话单进程 | 视底层模型配置 | ✅ | 视版本而定（支持宿主摘要回退） | 可挂自定义源 |
| **`mock-acp`** | `orlo mock-acp` | 内置零依赖（免登录、零额度消耗） | ✅ **内置开箱即用** | ✅ | ✅ | — | — | — |

---

## 2. 已实测引擎快速准备步骤

### 2.1 Antigravity (`agy-acp`)
1. 确保本机已安装 `agy` CLI（在终端执行 `agy --version` 可输出版本号，默认路径如 `~/.gemini/bin/agy` 亦可被自动探测）。
2. 在终端完成一次账号登录：
   ```powershell
   agy login
   ```
3. 打开 Orlo：新对话首页底部引擎选择器切至 **`Antigravity (agy acp)`**，首页会自动完成轻量握手并加载可用的 **模型**、**思考深度** 与 **会话模式**。

### 2.2 DeepSeek Harness (`dsh-acp`)
1. 确保本机已安装 `dsh`（`dsh --version` 可正常输出），并在 DSH Desktop 或 `~/.dsh/profiles/desktop/cordis.patch.yml` 中配置好你的 API Key（如 DeepSeek API）。
2. Orlo 启动 `dsh-acp` 时会自动提取并应用你在 DSH Desktop 中配置好的 `llm-*` Provider 与默认模型，无需重复填写密钥。

### 2.3 OpenCode (`opencode-acp`)
1. 安装 `opencode` CLI 并确保 `opencode acp --help` 可用。
2. 执行 `opencode auth login` 配置所需 API 供应商密钥后，在 Orlo 引擎选择器切换至 **`OpenCode (opencode acp)`** 即可对话。

---

## 3. 接入任意标准 ACP v1 自定义引擎（免改源码）

凡是实现了标准 **ACP v1 JSON-RPC over Stdio** 的 CLI（或第三方社区 ACP 桥接器），均可通过界面（**`设置 → 引擎与环境`**）或编辑工作区下的 `registry/local.overrides.json`（该文件已加入 `.gitignore`，升级不会被覆盖）直接接入：

```json
{
  "acp_providers": {
    "my-custom-acp": {
      "enabled": true,
      "transport": "acp",
      "label": "My Custom ACP Engine",
      "description": "本机自定义标准 ACP v1 引擎",
      "command": "my-agent-cli",
      "fallback_commands": [
        "${USER_HOME}/.local/bin/my-agent-cli.exe"
      ],
      "args": ["acp"],
      "triage_extra_args": [],
      "env": {
        "MY_AGENT_LOG": "warn"
      },
      "multiplex": false,
      "pass_mcp_servers": true,
      "startup_timeout_sec": 25
    }
  }
}
```

### 字段说明

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `boolean` | 是否在引擎选择器与编排目录中启用 |
| `command` | `string` | 可执行文件名（在系统 `PATH` 中查找）或绝对路径；支持 `${USER_HOME}`、`${ORLO_ROOT}` 宏展开 |
| `fallback_commands` | `string[]` | 可选：当 `PATH` 未命中时依次尝试的备用二进制路径 |
| `args` | `string[]` | 启动 ACP Stdio 模式的命令行参数（如 `["acp"]`、`["--acp"]`） |
| `triage_extra_args` | `string[]` | 可选：当会话处于只读排障（`triage`）模式时附加的额外沙箱参数 |
| `env` | `Record<string, string>` | 注入给引擎子进程的环境变量（支持 `${ORLO_ROOT}` / `${USER_HOME}`） |
| `multiplex` | `boolean` | 该引擎是否支持**单子进程内并发承载多个 `sessionId`**。若不确定请设为 `false`（一会话一进程，最稳妥）；确定支持多路复用再设为 `true` |
| `pass_mcp_servers` | `boolean` | 创建会话（`session/new`）时是否将 Orlo 的 41 个 `orlo_*` 工具及已启用的外部 MCP 服务自动透传给引擎 |
| `startup_timeout_sec` | `number` | 冷启动 `initialize` + `session/new` 握手超时秒数（建议 `15`～`30`） |

---

## 4. ACP v1 协议能力映射参考（给引擎/桥接器开发者）

如果你正在自己编写一个对接 Orlo 的 ACP 桥接器，Orlo 会按如下标准协议与子进程交互：

1. **握手与能力发现**：
   - `initialize` → 返回 `agentInfo` 与 `agentCapabilities`。
   - `session/new`（入参含 `{ cwd, mcpServers }`）→ 返回 `{ sessionId, configOptions? }`。
   - 若返回 `configOptions` 数组（如 `id: "model"`、`"mode"`、`"thought_level"` / `"reasoning_effort"`），Orlo 会在**新对话首页**与**会话底栏**自动渲染对应的下拉选择器，并在首轮对话前通过 `session/set_config_option` 下发用户预选值。
2. **流式推理与工具权限拦截**：
   - `session/prompt` → 子进程通过 `session/update` 推送 `agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`。
   - 当子进程发起 `session/request_permission` 时，Orlo 先经过确定性 `PreToolUse` Hooks 与当前会话授权策略（如只读自动放行 / 全部询问 / 完全放行）裁决，需人工确认时在界面弹出审批卡片。
3. **实时上下文窗口、缓存命中与原生压缩（可选增强）**：
   - 子进程推送 `session/update` (`sessionUpdate: "usage_update"`) 时，Orlo 自动解析上下文窗口占用（`used` / `size`）、输入输出 Token、Prompt Cache 命中率与实时生成吞吐（`t/s`）。
   - 若子进程通过 `available_commands_update` 声明支持 `compact` 指令，点击上下文面板的「压缩」或输入 `/compact` 时将优先调用引擎原生 `/compact`；若未声明，Orlo 自动回退为当前会话内摘要提炼 + 干净会话无缝重建。

---

## 5. 自定义额度 / API 余额统计接入

底栏右侧的液态额度球除了内置支持本机额度探测外，还支持在 **「底栏额度 → 自定义源」** 中接入任意订阅或 API 渠道的余额统计（支持本地脚本 `stdout`、HTTP JSON 接口或主动 Webhook `POST /api/usage/quotas/push`）：

```json
{
  "provider_id": "my-api",
  "label": "自定义模型额度",
  "buckets": [
    {
      "id": "weekly",
      "label": "周额度",
      "left_percent": 82,
      "reset_in": "3天 12小时"
    }
  ]
}
```

---

## 6. 常见排障清单

- **界面提示找不到引擎二进制**：在终端运行 `orlo doctor` 检查 `PATH` 解析结果；若 GUI 启动未继承终端 `PATH`，可在 `设置 → 引擎与环境` 或 `local.overrides.json` 中直接填写可执行文件的绝对路径。
- **冷启动握手超时**：部分基于 Node.js 的 CLI 首次加载全局插件较慢，可将 `startup_timeout_sec` 调大至 `30`～`45`。
- **并发开多个会话串流或报错**：说明该 CLI 的 ACP 实现暂不支持单进程多会话复用，将该引擎的 `"multiplex"` 改为 `false` 即可解决。
