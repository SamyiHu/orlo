# Workflow ADE 版本兼容性规范（用户设计与工作流）

> 生效基线：`v2.0.11+`  
> 适用范围：工作流画布文件（`workflows/*.graph.json`）、自动化哨兵（`workflows/*.bot.json`）、用户主题与壁纸设计（`runs/themes.json`）、前端 UI 偏好（`wf_ui_prefs_v1`）、本地覆写配置（`registry/local.overrides.json`）以及 SQLite 运行态与记忆库（`runs/runtime.db` / `runs/memory.db`）。

---

## 1. 核心承诺

从 `v2.0.11` 起的每一个后续版本更新，必须同时满足 **向后兼容（旧资产在新版本无缝运行）** 与 **向前容错（新版本字段在旧版本不丢失）**：

1. **绝不静默覆盖用户资产**：安装包升级、首次启动初始化（`paths::seed_clean_user_data_dir`）或引擎更新，不得覆盖用户已存在的 `workflows/*.graph.json`、`workflows/*.bot.json`、`runs/themes.json`、`registry/harnesses.json`、`registry/local.overrides.json` 及 `knowledge/`。
2. **字段只增不删，默认兜底**：所有持久化结构体新增字段必须带 `#[serde(default)]`（或前端 `DEFAULT_UI_PREFS` 合并），禁止引入导致历史 JSON 反序列化失败的新必填字段；字段改名必须保留 `#[serde(alias = "...")]` 与迁移函数。
3. **未知扩展字段无损往返（Lossless Round-Trip）**：工作流图、节点、连线、画布 UI、Bot、主题存储均通过 `#[serde(flatten)] pub extra: BTreeMap<String, Value>` 保留未知字段；旧版打开并保存新版工作流或主题时，不得静默丢弃新版本的扩展属性。
4. **升版迁移自动留底（Pre-Migration Backup）**：当旧主版本工作流（`schema_version < 2.0` 或缺失）在保存时被升级写入为新格式，引擎必须在 `runs/migration_backups/<id>.pre_v2.graph.json.bak` 自动保留一份原始文件备份（放在 `runs/` 中，不污染 `workflows/`），支持一键回滚。
5. **数据库增量演进不破坏旧结构**：`runs/runtime.db` 与 `runs/memory.db` 保持增量 `CREATE TABLE IF NOT EXISTS` + 幂等 `ALTER TABLE ADD COLUMN` 迁移策略（保留 `PRAGMA user_version = 0` 跨版本兼容约定），禁止破坏性删表或重建。

---

## 2. 各类用户资产的兼容矩阵

| 资产类型 | 持久化位置 | 版本标识 | 向后兼容机制 | 向前兼容机制 |
| :--- | :--- | :--- | :--- | :--- |
| **工作流图（GraphIR）** | `workflows/*.graph.json` | `schema_version`（当前 `"2.0"`） | `ir::migrate_graph_value()` 自动升级 `1.x`/缺省版本、`steps[]` 投影、`from`/`to` 边别名；落盘升级前写 `runs/migration_backups/*.bak` | `GraphIR` / `GraphNode` / `GraphEdge` / `GraphUI` / `BotGroupDef` 均带 `extra` 无损保留；`2.x` 次版本不降级，静态校验给出 `NEWER_SCHEMA_MINOR` / `UNSUPPORTED_SCHEMA_MAJOR` 提示 |
| **自动化哨兵（Bot）** | `workflows/*.bot.json` | `schema_version`（当前 `"1.0"`） | 保留 `runner` → `target` 别名与全字段默认值 | `BotConfig.extra` 无损透传未知字段 |
| **用户主题与壁纸设计** | `runs/themes.json` | `schema_version`（当前 `1`） | 缺失 `schema_version` / `wallpaper` / `custom_colors` 自动补齐默认值；无效枚举安全回落而不报错 | `ThemeStoreData` / `ActiveTheme` / `CustomTheme` / `ThemeWallpaper` 均带 `extra`，更新自定义主题时保留原有 `extra` 元数据 |
| **前端 UI 偏好设置** | `localStorage["wf_ui_prefs_v1"]` | `schemaVersion`（当前 `1`） | `web/src/utils/uiPrefs.ts::migrateUiPrefs()` 补齐新增默认项并校验枚举值 | 展开保留未知字段，不因未来枚举值崩溃 |
| **SQLite 状态与记忆库** | `runs/runtime.db`、`runs/memory.db` | 幂等列检测 | `store.rs` / `memory.rs` 启动时自动补齐缺失列与 FTS5 索引 | 不修改 `user_version` 破坏旧工具读取 |
| **本地引擎与工具覆写** | `registry/local.overrides.json` | 合并覆写 | 与内置 `registry/harnesses.json` / `tools.json` 按 ID 增量合并 | 升级不覆盖 `local.overrides.json` |

---

## 3. 版本演进检查清单（发版必检）

每次修改数据结构或发布新版本前，必须完成：

1. 新增结构体字段是否全部具备 `#[serde(default)]` / 前端默认值？
2. 若涉及旧字段重命名或语义调整，是否已在 `ir::migrate_graph_value()` / `uiPrefs::migrateUiPrefs()` 中编写确定性迁移规则？
3. 是否在 `crates/ade-core/tests/contracts.rs` 的 **`contract_18_user_design_and_workflow_version_compatibility`** 中补充了旧版样本与新版未知字段样本的往返测试？
4. 全量执行 `scripts/check.ps1`（含 Contract 1–18 与前端构建），确保 100% 通过。
