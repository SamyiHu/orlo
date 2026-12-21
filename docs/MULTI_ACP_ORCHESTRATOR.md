# Orlo 多 ACP 组合调用与模型编排器设计规格书（Multi-ACP Orchestrator）

## 1. 设计目标与问题定义

当前 Orlo 已具备两项关键基础设施：
- **底层连接池与动态配置**：`SupervisorManager` 已支持同时维护多个 ACP 引擎（`agy-acp`、`dsh-acp`、`opencode`、`mock-acp`）的常驻连接池，并通过 `set_config_option` 动态切换 `model`、`mode`、推理档位。
- **工作流级混编**：`GraphIR` 节点可各自绑定不同 `provider_id`，但在**持久日常对话（Thread）**中，主引擎尚无法直接委派子任务给其他 ACP 引擎，也缺少统一的「模型编排器」来按角色/模式自动路由。

本设计补齐**持久对话内的多 ACP 协同闭环**：让主控 ACP（如 `agy-acp`）能够在不中断当前持久会话的前提下，按需委派给专员 ACP（如 `dsh-acp` / `opencode`），支持显式指定模型、推理档位、权限模式，并提供可切换的编排预设与可视化子轨迹。

---

## 2. 核心架构（三层解耦）

```
[DailyWorkbench 前端]
  ├── 对话栏「编排模式」切换（单引擎 / 主从委派 / 写审分离 / 角色路由）
  └── TurnTraceGroup 嵌套子 Agent 折叠轨迹卡（模型 / 耗时 / 改动文件 / 输出）
          │
          ▼ (REST + SSE)
[Orchestrator & Delegation Router — runtime/orchestrator.py]
  ├── 加载 registry/orchestrator_profiles.json 编排预设与角色映射
  ├── 递归深度锁 (depth <= 2) + 防循环调用 + narrow_only 权限收敛
  └── 复用 SupervisorManager 连接池（零重复冷启动）
          │
          ▼ (MCP 工具面 — runtime/mcp_server.py)
[主控 ACP (e.g. agy-acp)] ──(orlo_acp_delegate / orlo_acp_fanout)──▶ [专员 ACP (e.g. dsh-acp / opencode)]
```

---

## 3. MCP 跨 ACP 委派协议

在 `runtime/mcp_server.py` 新增 3 个工具，通过本地环回 HTTP（`127.0.0.1:<port>/api/orchestrator/*`）直接调用运行中主进程的 `SupervisorManager` 连接池，避免 MCP 子进程重复拉起孤立 ACP 进程：

### 3.1 `orlo_acp_catalog()`
返回当前所有就绪 ACP 引擎的能力目录，供主 Agent 动态决策：
```json
{
  "providers": [
    {
      "provider_id": "dsh-acp",
      "status": "ready",
      "models": ["DeepSeek-V4.1-Flash", "DeepSeek-R1"],
      "modes": ["triage", "dev"],
      "efforts": ["default", "high", "max"]
    }
  ],
  "active_profile": "lead_worker_agy_dsh",
  "roles": {
    "planner": { "provider_id": "agy-acp", "model": "Gemini 4 Neon", "mode": "triage" },
    "coder": { "provider_id": "dsh-acp", "model": "DeepSeek-V4.1-Flash", "mode": "dev" },
    "reviewer": { "provider_id": "agy-acp", "model": "Gemini 4 Neon", "mode": "triage" }
  }
}
```

### 3.2 `orlo_acp_delegate(...)`
单次跨 ACP 委派调用：
- **入参**：
  - `role`（可选，如 `"coder" | "reviewer" | "researcher"`，命中编排预设则自动展开为 `provider_id + model + effort + mode`）
  - `provider_id`（可选，显式覆盖目标引擎，如 `"dsh-acp"`）
  - `prompt`（必填，清晰的自包含子任务说明）
  - `model` / `effort` / `supervision_mode`（可选，拉起后自动通过 `set_config_option` 生效）
  - `permission_policy`（可选，受 `narrow_only` 约束，不得高于父会话）
  - `inherit_memory`（默认 `true`，注入同一 `project_id` 的本地记忆块）
  - `timeout_sec`（默认 `180`，上限 `600`）
