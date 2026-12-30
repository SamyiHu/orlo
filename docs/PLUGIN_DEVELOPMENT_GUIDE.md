# Orlo 插件开发指南（Plugin Development Guide）

本指南面向希望为 **Orlo** 开发、移植或接入外部插件的开发者与 AI 编程助手。文档中的所有字段、路由、生命周期与安全红线均严格对应仓库当前实现（`crates/orlo-core/src/mcp.rs`、`crates/orlo-server/src/lib.rs`、`web/src/components/DshPluginHost.tsx`、`PluginDockBar.tsx`、`PluginMiniWidget.tsx`、`FloatingWindowHost.tsx`）。

---

## 1. 核心架构原则与红线

开发任何插件前，请遵守以下仓库不变式：

1. **引擎与插件彻底解耦**：严禁在纯 Rust 核心引擎 `crates/orlo-core/` 中硬编码特定芯片型号、客户代号、COM 口或特定业务插件逻辑。通用能力沉淀在宿主，业务能力放在插件与 `registry/` / `knowledge/` / `workflows/`。
2. **配置与机密分离**：
   - `registry/tools.json` 存放可入仓的公开模板配置（默认 `"enabled": false`，**严禁写入任何密钥、私网地址或本机绝对路径**）。
   - `registry/local.overrides.json`（已 gitignore）存放本机路径、端口开关、API Key、私有服务端点，加载时按 `tool_id` 进行键级覆盖合并。
3. **保留 ID 不可覆盖**：`orlo-runtime` 为宿主内置保留 ID，禁止覆盖、代理、桥接或删除。
4. **SSRF 回环保护**：宿主 HTTP 反向代理（`/api/plugins/{tool_id}/proxy/*`）**仅放行纯本地回环地址**（`http://127.0.0.1:<port>`、`http://localhost:<port>`、`http://[::1]:<port>`），拒绝远程主机、HTTPS、子路径和 `user@host` 伪装。
5. **隐私与审批不可绕过**：通过工作流 `mcp_call` 节点执行的插件调用，其入参与出参都会经过 `PrivacyGate` 脱敏，且不得绕过 `WAITING_HUMAN`（L2）人工门禁。

---

## 2. 插件形态选型矩阵（4 档接入模式）

Orlo 支持 4 种渐进式插件形态，可按需**单独使用或自由组合**：

| 形态 | 适用场景 | 运行方式 | 宿主入口 | 典型案例 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1：Stdio MCP 工具插件** | 给 AI 扩展命令行/查询/硬件/业务工具 | Stdio MCP 子进程 | ACP 对话自动透传 + 工作流节点 | 自定义 Stdio MCP 服务 |
| **Tier 2：本地 Web + 多表面 UI 插件** | 已有本地 Web 控制台（React/Vue/FastAPI/Rust Hub） | 本地 HTTP 服务 + 宿主反向代理 + `iframe` | 底栏 Dock、悬浮窗、三态悬浮球、对话内联卡片 | 本地 Web 仪表盘 / Hub 服务 |
| **Tier 3：无端口桥接插件（`bridge_script`）** | 轻量脚本工具（文件解析/出图/本地计算），不想常驻占用端口 | 长驻 `python <script> --serve` JSONL Worker 池 | `POST /api/plugins/{id}/bridge` 与 `/dsh/op` | 本地无端口桥接脚本 |
| **Tier 4：原生嵌入式前端模块（`client.js`）** | 零 `iframe`、原生桌面质感、深度复用宿主主题/React/目录选择器，且兼容 DSH | 宿主 `DshPluginHost` 加载 `client.js` | 悬浮窗 / 分栏 / 工作台原生模式 | `ego-browser`、`computer-use` |

> **推荐组合**：
> - 仅给 AI 增工具 → **Tier 1**
> - 有独立 Web 后端 + 要给 AI 调工具 → **Tier 1 + Tier 2**
> - 无端口脚本 + 原生交互面板（同时兼容 Orlo 与 DSH）→ **Tier 3 + Tier 4**

---

## 3. 注册机制与配置 Schema

### 3.1 配置文件与加载优先级

| 文件 | 是否入 Git | 用途 | 合并方式 |
| :--- | :--- | :--- | :--- |
| `registry/tools.json` | 是 | 公开插件目录与默认 UI 声明 | 基础层 |
| `registry/local.overrides.json` | **否** | 本机启用开关、路径、端口、密钥覆盖 | 按 `tools.<tool_id>` 的顶层键覆盖合并 |
| `registry/mcp_servers.json` | 否 | 通过 Web UI「引擎与插件 → MCP 服务」增删的纯 Stdio MCP | 优先于 `tools.*.mcp`（按 `name` 去重） |

> 注意：`load_tools_merged` 对每个 `tools.<tool_id>` 做的是**浅层键覆盖**。若你在 `local.overrides.json` 中覆盖 `ui` 对象，需要写完整 `ui` 字段（或仅在 `tools.json` 中定义 `ui`，在 `local.overrides.json` 中只覆盖 `enabled` / `web_url` / `mcp` 等顶层键）。

### 3.2 `tools.<tool_id>` 完整 Schema

```json
{
  "tools": {
    "my-plugin": {
      "enabled": true,
      "label": "我的工程插件",
      "description": "一句话说明插件用途与能力",
      "web_url": "http://127.0.0.1:8899",
      "api_url": "http://127.0.0.1:8899/api",
      "endpoint": "http://127.0.0.1:8899/api/mcp_call",
      "bridge_script": "plugins/my-plugin/bridge.py",
      "client_script": "plugins/my-plugin/client.js",
      "ui": {
        "surface": ["header", "split_pane", "dock", "floating", "inline"],
        "renderer": "iframe",
        "dock_enabled": true,
        "dock_label": "插件",
        "dock_action": "popover",
        "header_enabled": false,
        "header_icon": "globe",
        "header_label": "我的工程插件",
        "header_order": 20,
        "header_action": "split_pane",
        "split_pane_enabled": true,
        "split_pane_title": "我的工程插件",
        "split_pane_default_width": 540,
        "bubble_enabled": false,
        "tool_prefixes": ["myplugin_"],
        "default_width": 960,
        "default_height": 640
      },
      "native_dock": null,
      "mcp": {
        "command": "node",
        "args": ["${ORLO_ROOT}/plugins/my-plugin/mcp-server.js"],
        "env": {
          "MY_PLUGIN_API": "http://127.0.0.1:8899/api"
        }
      }
    }
  }
}
```

