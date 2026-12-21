# Bot Swarm & Recursive Canvas Architecture Specification

> 状态：Implemented v1 (Core IR + ToolPack + Swarm Engine + Live Control API + Canvas UI)  
> 适用仓库：`workflow` (`Orlo`)

## 1. 目标与边界

将现有的「画布外四段式哨兵 Bot」（`runtime/bots.py`）升级为**画布一等公民**，同时兼容原有确定性工作流（`hybrid` 混合画布）与全 Bot 编排（`bot_swarm` 全 Bot 画布），满足五大核心诉求：

1. **Bot 作为画布的一部分**：新增 `bot_unit` 节点与 `handoff` / `spawn` 边，可与 `script` / `mcp_tool` / `gate` / `condition` 混排。
2. **全 Bot 画布（`bot_swarm`）**：允许整张画布完全由 Bot 节点与 Bot 类型分组构成，不强制要求 `input` 节点。
3. **Bot 递归与自蔓延**：
   - **递归（`recurse`）**：同构分治或迭代精化，调用自身蓝图（`depth + 1`），支持 Base Case 与 `reduce` 聚合策略。
   - **自蔓延（`spawn`）**：发现新分支/目标后动态派生同型或异型子 Bot，受 `dedup_key` 幂等键、深度/扇出上限、配额切片保护。
4. **封装工具与四级继承**：引入 `ToolPack`（持久化于 `registry/tool_packs.json`），支持 MCP 工具组、Skill、Python Adapter 及 Workflow-as-a-Tool；按 `Canvas Default → BotGroup → Parent Bot → Child Bot` 四级解析，默认 `narrow_only` 单调缩权。
5. **按 Bot 类型分组与外部强可控**：引入 `BotGroupDef` 分组容器（`scout` / `planner` / `worker` / `critic` / `operator` / `custom`）及 Live Control Plane（`pause` / `resume` / `steer` / `quarantine` / `prune_subtree` / `hot_policy`）。

## 2. 核心数据契约

### 2.1 GraphIR v2 扩展（`runtime/ir/schema.py` & `web/src/types.ts`）

- `NodeKind` 新增：`"bot_unit"`
- `EdgeKind` 新增：`"handoff"`（任务移交）、`"spawn"`（动态蔓延连线，运行时投影）
- `GraphIR` 顶层新增：
  - `canvas_mode: "hybrid" | "bot_swarm"`（默认 `"hybrid"`）
  - `default_tool_packs: list[str]`（画布级默认工具包 ID）
  - `groups: list[BotGroupDef]`（Bot 类型分组列表）
  - `default_control_envelope: BotControlEnvelope`（画布级护栏）

### 2.2 Bot 类型与分组契约（`BotGroupDef`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 分组唯一标识 |
| `name` | `string` | 显示名称 |
| `bot_type` | `scout \| planner \| worker \| critic \| operator \| custom` | 分组类型，决定默认视觉色标与护栏模板 |
| `member_node_ids` | `string[]` | 静态归属节点 ID |
| `allow_dynamic_members` | `boolean` | 组内 Bot 蔓延出的子 Bot 是否自动归入该组 |
| `collapsed` | `boolean` | 是否折叠 |
| `shared_tool_packs` | `string[]` | 组级封装工具包 ID |
| `shared_context_namespace` | `string` | 组内 Blackboard 共享命名空间 |
| `group_policy` | `BotControlEnvelope` | 组级并发/深度/扇出/预算/自治档位 |
| `ui_bounds` | `{ x, y, width, height }` | 画布分组框位置与尺寸 |

### 2.3 工具封装与四级继承（`runtime/tool_packs.py` & `registry/tool_packs.json`）

- `ToolPack`:
  - `id`, `name`, `description`, `version`, `risk` (`L0` / `L1` / `L2`)
  - `mcp_tools`: `list[{ server_id, tool_names }]`
  - `skills`: `list[str]`
  - `workflows`: `list[str]`（Workflow-as-a-Tool）
  - `pinned_params`: `dict[str, Any]`（锁定参数，防子 Bot 越界）
  - `rate_limit_per_min`: `int`
- 继承模式（`inheritance_mode`）：
  - `narrow_only`（默认）：子级仅保留或删减父级/组级有效工具集，**严禁越权新增 L1/L2 工具**
  - `inherit_all`：完整继承父级与组级有效工具集
  - `explicit_overlay`：允许通过 `add_packs` / `deny_tools` 覆写

## 3. 自蔓延与递归引擎（`runtime/bot_swarm.py`）

### 3.1 血缘信封（`SpawnEnvelope`）

- `root_run_id`
- `instance_id`
- `parent_instance_id`
- `group_id`
- `blueprint_id`
- `bot_type`
- `lineage_path`: 完整祖先 `instance_id` 链，用于 $O(1)$ 环路检测
- `depth`: 当前深度（种子为 0）
- `generation`: 蔓延代数
- `dedup_key`: 幂等去重键（同一父域内不重复派发）
- `budget_slice`: `{ max_steps, max_tokens, wall_clock_sec }`
- `status`: `queued | running | paused | quarantined | succeeded | failed | pruned | blocked`

### 3.2 五项硬熔断校验

每次受理 `spawn` / `recurse` 前强制校验：
1. `depth < policy.max_depth`
2. `parent_children < policy.max_fanout`
3. `group_active < group_policy.max_concurrency`
4. `total_instances < run_max_instances`
5. `dedup_key` 未命中已有活跃或已完成实例（防雪崩/重复派工）

若父实例被标记为 `quarantined` 或 `paused` 或 `pruned`，立即拒绝新的 `spawn` / `recurse` 请求。

## 4. 外部控制面（REST API）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/tool-packs` | 列出所有工具封装包 |
| `POST /api/tool-packs` | 新建工具封装包 |
| `PATCH /api/tool-packs/{pack_id}` | 更新工具封装包 |
| `DELETE /api/tool-packs/{pack_id}` | 删除工具封装包 |
| `POST /api/tool-packs/resolve` | 预览四级继承后的有效工具集 |
| `GET /api/swarm/runs/{run_id}` | 获取某次 Run 的 Bot 实例树、分组状态与 Blackboard |
| `POST /api/swarm/runs/{run_id}/spawn` | 外部主动触发 `spawn` 或 `recurse`（可指定父实例与工具缩权） |
| `POST /api/swarm/runs/{run_id}/control` | 对 `instance` / `group` / `subtree` 执行 `pause` / `resume` / `quarantine` / `unquarantine` / `prune` / `steer` / `hot_policy` |

## 5. 画布 UI 扩展

- **`types.ts`**：同步 `bot_unit`、`handoff`、`spawn`、`BotArchetype`、`BotGroupDef`、`BotControlEnvelope`、`ToolPack`、`BotInstanceRecord`。
- **`WorkflowNodeCard.tsx`**：支持 `bot_unit` 节点卡片（显示 Bot 类型色标、自治档位、工具继承模式角标）。
- **`StudioCanvas.tsx`**：支持 `bot_unit` 节点注册与渲染，并在画布上方提供简洁的 `hybrid / bot_swarm` 模式徽章与组计数。
- **`NodeInspector.tsx`**：选中 `bot_unit` 节点时可配置 `bot_type`、`autonomy`、`inheritance_mode`、`max_depth`、`max_fanout`、`tool_packs` 等核心参数。
- **`SecondaryViews.tsx`**：在「引擎与插件」中接入 `工具封装包`（`ToolPack`）管理，支持新建/删除/预览四级继承。