- **返回**：
  - `sub_session_id`、`provider_id`、`model_used`、`duration_ms`、`status`、`reply_text`、`modified_files`、`error`

### 3.3 `orlo_acp_fanout(tasks[], max_concurrency=3)`
主 Agent 一次并发派发多个异构子任务（例如 `dsh-acp` 扫描头文件 + `opencode` 生成测试，或双模型并行审阅），汇总结果数组返回给主 Agent 统一裁决。

---

## 4. 模型编排器与预设配置（`registry/orchestrator_profiles.json`）

```json
{
  "default_profile": "single",
  "profiles": [
    {
      "id": "single",
      "name": "单引擎直连",
      "mode": "single",
      "description": "不启用自动委派，完全由当前选中的 ACP 引擎独立完成"
    },
    {
      "id": "lead_worker_agy_dsh",
      "name": "主从委派（AGY 规划 + DSH 执行）",
      "mode": "lead_worker",
      "lead": { "provider_id": "agy-acp", "supervision_mode": "dev" },
      "roles": {
        "coder": { "provider_id": "dsh-acp", "model": "DeepSeek-V4.1-Flash", "effort": "high", "supervision_mode": "dev" },
        "researcher": { "provider_id": "dsh-acp", "model": "DeepSeek-V4.1-Flash", "supervision_mode": "triage" },
        "reviewer": { "provider_id": "agy-acp", "supervision_mode": "triage" }
      },
      "system_instruction": "你作为主控编排器负责任务拆解、接口把关与最终汇总；批量代码检索、局部改动与中文文档可通过 orlo_acp_delegate(role='coder'|'researcher') 委派给 dsh-acp 执行。"
    },
    {
      "id": "builder_reviewer",
      "name": "写审分离（编码 + 独立只读审阅）",
      "mode": "builder_reviewer",
      "roles": {
        "coder": { "provider_id": "dsh-acp", "supervision_mode": "dev" },
        "reviewer": { "provider_id": "agy-acp", "supervision_mode": "triage" }
      },
      "auto_review_on_diff": true
    }
  ]
}
```

---

## 5. 安全边界与防失控机制

1. **递归深度锁（`delegation_depth`）**：根会话 `depth = 0`，子委派 `depth = 1`，默认最大 `max_depth = 2`；超过直接拒绝并返回结构化错误。
2. **防循环检测（`call_chain`）**：记录 `[root_provider, child_provider, ...]`，默认禁止无意义自环或 A → B → A 死循环。
3. **权限单调收敛（`narrow_only`）**：
   - `triage`（只读）父会话不能委派 `dev`（可写）子会话；
   - 子会话的 `permission_policy` 严格不高于父会话；
   - 子会话触发 L2 高危审批时，通过父会话 SSE 冒泡至主对话底部的权限审批坞，由操作员统一放行或拒绝。
4. **预算与超时护栏**：单轮对话默认最多 `max_delegations_per_turn = 6`，子调用支持随时随主会话取消（Abort 级联终止）。

---

## 6. 分阶段实施路线（供并行推进）

- **Phase 1（后端委派核心）**：新增 `runtime/orchestrator.py` + `registry/orchestrator_profiles.json` + `/api/orchestrator/*` 路由 + `orlo_acp_catalog / orlo_acp_delegate / orlo_acp_fanout` MCP 工具。
- **Phase 2（对话轨迹与编排模式 UI）**：`DailyWorkbench` 底部栏新增「编排预设」选择器；`TurnTraceGroup` 渲染嵌套的子 ACP 委派卡片（显示目标引擎、模型、模式、耗时、折叠输出）。
- **Phase 3（设置页编排器编辑器）**：在「引擎与插件 / 设置」中提供可视化角色路由表，支持为 `planner / coder / reviewer / researcher` 自由绑定任意本机 ACP 引擎与模型。