### 3.3 字段说明

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `boolean` | 总开关。为 `false` 时代理、桥接、`client.js` 均禁用，状态显示 `STANDBY_MOCK` |
| `label` / `description` | `string` | 展示名称与描述（用于插件目录、Dock、悬浮窗标题） |
| `web_url` | `string \| null` | 本地 Web 控制台地址，**必须为纯回环 origin**（如 `http://127.0.0.1:8899`，不带子路径） |
| `api_url` | `string \| null` | 本地 API 根路径；探活优先请求 `{api_url}/health`，无则回退 `GET {web_url}` |
| `endpoint` / `url` | `string \| null` | 可选：供工作流 DAG `mcp_call` 节点 POST 调用的 HTTP 接口（负载 `{"action","args"}`） |
| `bridge_script` | `string \| null` | 可选：Python 桥接脚本路径（相对 `data_dir` 或绝对路径） |
| `client_script` | `string \| null` | 可选：DSH 兼容前端模块路径（也可放在 `ui.client_script`，或自动发现与 `bridge_script` 同级/上级的 `client.js`） |
| `mcp` | `object \| null` | Stdio MCP 启动定义：`{ command, args, env }`。通过 `wf sync` 同步到外部 harness 时支持展开 `${ORLO_ROOT}`、`${USER_HOME}`、`${ORLO_BIN}` |
| `native_dock` | `object \| null` | 可选（仅桌面端 Tauri）：声明式原生外部窗口贴合配置（`exe_names`、`window_classes`、`env_exe_vars`、`env_cli_vars`、`exe_path`、`cli_path`、`search_subpaths`、`cli_subpaths`、`cli_versioned_parent`、`cli_exe_name`）。宿主严格按 `plugin_id` 校验 `enabled == true` 且禁止路径穿越 `..` / 绝对相对子路径；`orlo_list` 会自动剥离 `native_dock`，总览 API 仅投影布尔字段 `has_native_dock` |
| `ui.surface` | `Array<"dock" \| "floating" \| "inline" \| "workbench" \| "header" \| "split_pane">` | 声明支持的宿主 UI 载体；含 `"workbench"` 时可挂载为左侧一级导航全屏工作台，含 `"header"` 可挂载至工作台顶栏快捷图标，含 `"split_pane"` 可作为通用右侧分栏面板（`PluginSplitPaneHost`）打开 |
| `ui.renderer` | `"client_js" \| "iframe"` | 渲染器类型。纯原生前端插件设为 `"client_js"`，第三方 Web 插件设为 `"iframe"`（若同时提供 `client.js`，悬浮窗/分栏/工作台会自动优先加载 `DshPluginHost` 原生视图） |
| `ui.dock_enabled` | `boolean` | 默认是否出现在对话输入框下方的 Dock 工具条（用户可在界面自行开关，偏好存于 `localStorage`） |
| `ui.dock_label` | `string` | 可选：底栏 Dock 胶囊短标签（缺省回退 `label` / `tool_id`） |
| `ui.dock_action` | `"popover" \| "split_pane" \| "floating" \| "workbench"` | 可选：点击底栏 Dock 胶囊时的默认打开行为（缺省 `"popover"`） |
| `ui.header_enabled` | `boolean` | 默认是否在主工作台顶栏显示快捷图标（用户可在 Dock 配置中覆盖，未启用插件强制隐藏） |
| `ui.header_icon` | `string` | 顶栏与通用图标标识（支持 `globe`、`compass`、`terminal`、`cpu`、`folder-kanban`、`blocks`、`layers`、`monitor`、`sparkles`、`bot`、`database`、`wrench`、`panel-right` 等，缺省回退 `nav_icon`） |
| `ui.header_label` | `string` | 顶栏图标 Tooltip / 无障碍标签（缺省回退 `label`） |
| `ui.header_order` | `number` | 顶栏多个插件图标的升序排序权重（数值越小越靠前） |
| `ui.header_action` | `"split_pane" \| "floating" \| "popover" \| "workbench"` | 点击顶栏快捷图标时打开的目标载体（缺省按 `surface` 自动推断） |
| `ui.split_pane_enabled` | `boolean` | 是否允许在右侧通用分栏 `PluginSplitPaneHost` 中挂载（未启用插件强制禁用） |
| `ui.split_pane_title` | `string` | 右侧分栏顶部工具栏标题（缺省回退 `header_label` / `nav_label` / `label`） |
| `ui.split_pane_default_width` | `number` | 右侧分栏默认宽度参考值（像素，如 `540`） |
| `ui.bubble_enabled` | `boolean` | 默认是否显示右下角三态悬浮球（建议默认 `false`，避免遮挡视野） |
| `ui.workbench_enabled` | `boolean` | 显式控制是否挂载为左侧一级导航工作台（省略时默认取 `ui.surface.includes("workbench")`） |
| `ui.nav_label` | `string` | 挂载为左侧一级工作台时的侧栏短名称（缺省回退 `label` / `tool_id`） |
| `ui.nav_icon` | `string` | 侧栏图标标识（如 `"folder-kanban"`、`"cpu"`、`"blocks"` 等） |
| `ui.nav_after` | `"inbox" \| "studio" \| "programs" \| "history" \| "bots" \| "plugins" \| "memory"` | 在左侧一级导航中锚定插入到哪个内置入口之后（默认 `"programs"`） |
| `ui.nav_order` | `number` | 同锚点下多个工作台插件的升序排序权重（数值越小越靠前） |
| `ui.tool_prefixes` | `string[]` | 大小写不敏感子串匹配：当 AI 发起的 MCP 工具名命中任一前缀时，在对话流中关联该插件的内联小窗入口 |
| `ui.default_width` / `default_height` | `number` | 独立悬浮窗默认宽高（像素，默认 `920 × 620`），拖拽后自动记忆 |

---

## 4. Tier 1：Stdio MCP 工具插件

### 4.1 两种接入方式

