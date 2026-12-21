# Orlo 持久化记忆系统架构（Memory Architecture）

参考 2026 主流开源 Agent 记忆仓库的核心演进共识，结合 Orlo 的 **Local-First（零 Docker / 零云端依赖）** 桌面工作台定位，设计并落地四层协同记忆引擎：

## 1. 借鉴的开源架构模式

| 参考仓库 | 吸收的核心设计 | 在 Orlo 中的落地 |
| --- | --- | --- |
| **Mem0** (`mem0ai/mem0`) | 作用域隔离（Global / Project / Agent / Episode）+ 多信号混合召回 | `MemoryManager.search_memories()` 融合 BM25、实体/标签重合、项目作用域加权与时间衰减 |
| **Graphiti / Zep** (`getzep/graphiti`) | **双时态有效期（Bi-Temporal Validity）**与事实失效而非硬删除 | 每条记忆带有 `valid_from`、`valid_until`、`superseded_by`，旧结论变更时打失效时间戳保留审计链 |
| **Letta / ReMe / Basic Memory** | **Markdown 为人类可读真相源** + 本地检索引擎 | 所有记忆同步落盘为 `data_dir/memory/<scope>/*.md`（含 YAML Frontmatter），配合 SQLite FTS5 + 中文双字切分索引 |
| **SimpleMem / EverOS** | 结构化提炼、去重合并、会话摘要折叠（Episodic Compaction）与 Memory Bank 可视化治理 | `extract_from_session()` 一键提炼指令/决策/会话摘要；前端「记忆库」视图支持检视、编辑、标记失效与恢复 |

## 2. 记忆分类与作用域

- **作用域（Scope）**：`global`（跨项目用户偏好与通用规则）、`project`（绑定 `project_id`，如 `W6855` 的型号/目录/编译约定）、`agent`（Bot/工作流专用）、`episode`（长会话折叠摘要）。
- **类型（Kind）**：`preference`（偏好）、`fact`（事实）、`decision`（工程决策）、`lesson`（踩坑教训）、`directive`（强约束/禁令）、`episode`（阶段摘要）。

## 3. 全链路接入点

1. **ACP 会话自动注入**（`runtime/supervisor.py`）：新建或恢复日常会话时，按当前 `project_id` 与初始问题通过 `build_memory_preamble()` 注入受 Token 预算限制的脱敏记忆块。
2. **MCP 动作面工具**（`runtime/mcp_server.py`）：向所有挂载的 ACP Agent（`dsh-acp`、`agy-acp`、`opencode` 等）暴露 `orlo_memory_search`、`orlo_memory_save`、`orlo_memory_invalidate`、`orlo_memory_list`，实现跨引擎共享大脑。
3. **REST API**（`runtime/server.py`）：提供 `/api/memories*` 完整 CRUD、混合检索、双时态失效/恢复及 `/api/memories/extract/{session_id}` 一键会话提炼。
4. **Memory Bank 界面**（`web/src/components/MemoryView.tsx`）：在侧边栏提供独立「记忆库」视图，以及对话顶部栏的「提炼记忆」快捷按钮。