1. **通过桌面端 / Web UI（推荐用于纯 MCP 工具）**：进入「引擎与插件 → MCP 服务 → 添加 MCP」，填写 `name`、`command`、`args`、`env`，立即落盘至 `registry/mcp_servers.json` 并在下次新建/重连 ACP 会话时自动注入。
2. **通过 `registry/tools.json` + `registry/local.overrides.json`（推荐用于带 UI 或需要分发的插件）**：在 `tools.<tool_id>.mcp` 中声明 `command` / `args` / `env`。

### 4.2 MCP 服务端契约建议

- 严格遵守 **MCP Stdio 协议**：`stdout` 仅输出 JSON-RPC 帧，所有调试日志一律写 `stderr`。
- **工具命名建议带统一前缀**（如 `myplugin_query`、`myplugin_run`），并在 `ui.tool_prefixes` 中填入 `["myplugin_"]`，即可自动联动对话内联 UI 卡片。
- 若同时希望被**确定性工作流 DAG**（`mcp_call` 节点）在无 LLM 环境下调用：
  - 提供一个 HTTP `endpoint`，接受 `POST` JSON `{"action": "<action>", "args": {...}}` 并返回 JSON 对象；
  - 节点可选配置 `mock_result`（离线回放/测试）、`on_unavailable: "wait_ai"`（服务不在线时自动切入 AI 诊断）或 `required: true`（不可达则失败）。

---

## 5. Tier 2：本地 Web UI 与 HTTP 代理插件

### 5.1 三大宿主 UI 载体

只要插件配置了 `enabled: true` 以及本地 `web_url`（或非空 `ui.surface`），无需修改宿主一行代码，自动获得：

1. **输入框下方 Dock（`PluginDockBar`）**：点击胶囊弹出 `290px` 高度 Popover 迷你控制台，支持一键「钉入当前对话」「开启三态悬浮球」「弹出独立悬浮窗」。
2. **独立可拖拽悬浮窗 + 三态悬浮球（`FloatingWindowHost` / `PluginFloatingOrbs`）**：
   - 支持拖拽、缩放、最大化、最小化到底部栏、记忆窗口坐标与尺寸；
   - `iframe` 模式自带 `50%–200%` 缩放、刷新与外部浏览器打开按钮；
   - 可一键收起为右下角三态悬浮球。
3. **对话内联小窗（`inline`）**：AI 工具调用名命中 `ui.tool_prefixes` 或用户手动钉选后，直接嵌入当前对话消息区（`320px` 高，支持折叠/展开）。

### 5.2 反向代理与探活契约

- **同源反向代理**：
  - 路由：`ANY /api/plugins/{tool_id}/proxy` 与 `ANY /api/plugins/{tool_id}/proxy/{*subpath}`
  - 转发目标：优先取 `web_url`，无则取 `api_url`（剥离末尾 `/api`）。
  - **强安全限制**：`base_url` 必须满足 `is_loopback_upstream`——仅允许 `http://127.0.0.1:<port>`、`http://localhost:<port>`、`http://[::1]:<port>`（不能带 `/path`，不能是 `https://` 或非回环地址）。
  - 鉴权：若宿主开启访问令牌，请求宿主 `/api/plugins/*` 需携带 `Authorization: Bearer <token>` 或 `?token=<token>`（宿主内嵌 iframe/fetch 通过 `appendAuthToken` 自动处理）。
- **健康探活（`GET /api/plugins?probe=true`）**：
  - 探测目标：优先 `GET {api_url}/health`，无 `api_url` 时 `GET {web_url}`。
  - 超时：`900ms`（整项探活上限 `4s`，成功结果缓存 `20s`）。
  - 判定：HTTP 状态码 `< 500` → `ONLINE`；`>= 500` → `DEGRADED`；超时或连接拒绝 → `OFFLINE`。
  - 建议在你的 Web 服务中提供轻量的 `GET /api/health`，返回 `200 OK` 与 `{"ok": true}`，响应时间 `< 50ms`。
- **允许被宿主嵌入 `iframe`**：你的本地 Web 服务**不要**返回 `X-Frame-Options: DENY` 或禁止 `frame-ancestors` 的 CSP 策略。

---

## 6. Tier 3：无端口按需桥接插件（`bridge_script`）

适合无需独立 Web 服务器、**无状态或状态可落盘重建**（如文件解析、图形渲染、本地计算）的轻量本地工具。若插件需要长期持有串口/硬件句柄、WebSocket 长连接或不可丢失的纯内存态，请选用 **Tier 2 独立常驻本地服务**（见第 9 节）。

### 6.1 宿主执行模型（`PluginBridgePool`）

- 宿主调用路由：`POST /api/plugins/{tool_id}/bridge` 或 `POST /api/plugins/{tool_id}/dsh/op`（请求体必须为 JSON Object）。
- 宿主按 `tool_id` 惰性拉起**唯一托管子进程**：`python <bridge_script> --serve`（Windows 自动附加 `CREATE_NO_WINDOW`，不弹黑框）。
- 并发请求按 `tool_id` 串行排队，单次调用超时 **25 秒**；若子进程意外退出/EOF，宿主自动清理并透明重启重试 **1 次**。
- **空闲自动回收与透明拉起**：为控制整机常驻内存，宿主后台生命周期回收器每 **60 秒**巡检一次——正在执行调用的 Worker（持锁中）**绝不会被中断**；连续闲置超过 **10 分钟**（或在性能调试面板主动触发「压缩内存」`POST /api/diagnostics/trim` 时闲置超过 **3 分钟**）的子进程会被自动结束，并在**下次请求到来时自动重新拉起**；宿主优雅退出时也会自动清理全部 Worker。
- **严禁污染 `stdout`**：`stderr` 会被宿主丢弃，`stdout` 必须且只能输出**单行紧凑 JSON + `\n` + 立即 `flush()`**。

### 6.2 探活协议（必备 `ping` 动作）

宿主健康探活（3 秒超时）和 `GET /api/plugins/{tool_id}/dsh/config` 会发送：

```json
{"action": "ping"}
```

脚本必须返回（至少含 `ok: true` 和 `engine`）：

```json
{"ok": true, "engine": "1.0.0", "python": "3.11.9", "pillow": false}
```

### 6.3 最小可运行 `bridge.py` 模板

```python
#!/usr/bin/env python3
"""Minimal Orlo bridge_script (--serve JSONL worker)."""
import json
import sys


def handle(req: dict) -> dict:
    action = req.get("action", "")
    if action == "ping":
        return {
            "ok": True,
            "engine": "1.0.0",
            "python": sys.version.split()[0],
            "pillow": False,
        }
    if action == "echo":
        return {"ok": True, "echo": req.get("text", "")}
    return {"ok": False, "error": f"Unknown action: {action}"}


def main() -> None:
    if "--serve" not in sys.argv:
        # Optional single-shot CLI mode for local debugging
        raw = sys.stdin.read().strip() or "{}"
        print(json.dumps(handle(json.loads(raw)), ensure_ascii=False), flush=True)
        return

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                resp = {"ok": False, "error": "Request must be a JSON object"}
            else:
                resp = handle(req)
        except Exception as exc:
            resp = {"ok": False, "error": str(exc)}
        # Strictly 1 line of JSON per response + immediate flush
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
```

---

## 7. Tier 4：原生嵌入式前端模块（DSH 兼容 `client.js`）

通过 `DshPluginHost`，你可以用**同一份 `client.js` 构建产物**同时运行在 **Orlo** 和 **DSH（DeepSeek Harness）** 的悬浮窗/工作区中，获得零 `iframe` 开销的原生渲染体验。

### 7.1 文件发现与加载优先级

`resolve_plugin_client_script` 按以下顺序定位前端包：
1. `tools.<tool_id>.client_script`
2. `tools.<tool_id>.ui.client_script`
3. 若配置了 `bridge_script`，自动探测其同目录 `<bridge_dir>/client.js` 或父目录 `<bridge_dir>/../client.js`

宿主通过 `GET /api/plugins/{tool_id}/client.js`（`Cache-Control: no-store`）下发模块。只要 `has_client_bundle === true`，点击悬浮窗即默认以原生模式挂载；若同时配置了 `web_url`，顶部工具栏还会自动显示「原生 / 网页」切换开关。

### 7.2 模块加载与 `ctx` 运行时契约

宿主使用作用域沙箱 `new Function("window", "fetch", source)` 执行 `client.js`：

1. **模块注册**：必须调用 `window.__ModuleLoader__.load({ id, factory })`。
2. **共享依赖**：`factory(require)` **仅暴露 `require("react")`**（宿主当前 React 实例）。
   - **构建要点**：使用 esbuild / Vite / Rollup 打包时，**必须将 `react` 标记为 external** 并改写为 `require("react")`，绝对不要打入第二份 React（否则触发 Hooks 上下文异常）。
3. **入口导出**：`factory` 返回 `{ apply(ctx) }`，并在 `apply(ctx)` 中注册 `name: "main"` 面板槽位：

| `ctx` 接口 | 签名与用途 |
| :--- | :--- |
| `ctx.slots.register(meta, Component)` | 注册渲染槽位。标准主入口为 `meta.name === "main"`；支持声明式右侧分栏的插件可额外注册 `meta.name === "split_pane"`（`DshPluginHost` 在分栏中优先渲染 `"split_pane"`，未注册时自动回退 `"main"`）；可选 `meta.inject?: () => Record<string, any>` 向组件注入初始 props |
| `ctx.slots.inject(name, fn)` | 执行副作用并在模块卸载/重载时调用其返回的清理函数 |
| `ctx.effect(fn)` | 注册卸载清理回调（如定时器、事件监听） |
| `ctx.locale` | `{ getLocale(), register(ns, { zh, en }), bind(ns) }`，内置 `{param}` 占位符插值 |
| `ctx.get("uiWorkspace")` | 返回 `{ pickDirectory(): Promise<string \| null> }`，调用宿主原生文件夹选择弹窗 |
| `ctx.get("workbench")` | 返回受控宿主工作台 SDK（只读状态订阅 + 安全导航/项目/Git API + `appendComposerContext(chip)` 将浏览器点选元素/代码片段安全注入对话输入框，**严禁且不可绕过 `WAITING_HUMAN`（L2）或 `PrivacyGate`**），详见下方说明 |
| `ctx.get("splitPane")` | 返回受控右侧分栏 SDK（仅作用域限于当前 `pluginId`）：`isActive()`、`open(params?)`、`close()`、`toggle(params?)`、`getLaunchParams()`、`getLayoutMode()`、`setLayoutMode(mode)`、`requestMinWidth(minLogicalPx)`（在保留聊天列最小宽度前提下平滑拉宽分栏）、`getHostState()`（`{ aiTurning, overlayOccluded, layoutMode, closing }`）、`subscribe(listener)`、`setHeaderBadge(badge)` |
| `ctx.get("embeddedWebview")` | 返回桌面端 Tauri v2 原生嵌入式子 WebView2 浏览器 SDK（严格按当前 `pluginId` 作用域调用，且要求清单声明 `"embedded_webview": { "enabled": true }`；`capabilities/default.json` 严格限定 `"webviews": ["main"]`，子视图零 Tauri IPC 权限泄漏；Web 模式下安全降级返回 `supported: false`）：`isSupported()`、`status()`、`openTab({ space?, url?, rect?, activate? })`、`switchTab(tabId)`、`closeTab(tabId)`、`switchSpace(space, { url?, rect? })`、`navigate(url, tabId?)`、`history("back" \| "forward" \| "reload", tabId?)`、`syncBounds(rect \| null, visible)`、`setLocked(locked)`、`hideAll()`、`snapshot({ tabId?, maxChars? })`、`act(req)`、`eval(script, tabId?)`、`console({ tabId?, clear? })`、`screenshot(tabId?)`、`setPicker(active, tabId?)`、`pollPicked(tabId?)`、`openDevtools(tabId?)`、`subscribe(listener)`（订阅 `wf:embedded-webview-event`） |
| `ctx.get("nativeWindowDock")` | 返回桌面端原生外部窗口贴合 SDK（严格按当前 `pluginId` 作用域调用 Tauri `native_window_dock_*` 命令，前端禁止传入任意可执行文件路径；Web 模式下安全降级返回 `supported: false`）：`isSupported()`、`probe()`、`attach(rect, { launchIfNeeded?, locked? })`（`rect` 支持 `viewportWidth`/`viewportHeight`，缺省自动取 `window.innerWidth/innerHeight`）、`sync(rect \| null, visible)`、`setLocked(locked)`、`detach(restoreFocus?, hideTarget?)`（亦支持对象参数 `detach({ restoreFocus?, hideTarget? })`：`hideTarget: true` 时立即隐藏并驻留目标窗口以实现收起零残影与 `<10ms` 秒开复用；`hideTarget: false` 时将其弹出为可见独立桌面窗口）、`ensureHostFit(extraWidthLogical, viewportWidth?)`（按当前显示器工作区平滑扩展宿主窗口宽度以容纳目标应用的最小宽度，并在 `detach` 时自动恢复宿主原尺寸） |

#### `native_dock` 声明式外部窗口贴合契约（桌面端 Tauri）

当插件需要将本机外部 GUI 窗口（如协同浏览器、逻辑分析仪、示波器客户端等）以 60/120Hz 原生帧率贴合到右侧分栏，或启用 OS 级输入锁定（`EnableWindow(hwnd, FALSE)`）时，只需在 `tools.<plugin_id>.native_dock` 中声明目标进程与窗口规则，**严禁在宿主 Rust 或前端代码中硬编码具体应用名**：

```json
"native_dock": {
  "exe_names": ["app.exe"],
  "window_classes": ["Chrome_WidgetWin_1"],
  "env_exe_vars": ["MY_APP_EXE"],
  "env_cli_vars": ["MY_APP_CLI"],
  "exe_path": null,
  "cli_path": null,
  "search_subpaths": ["Vendor/MyApp/Application/app.exe"],
  "cli_subpaths": ["Vendor/MyApp/Application/Current/app-cli.exe"],
  "cli_versioned_parent": "Vendor/MyApp/Application",
  "cli_exe_name": "app-cli.exe",
  "launch_args": ["--new-window"]
}
```

安全与生命周期保障：
- 所有 Tauri 命令（`native_window_dock_probe` / `attach` / `sync` / `set_locked` / `detach` / `ensure_host_fit`）仅接受 `plugin_id`（`attach`/`sync` 可选传 `viewportWidth`/`viewportHeight` 以便宿主按 `GetClientRect(owner)` 精确消除 DPI 与 WebView 缩放误差），宿主从 `load_tools_merged(&data_dir)` 加载并校验 `enabled == true`、`exe_names` 为纯文件名、`search_subpaths`/`cli_subpaths`/`cli_versioned_parent` 为无 `..` 的安全相对路径、`launch_args` 最多 16 项且单条 `<= 256` 字符无控制字符（直接传 `Command::args`，零 Shell 拼接），并拒绝 `orlo-runtime` 或未启用插件。
- 状态返回体 `NativeWindowDockStatus` 包含 `{ plugin_id, supported, installed, exe_found, cli_found, running, docked, visible, locked, hwnd, dock_mode, clamped, min_width, min_height }`（不向前端暴露多余本机用户绝对路径；`dock_mode` 为 `"inside"` 或 `"side_snap"`，`min_width`/`min_height` 为目标窗口逻辑最小尺寸）；`native_window_dock_ensure_host_fit` 仅允许当前处于贴合激活态的已启用插件调用，将 `extra_width_logical` 限幅在 `[0, 1600]` 并在显示器工作区 `[work_left, work_right]` 内无溢出扩展宿主窗口（必要时左移对齐右边界），返回 `{ expanded, added_width_logical, work_area_capped }`，首次扩展前自动记录宿主原始外框并在正常 `detach` / 切换插件时平滑恢复（应用销毁或退出时不调整窗口尺寸）。
- 通过非阻塞 `SendMessageTimeoutW(WM_GETMINMAXINFO)` 对所有匹配候选窗口打分（优先选择能放入当前槽位的可见/最小化窗口；若既有窗口均偏宽且配置了 `launch_args`，则拉起新窗口并识别新出现的 HWND）；附带 `SetWindowPos` 后 DWM 扩展边框 0px 纠偏、220ms/550ms 启动稳定复同步，以及极窄分栏下的左右磁吸并排（`side_snap`）平滑降级；收起分栏调用 `detach(false, true)` 会立即执行 `SW_HIDE` 驻留（保留标签页/登录态与 MCP 自动化并支持 `<10ms` 秒开复用，点击「弹出独立窗口」则调用 `detach(true, false)` 恢复可见并置前）；在 `detach`、主窗口销毁（`WindowEvent::Destroyed`）和进程退出（`RunEvent::Exit`）时无条件恢复 `EnableWindow(hwnd, 1)` 与 `GWLP_HWNDPARENT = 0`，并对退出时仍处于隐藏驻留态的窗口按来源清理（宿主拉起者发送 `WM_CLOSE` 优雅退出，用户既有窗口以 `SW_SHOWMINNOACTIVE` 归还任务栏，杜绝隐形孤儿进程）。

参考完整实现：`plugins/ego-browser/plugin.json` 与 `plugins/ego-browser/client.js`。

#### `embedded_webview` 声明式原生子 WebView2 能力与 `orlo_browser_*` MCP 契约

当插件希望在任意宽度（`320px+`）右侧分栏内嵌真实 Edge WebView2 浏览器（无需调整宿主窗口大小、零额外打包体积、支持多 Space 持久 Profile、多标签页、可视化元素点选、控制台/网络报错采集、截图与录制/AI 输入锁定）时，在插件清单中声明：

```json
"embedded_webview": {
  "enabled": true
}
```

安全与架构保障：
- **零 IPC 权限泄漏**：`desktop-tauri/src-tauri/capabilities/default.json` 严格配置 `"webviews": ["main"]`，任何通过 `Window::add_child` 创建的外部站点子视图（`wf_emb_*`）不具备任何 Tauri IPC 能力；所有 URL 经 `validate_browser_url` 白名单校验（仅允许 `http://`、`https://` 与 `about:blank`，拒绝 `file://`、`javascript:`、`data:`、`tauri://`、`edge://`、`chrome://`），并在 `on_navigation` 拦截二次跳转。
- **多 Space 持久化与零外露调试端口**：每个 Space（`[a-zA-Z0-9_-]{1,32}`）独占 `runs/browser_profiles/<space>/` 目录；不启用 `--remote-debugging-port` 或 `--enable-automation`（原生 `navigator.webdriver === false`，不做任何 CAPTCHA 绕过），AI 动作通过进程内 Windows COM `ICoreWebView2::ExecuteScript` 与 `CallDevToolsProtocolMethod`（`Input.dispatchMouseEvent` / `Input.insertText` / `Input.dispatchKeyEvent` / `Page.captureScreenshot`）以真实 `isTrusted: true` 派发。
- **Agent MCP 工具（`orlo_browser_*`）与进程内 HTTP 桥接（`/api/browser/*`）**：
  - 桌面端自动将 `EmbeddedWebviewManager` 注入进程内 `orlo-server` 的 Bearer 鉴权路由 `/api/browser/*`（无桌面端时返回 `503 desktop_browser_unavailable`），供 `wf mcp` 暴露 7 个经过 `PrivacyGate` 脱敏的工具：
    - 只读（`read`，`triage` 模式允许）：`orlo_browser_tabs`（`action=list`）、`orlo_browser_snapshot`（`@e1`/`@e2` 交互元素快照与正文）、`orlo_browser_console`（控制台与失败 `fetch`/`XHR` 日志）、`orlo_browser_screenshot`（保存 PNG 至 `runs/browser_captures/` 并通过 `GET /api/browser/captures/{filename}` 预览）。
    - 交互（`edit`）：`orlo_browser_open`、`orlo_browser_act`（`click`/`double_click`/`hover`/`fill`/`type`/`press`/`select`/`scroll`/`wait_for`/`back`/`forward`/`reload`）。
    - 脚本执行（`execute` + `is_sensitive_text` 隐私扫描）：`orlo_browser_eval`。

#### `ctx.get("workbench")` 宿主工作台 SDK

当 `client.js` 挂载在左侧全屏工作台（`surface` 含 `"workbench"`）或悬浮窗中时，可通过 `const wb = ctx.get("workbench")` 与宿主双向协同：

- `wb.getSnapshot()`：同步读取 `{ theme, style, selectedProjectId, projects, activeThreadId, threads, workflows, runs, bots, acpProviders }`。
- `wb.subscribe(listener)`：订阅工作台/运行态变化及 `data-theme` / `data-style` 主题切换，返回取消订阅函数（模块卸载时宿主亦会自动清理）。
- `wb.selectProject(projectId)` / `wb.pickAndAddProject()`：切换当前工程或调用原生目录选择器添加工程。
- `wb.openThread(sessionId)` / `wb.startNewThread({ projectId?, useWorktree?, providerId? })`：跳转既有会话或在指定工程/Worktree 发起新对话。
- `wb.openWorkflowInStudio(workflowId, mode?)` / `wb.openLaunchWorkflowModal(workflowId)`：在画布打开或弹出运行工作流。
- `wb.navigateToTab(tab)` / `wb.setNavBadge(badge)` / `wb.showToast(text, tone?)`：切换宿主视图、更新侧栏实时徽章、触发宿主提示。
- `wb.api`：受控只读/工程接口集合 `{ listWorktrees, createWorktree, listProjectDiffFiles, listProjectFiles, runQuickAction }`。

参考完整实现：`plugins/project-mode/client.js`（单工程聚焦工作台「项目模式」）。

### 7.3 作用域 `fetch` 与 `/dsh/*` 路由表

在 `client.js` 中，任何对 `/{pluginId}/<subpath>`（同源相对路径）的 `fetch` 调用都会被宿主自动重写为 `/api/plugins/{pluginId}/dsh/<subpath>` 并附带鉴权头：

| 插件内请求路径 | 实际宿主路由 | 宿主行为 |
| :--- | :--- | :--- |
| `GET /{id}/config` | `GET /api/plugins/{id}/dsh/config` | 若未传 `workspace`，宿主自动附加当前激活项目路径；带 `?refresh=1` 会重置 Bridge Worker；自动执行 `ping` 并返回 `{ ok, defaultFolder, workspace, folderOk, python, pythonOk, pillowOk, platform, engine }` |
| `GET / POST /{id}/agent` | `/api/plugins/{id}/dsh/agent` | 读写该插件的 Agent 联动开关 `{ enabled: boolean, linked: true }` |
| `POST /{id}/op` | `POST /api/plugins/{id}/dsh/op` | 直接转发 JSON 体至 `PluginBridgePool`（Tier 3） |
| `ANY /{id}/{*other}` | `/api/plugins/{id}/dsh/{*other}` | **自动回落到回环 HTTP Proxy**（Tier 2）——因此 `client.js` 既可以配 `bridge_script`，也可以配本地 HTTP 后端！ |

### 7.4 最小可运行 `client.js` 模板（零构建即可直接加载）

```js
// plugins/my-plugin/client.js
(function () {
  window.__ModuleLoader__.load({
    id: "my-plugin",
    factory: function (require) {
      const React = require("react");
      const { useEffect, useState } = React;

      return {
        apply(ctx) {
          const t = ctx.locale.bind("my-plugin");
          ctx.locale.register("my-plugin", {
            zh: { title: "示例插件", pickDir: "选择目录", run: "调用 Bridge" },
            en: { title: "Demo Plugin", pickDir: "Pick Folder", run: "Run Bridge" },
          });

          // Inject scoped styles once and clean up on reload
          ctx.effect(() => {
            const style = document.createElement("style");
            style.setAttribute("data-plugin-style", "my-plugin");
            style.textContent = `
              .mp-root {
                --mp-bg: var(--dsw-alias-bg-base, var(--bg-canvas, #ffffff));
                --mp-surface: var(--dsw-alias-bg-layer-1, var(--surface-card, #ffffff));
                --mp-text: var(--dsw-alias-label-primary, var(--text, #18181b));
                --mp-muted: color-mix(in srgb, var(--mp-text) 56%, var(--mp-surface));
                --mp-border: color-mix(in srgb, var(--mp-text) 14%, var(--mp-surface));
                --mp-accent: var(--accent, #2563eb);
                height: 100%;
                display: flex;
                flex-direction: column;
                gap: 12px;
                padding: 14px;
                background: var(--mp-bg);
                color: var(--mp-text);
                box-sizing: border-box;
                font-size: 13px;
              }
              .mp-bar {
                display: flex;
                align-items: center;
                gap: 8px;
                padding: 10px 12px;
                border-radius: var(--radius-card, 10px);
                background: var(--mp-surface);
                border: 1px solid var(--mp-border);
              }
              .mp-btn {
                height: 28px;
                padding: 0 10px;
                border-radius: var(--radius-control, 8px);
                border: 1px solid var(--mp-border);
                background: var(--mp-surface);
                color: var(--mp-text);
                cursor: pointer;
              }
              .mp-btn.primary {
                background: var(--mp-accent);
                border-color: transparent;
                color: #ffffff;
              }
              .mp-pre {
                margin: 0;
                padding: 10px 12px;
                border-radius: var(--radius-card, 10px);
                border: 1px solid var(--mp-border);
                background: color-mix(in srgb, var(--mp-text) 4%, var(--mp-surface));
                color: var(--mp-muted);
                font-family: var(--font-mono, monospace);
                font-size: 12px;
                overflow: auto;
              }
            `;
            document.head.appendChild(style);
            return () => style.remove();
          });

          function MainPanel() {
            const [folder, setFolder] = useState("");
            const [output, setOutput] = useState("Ready");

            useEffect(() => {
              fetch("/my-plugin/config")
                .then((r) => r.json())
                .then((cfg) => {
                  if (cfg.defaultFolder) setFolder(cfg.defaultFolder);
                  setOutput(JSON.stringify(cfg, null, 2));
                })
                .catch((err) => setOutput(String(err)));
            }, []);

            const onPick = async () => {
              const uiWs = ctx.get("uiWorkspace");
              const picked = uiWs ? await uiWs.pickDirectory() : null;
              if (picked) setFolder(picked);
            };

            const onEcho = async () => {
              const resp = await fetch("/my-plugin/op", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "echo", text: folder || "hello" }),
              });
              setOutput(JSON.stringify(await resp.json(), null, 2));
            };

            return React.createElement(
              "div",
              { className: "mp-root" },
              React.createElement(
                "div",
                { className: "mp-bar" },
                React.createElement("strong", null, t("title")),
                React.createElement("span", { style: { flex: 1, opacity: 0.7 } }, folder || "未选择目录"),
                React.createElement("button", { className: "mp-btn", onClick: onPick }, t("pickDir")),
                React.createElement("button", { className: "mp-btn primary", onClick: onEcho }, t("run"))
              ),
              React.createElement("pre", { className: "mp-pre" }, output)
            );
          }

          ctx.slots.register({ name: "main" }, MainPanel);
        },
      };
    },
  });
})();
```

---

## 8. 主题、风格预设与视觉规范

Orlo 内置 **浅色 / 深色双主题**（`data-theme="light" | "dark"`）、**4 套视觉风格预设**（`data-style="apple" | "google" | "soft" | "graphite"`）以及 **自定义主题配色**（背景 / 前景 / 强调色）。

### 8.1 宿主 CSS 变量桥接表（`web/src/styles/tokens.css`）

宿主已自动向 `.ade-dsh-host-surface` 内的插件暴露两套 Token：

| 语义 | Orlo 原生变量 | DSH 兼容桥接变量 |
| :--- | :--- | :--- |
| 画布底色 | `--bg-canvas` | `--dsw-alias-bg-base` |
| 卡片/主面板面 | `--surface-card` / `--bg-card` | `--dsw-alias-bg-layer-1` |
| 次级/抬升面 | `--bg-elevated` / `--surface-rail` | `--dsw-alias-bg-layer-2` / `--dsw-alias-bg-overlay` |
| 主文字 / 次文字 | `--text` / `--text-muted` | `--dsw-alias-label-primary` / `--dsw-alias-label-secondary` |
| 边框 | `--border` / `--border-strong` | `--dsw-alias-border-l1` / `--dsw-alias-border-l2` |
| 品牌强调色 | `--accent` | `--dsw-alias-brand-primary` / `--dsw-alias-link` |
| 语义状态色 | `--emerald` / `--amber` / `--danger` | `--dsw-alias-state-success-primary` / `--dsw-alias-state-warn-primary` / `--dsw-alias-state-error` |
| 风格圆角 | `--radius-card` / `--radius-control` / `--radius-input` / `--radius-chip` | —（建议用 `var(--radius-*, fallback)`） |

### 8.2 必须遵守的样式与交互纪律

1. **禁止硬编码黑白/灰底色值**：使用上述语义变量，并用 `color-mix(in srgb, var(--app-text) <pct>%, var(--app-surface))` 派生次级面板、细边框与弱文字，确保在 Orlo 全部 4 套风格与 DSH 低对比浅色主题下都层次清晰。
2. **自定义样式必须做命名空间隔离**：所有 CSS 类名加插件专属前缀（如 `.mp-*`），并通过 `ctx.effect` 挂载与卸载 `<style>`，防止污染宿主界面。
3. **语义色保持辨识度**：在需要同时兼容 DSH 宿主时，主 CTA 与状态指示灯避免无兜底依赖 `--dsw-alias-brand-primary`（DSH 浅色下可能是纯黑灰）；在 Orlo 下可使用 `var(--accent, #2563eb)`，并注意 Google Material 3 深色模式 `--accent` 为浅蓝 `#a8c7fa`，按钮文字需保证对比度。
4. **避让右下角重叠区域**：悬浮窗右下角有拖拽缩放手柄，DSH 右下角也有悬浮组件，**不要**把核心保存/提交按钮锚定在最右下角。
5. **键盘 `Esc` 友好**：宿主 `FloatingWindowHost` 已忽略 `.ade-dsh-host-surface` 内部的 `Esc`，插件内部弹层可自行响应 `Esc` 关闭而不会误关整个悬浮窗。
6. **禁用态可读性**：禁用状态的次级按钮保持 `opacity >= 0.52` 且带明确边框，避免在白底浅色模式下“隐身”。
7. **不要手写无样式原生 `<select>`**：在深色模式下 Windows/WebView2 原生下拉会弹出刺眼白底列表；请使用自绘下拉或遵循 `color-scheme` 与主题变量。

---

## 9. 宿主资源生命周期、空闲回收与长期服务设计约束

Orlo 后端（`crates/orlo-server/src/lib.rs`）运行一个 **60 秒周期的资源生命周期回收器（Resource Lifecycle Reaper）**，并提供手动触发接口 `POST /api/diagnostics/trim`（性能调试面板 `Ctrl+Shift+P` →「压缩内存」）。插件开发者必须明确区分**“宿主托管的按需子进程”**与**“独立常驻服务”**的生命周期边界：

### 9.1 各类插件与后台服务的回收边界

| 组件 / 插件类型 | 自动回收策略（60s 巡检） | 手动「压缩内存」阈值 | 运行中保护 | 对插件的实际影响 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 2 独立 Web / HTTP 服务与外部 Hub**（如本地常驻 Hub、自建本地端口服务） | **永不回收** | **永不回收** | — | 宿主仅通过回环代理和健康探活访问，**不会关闭或重启**你的常驻进程 |
| **外部客户端连接的 `wf mcp`** | **永不回收** | **永不回收** | — | 属于外部宿主生命周期，不受桌面端回收器影响 |
| **平台守护进程**（`BotScheduler`、定时静默记忆提取、`DbVersionWatcher`、SSE） | **永不回收** | **永不回收** | — | 持续保活；任何 `RUNNING` / `WAITING_HUMAN` / `WAITING_PERMISSION` 工作流均受保护 |
| **Tier 3 `bridge_script` Worker**（`PluginBridgePool`） | 连续无调用 **10 分钟**结束子进程 | 闲置 **3 分钟** | `try_lock` 跳过执行中请求，**绝不中断** | 下次调用自动重新 `spawn`（冷启动约数百 ms）；**纯内存未落盘态会被重置** |
| **Tier 1 Stdio MCP（挂在 ACP 会话下）** | 随父 ACP 会话休眠退出（会话闲置 **15 分钟** + 复用连接池闲置 **10 分钟**） | 会话 **5 分钟** / 连接池 **2 分钟** | 生成回复或等待权限审批期间**绝不回收** | 对话历史保留在 SQLite，下次发消息自动 `resume_session` 重建 ACP 与 stdio MCP；**stdio MCP 自身纯内存态会重置** |
| **Win32 物理工作集裁剪**（`trim_all_processes`） | 发生资源回收时，或静默每 5 分钟 / 启动 10 秒后 / 最小化时 | 立即执行 | 不杀进程、不断连接 | 仅通知 OS 将不活跃物理内存页移出工作集，**不丢失任何内存数据** |

### 9.2 长期有状态插件的推荐架构（避坑指南）

1. **需要长期保持硬件句柄、串口、TCP/WebSocket 长连接或内存数据库**：
   - **必须**采用 **Tier 2 独立本地服务 / Hub**（可配合 Tier 1 Stdio MCP 作为薄代理连接该 Hub：硬件或长连接由独立 Hub 进程持有，即使 ACP/stdio MCP 闲置重启也不会中断连接）。
   - **不要**把长期硬件句柄或不可丢的内存状态放在 Tier 3 `bridge_script` 或无独立后端的 Tier 1 Stdio MCP 进程内部。
2. **使用 Tier 3 `bridge_script` 时的设计要求**：
   - 将 Worker 视为**可随时被安全重启的短周期执行器**：所有用户编辑产物、项目索引或关键状态应及时落盘（或由前端 `client.js` 持有），重启后首次请求无需额外握手即可幂等恢复。
   - 若调用 `GET /{id}/config?refresh=1`，宿主也会主动重建 Worker，插件逻辑需自然兼容此行为。
3. **使用 Tier 1 Stdio MCP 时的设计要求**：
   - 保证工具调用幂等，不假设单次 Stdio 进程在整个桌面端生命周期内永不退出；若需跨回合持久状态，请落盘至插件自己的数据目录或交由独立本地服务维护。

---

## 10. 调试、测试与发布验收清单

### 10.1 隔离调试（严禁污染真实聊天记录）

开发与回归测试务必使用 `--test-mode` 启动独立沙箱实例：

```powershell
wf serve --test-mode --host 127.0.0.1 --port 8766
```

然后可直接使用 API 验证插件注册、探活与桥接：

```powershell
# 1. 查看插件状态与探活延迟
Invoke-RestMethod "http://127.0.0.1:8766/api/plugins?probe=true"

# 2. 验证 Bridge 脚本（Tier 3）
Invoke-RestMethod -Method Post "http://127.0.0.1:8766/api/plugins/my-plugin/bridge" `
  -ContentType "application/json" -Body '{"action":"ping"}'

# 3. 验证 client.js 下发（Tier 4）
Invoke-WebRequest "http://127.0.0.1:8766/api/plugins/my-plugin/client.js"
```

### 10.2 上线前必查 Checklist

- [ ] **脱敏合规**：`registry/tools.json` 不含任何真实密钥、私网 IP 或个人绝对路径，默认 `enabled: false`；本机启用项写在 `registry/local.overrides.json`。
- [ ] **SSRF 与代理校验**：`web_url` 为纯回环 origin（无路径、无 HTTPS），`/api/plugins/{id}/proxy/*` 返回预期状态，非回环地址会被拒绝。
- [ ] **探活健康**：`/api/plugins?probe=true` 稳定返回 `ONLINE`，延迟 `< 900ms`（Bridge `< 3s`）。
- [ ] **三表面体验**：验证 Dock Popover（`290px` 矮高度）、对话内联卡片（`tool_prefixes` 命中）、独立悬浮窗（缩放/拖拽/收起为悬浮球）均无裁切、无横向溢出。
- [ ] **`client.js` 纯净度（Tier 4）**：未重复打包 React；卸载重试（「重新加载」）无内存或 `<style>` 泄漏；`DshErrorBoundary` 异常可恢复。
- [ ] **Bridge 健壮性（Tier 3）**：`stdout` 严格单行 JSON + `flush()`；任意非法入参返回 `{"ok": false, "error": "..."}` 而非崩溃；连续调用与重启后恢复正常。
- [ ] **生命周期与重启恢复（Tier 1 / Tier 3）**：在性能调试面板点击「压缩内存」或触发 `?refresh=1` 重建 Worker 后，插件无数据丢失且下次调用可自动拉起恢复；需要长期保持硬件连接或常驻状态的插件已拆为独立 Tier 2 服务/Hub。
- [ ] **全主题覆盖**：分别在 **Light / Dark** × **Apple / Google Material 3 / Graphite** × **自定义背景色** 下实测无白底闪烁、无文字撞色、无按钮隐身（若需兼容 DSH，额外模拟 `--dsw-alias-border-l1: rgba(0,0,0,0.04)` 校验）。
- [ ] **核心回归**：若改动了仓库内代码，运行 `cargo test --workspace` 与 `npm --prefix web run build` 确保全绿。
