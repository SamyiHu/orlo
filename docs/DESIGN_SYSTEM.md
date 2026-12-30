# Workflow ADE Design System & UI Engineering Standard

Workflow ADE Studio 采用 **单一真理源令牌层（`tokens.css`）+ 语义基础原语层（`primitives.css`）+ 视图模块化样式层（`views/*.css`）+ 正交视觉预设层（`theme-presets.css`）** 架构，原生支持 **Obsidian-Graphite Dark** 与 **Crisp Daylight Light** 双明暗模式、4 套正交视觉预设（Apple HIG / Google M3 / 暖灰柔光 / 极简工程师），以及开放式自定义配色与背景图（Wallpaper）主题体系。

本文档是面向人类开发者与 AI Agent 的 **强制性 UI 设计与实现规范**。任何前端改动必须严格遵循。

---

## 1. 样式层级与加载顺序 (`web/src/styles/index.css`)

样式按严格层叠顺序引入，禁止颠倒或跨层污染：

| 层级 | 文件 | 职责边界 |
| :--- | :--- | :--- |
| 1 | `tokens.css` | **唯一真理源（Single Source of Truth）**。集中声明颜色、表面层级、边框、圆角、间距、字体、布局几何（含 `--chat-max-width`）、动效、层级（z-index）、滚动条、`[data-theme]` 与 `[data-style]` 令牌及 DSH 插件桥接变量（`--dsw-alias-*`）。 |
| 2 | `primitives.css` | 面向新页面与通用块的 `.wf-*` 语义化基础原语（页面容器、KPI 卡、通用卡片、空状态、按钮、标签）。 |
| 3 | `base.css` | 全局重置、滚动条、通用顶栏、按钮（`.btn*`）与表单基础样式。 |
| 4 | `views/studio.css` | 工作流画布、节点、Inspector 与画布弹窗。 |
| 5 | `views/daily.css` | 主对话工作台（MainChat）、侧边栏、Composer、顶栏宽度浮层与右侧抽屉。 |
| 6 | `views/controls.css` | 对话微动效、自定义下拉 `SelectPopover`（`.sp-*`）、产物预览器、设置网格。 |
| 7 | `views/shell-and-views.css` | 桌面壳体、设置页（含壁纸与我的主题库）、记忆库、自动化、引擎与插件、多 Agent 编排。 |
| 8 | `theme-presets.css` | `[data-style]` 权威设计语言覆写（Apple HIG / Google M3 / 暖灰柔光 / 极简工程师）。 |

---

## 2. 核心设计令牌速查 (`web/src/styles/tokens.css`)

| 类别 | 核心变量 | 规范说明 |
| :--- | :--- | :--- |
| 外壳与画布 | `--shell-rail-bg`, `--shell-card-bg`, `--shell-card-border`, `--shell-card-shadow` | 左侧凹陷导航轨与右侧悬浮主圆角卡片 |
| 表面层级 | `--surface-canvas`, `--surface-rail`, `--surface-card`, `--surface-elevated`, `--surface-popover`, `--bg-input` | 严格按「画布 → 卡片 → 抬升层 → 浮层」建立纵深 |
| 交互反馈 | `--state-hover`, `--state-active`, `--win-btn-hover`, `--win-btn-active`, `--focus-ring` | 浅/深色自适应悬停、按压与键盘焦点环 |
| 边框 | `--border-subtle`, `--border`, `--border-elevated`, `--border-strong`, `--border-focus` | 极细分割线与高亮边界，浅色模式避免生硬黑框 |
| 文本 4 级阶梯 | `--text`, `--text-secondary`, `--text-muted`, `--text-subtle` | 标题/正文 → 次级说明 → 辅助元信息 → 弱提示 |
| 语义强调色 | `--accent`, `--emerald`, `--amber`, `--danger`, `--violet`, `--teal`, `--cyan`（均配 `*-soft`） | 主操作、成功/在线、警告/Beta、危险/错误、分类徽章 |
| 同心圆角体系 | `--radius-shell` / `--radius-card` / `--radius-control` / `--radius-pill` | 遵循同心圆角原则（内圆角 = 外圆角 - 内边距），随 `[data-style]` 联动 |
| 间距与版式 | `--space-1`..`--space-10`（4px 基准）、`--page-max-width(960px)`、`--chat-max-width`、`--chat-hero-max-width` | 二级页统一居中 960px；主对话随 `data-chat-width="narrow\|standard\|wide"` 联动（窄屏 680px） |
| 字体与 2K/4K 缩放 | `--font-sans`, `--font-mono`, `--text-xs`..`--text-2xl`, `--dur-fast(110ms)` | 1920px+ / 2400px+ 自动平滑放大字阶；数值、代码、路径与状态码一律加 `.mono` |
| 层级 Z-Index | `--z-base(1)`, `--z-sticky(20)`, `--z-topbar(30)`, `--z-dropdown(60)`, `--z-modal(100)`, `--z-toast(140)` | Portal 下拉浮层（`.sp-popover`）固定 `z-index: 9999`，确保高于一切 Modal |
| 壁纸令牌 | `--wf-wallpaper-image`, `--wf-wallpaper-opacity`, `--wf-wallpaper-blur`, `--wf-wallpaper-scrim`, `--wf-wallpaper-size`, `--wf-wallpaper-repeat` | 挂载于 `:root` 并配合 `data-has-wallpaper="all\|chat"` 精准控制渲染范围 |

### 2.1 四组语义选中材质与嵌套表单对比规范（全主题自适应）

严禁在业务 CSS 中为选中/悬停状态随意硬编码蓝框或深灰线框。所有组件按交互语义统一消费 `tokens.css` / `theme-presets.css` 提供的 **4 组选中材质** 与 **2 级表单底色**：

| 组别 | 核心令牌 | 适用场景 | 主题适配机制 |
| :--- | :--- | :--- | :--- |
| **组 1 · 轨道浮起滑块（Keycap）** | `--sel-track-bg` / `--sel-track-on-rail-bg` + `--sel-seg-bg` / `--sel-seg-border` / `--sel-seg-shadow` / `--sel-seg-text` | 分段开关（`ag-seg-pill` / `seg-control`）、Tab 胶囊、快捷数值组（`16/32/64/128`）、图标选择条（`模式图标`） | Apple/Soft 为浅色白瓷浮块/深色抬升键帽；Google M3 自动切换为 Tonal 容器填充；Graphite 为零阴影锐利边框 |
| **组 2 · 浮层柔光高亮（Gliding Menu）** | `--sel-menu-bg` / `--sel-menu-border` / `--sel-menu-shadow` / `--sel-menu-text` | 右键上下文菜单（`.ade-file-ctx-menu` / `.ade-nav-ctx-menu` / `.ade-thread-menu`）、下拉选择（`.sp-hover-pill`）、`@` / `/` 命令浮层 | 浅色模式严格无硬边框（轻雾柔光，避免灰线框割裂感）；深色模式带 1px 极细高光微边与顶沿反光；Google M3 染入主题色柔底 |
| **组 3 · 导航静默驻留（Rail Tint）** | `--sel-nav-bg` / `--sel-nav-border` / `--sel-nav-text` | 左侧栏导航项、历史会话行、设置页侧栏 Tab、画布左侧列表 | 持久态零阴影克制平铺，不与主工作区及主按钮抢夺视觉重心 |
| **组 4 · 语义微沁芯片（Tinted Chip）** | `--sel-chip-bg` / `--sel-chip-border` / `--sel-chip-shadow` / `--sel-chip-text` | 可开关筛选胶囊、预设快选芯片、双栏切换态、聚焦高亮行 | 主题色低饱和半透明微沁底 + 轻描边，明确表达「开启/过滤生效」语义 |
| **嵌套表单对比规则** | `--field-bg` / `--field-border`（常规卡片内）vs `--field-on-rail-bg` / `--field-on-rail-border`（`--surface-rail` 凹槽卡片内） | 模态框内同行 `.input` 与 `SelectPopover`（同高 `34px`、同底色）；嵌套在 `--surface-rail` 卡片内的输入框与分段轨道 | 杜绝浅色模式「灰底套灰框」零对比度问题：位于 `--surface-rail` 子卡内的输入框自动翻转到纯净 `--field-on-rail-bg`，分段轨道自动加深至 `--sel-track-on-rail-bg` |
| **划词文本选区（`::selection`）** | `--selection-bg`（正文） / `--selection-code-bg`（行内代码与代码块） | 对话正文、Markdown、代码预览、输入框与终端划词选中 | 严禁回落到系统默认不透明亮蓝反白；采用 `14%–16%`（浅色）/ `25%`（深色）低饱和半透明 `--accent` 柔底，完整保留原文与语法高亮前景色 |

---

## 3. 表单与交互控件规范（强制）

### 3.1 严禁使用原生 `<select>`，且弹窗与浮层统一采用浏览器原生 Top Layer
- **所有下拉选择器必须使用 `SelectPopover`**（`web/src/components/SelectPopover.tsx`）。
- **所有模态弹窗优先使用 `ModalDialog`**（`web/src/components/ModalDialog.tsx`）：基于原生 `<dialog>` + `showModal()`，在 `base.css` 中使用独立的 `transition-property` + `transition-behavior: allow-discrete` + `@starting-style` 实现平滑开关，且自动响应 `html[data-perf-mode="lite"]` 与 `prefers-reduced-motion`。
- **Top-Layer 堆叠一致性**：`SelectPopover`（`.sp-popover`）与 `ToastHost`（`.wf-toast-stack`）均启用原生 `popover="manual"`，保证在任意已打开的 `<dialog open>` 之上永远不被遮挡；`ModalDialog` 内部已内置 `Escape` 与外点保护，展开 `SelectPopover` 时按 `Esc` 仅关闭下拉框而不会误关弹窗。
- 存量历史文件中若仍遗留原生 `<select>` 或旧式 `div.modal-backdrop`，**凡触碰该文件时应顺手迁移为 `SelectPopover` / `ModalDialog`**，严禁新增任何原生 `<select>`。

### 3.2 开关、复选框、多选托盘与按钮层级
- **布尔开关**：统一使用 `<label className="ade-switch"><input type="checkbox" ... /><span>已开启/已关闭</span></label>`。
- **单行复选框（全局圆形印章风格）**：`web/src/styles/base.css` 通过 `:where(:not(.ade-switch) > input[type="checkbox"])` 全局接管全站普通复选框，渲染为 `17×17px` 圆形印章（空心细环 → `--accent` 实心 + 白色弹性对勾），彻底消除各操作系统的原生蓝黑方框。
- **多项目 / 多范围选择（Scope Tray 托盘流）**：在多工程统筹等需要多选子项的表单中，采用 `.ade-scope-tray`（已纳入项以柔焦可移除徽章浮升）+ `.ade-scope-avail`（下方虚线 `+` 胶囊快捷纳入）替代原始多选列表。
- **页面首次轻提示（`SectionGuideFloat`）**：采用 Codex / Antigravity 式克制中性卡片（无星星徽章、无套壳长文），仅展示单色图标、一句话人话摘要与 3 个 `<kbd>` 操作微标签；每页首次访问展示一次，支持单页关闭、全局停用与经侧栏 `?` 打开扁平参考手册（`QuickGuideModal`）按需查看。
- **工作流画布连线风格统一性**：全画布支持在底部工具栏（与设置页「常规偏好」双向持久化同步）一键切换「圆角折线（`ortho`）」或「平滑贝塞尔曲线（`bezier`）」，切换后直连、跨层绕行与回退边 100% 统一为同一几何语言，严禁同屏混搭折线与曲线。
- **互斥少项选择（2–4 项）**：在设置页卡片内使用 `.ag-seg-pill` + `.ag-seg-opt`（带 `role="radiogroup"` 与 `aria-label`）。
- **页面二级分区导航**：使用 `.ade-pill-tabs` + `.ade-pill-tab`（带图标 + 简短 3–5 字标题）。
- **按钮层级与克制**：
  - `.btn-primary`：主行动点（每张卡片或弹窗最多 1 个）。
  - `.btn-secondary`：常规次级操作。
  - `.btn-ghost`：工具栏图标按钮、辅助/取消/删除图标。
  - `.btn-danger`：不可逆危险操作。
  - 连续数值调节（透明度、模糊、遮罩）使用原生 `<input type="range" />` + 右侧 `.mono` 实时读数，拖动即时预览 DOM、防抖落盘后端。

---

## 4. 顶栏克制、信息架构与多列卡片规范

### 4.1 顶栏克制原则（Header Restraint）
- **密集操作顶栏禁止堆砌分段胶囊**：在 `DailyWorkbench` 顶栏（`.ade-header-right`）等高频区域，**禁止**直接摆放多按钮分段控件（如 `[窄 | 标准 | 宽]`）或长文案开关，避免挤压「命令」「主从编排」「提炼记忆」「变更」等高频按钮。
- **低频视图开关的正确形态**：收敛为 `26px × 26px` 幽灵图标按钮（如阅读宽度按钮）+ 点击展开的紧凑浮层（`.ade-width-popover`，含选项标题与副文案），并放在同属布局视图类的按钮（如「变更」）旁，保持视觉韵律安静克制。

### 4.2 设置页信息架构（Settings IA）
- 设置页（`web/src/components/SettingsView.tsx`）按职责划分为 5 个独立分区，禁止把无关配置堆在同一分区导致滚屏过长：
  1. **`常规偏好` (`general`)**：工作台交互习惯（脱敏视图、默认启动页、发送快捷键）、日常会话默认偏好（ACP 引擎、权限策略、Worktree、多 Agent 审批开关 Beta）、性能调试与存储治理、运行时路径。
  2. **`外观与主题` (`theme`)**：集中承载全部视觉定制——`我的主题库`（置顶，支持一键保存/应用/删除/恢复默认）、`主题与版式风格`（明暗、视觉风格、对话宽度、字号密度、字体、微动效预览、轻量性能模式）、`自定义主题配色`、`主题背景图（Wallpaper）`。
  3. **`隐私与通知` (`security`)**：PrivacyGate 脱敏门禁与通知渠道。
  4. **`环境与 CLI` (`env`)**：CLI 探测、登录状态检查/一键登录与 PATH 覆盖。
  5. **`运行日志` (`logs`)**：轮转策略与实时日志查看器。

### 4.3 多列卡片与标题行防挤爆
- **标题行 CTA 不换行**：标题右侧的「+ 新建…」「刷新」「保存」按钮必须设置 `flex-shrink: 0; white-space: nowrap`，避免在中等屏宽下断行掉到第二行。
- **卡片页脚文案克制**：多列网格卡片（如 ACP 引擎卡、已保存主题卡）底部按钮文案保持 2–4 字（如 `检查` / `登录` / `应用`），避免按钮折行或撑破卡片。

---

## 5. 徽章、标签、标题换行与现代 Web 布局基线

遵循 **Modern Web Guidance (Baseline)** 与桌面工作台高密度防挤爆双原则，严格区分**页面/卡片主标题**与**紧凑单行列表项名称**：

1. **所有状态徽章 / 标签 / Tab 严禁换行**：
   - 凡是 `.badge`、`.ade-auth-badge`、`.ade-beta-badge`、`.ade-pill-tab`、`.ade-guide-concept-tag`、`.ade-dir-ghost-toggle`、`.wf-badge`、`.wf-pill` 等胶囊或紧凑控件，必须具备：
     ```css
     white-space: nowrap;
     flex-shrink: 0;
     line-height: 1;
     ```
2. **页面 / 弹窗 / 卡片主标题（`h1`–`h3`）禁止省略号截断**：
   - 章节标题、卡片主标题、移动端标题（如 `.ade-guide-chapter-title`、`.ade-poster-headline`、`.pm-title`、`.ra-title-text`、`.mi-title`、`.mi-pair-title`）必须采用 `text-wrap: balance;` 并允许自然折行，正文字段采用 `text-wrap: pretty;`，严禁使用 `overflow: hidden; text-overflow: ellipsis; white-space: nowrap` 粗暴裁切主标题。
3. **紧凑单行列表 / 表格项名称（与行内徽章并排）必须弹性截断**：
   - 侧栏会话名、CLI 列表项名称、表格子项目名等高密度单行条目，为防止挤爆同行徽章，保持：
     ```css
     min-width: 0;
     overflow: hidden;
     text-overflow: ellipsis;
     white-space: nowrap;
     ```
     且必须提供 `title={fullText}` 以便悬停查看完整文本。
4. **两层美学分离原则（Editorial vs Operational）**：
   - **出版物/导览类页面**（`QuickGuideModal` / `EditorialPosterStage`）可采用专题版画与精简说明层次，且仅真实快捷键使用 `<kbd>`，概念词使用 `.ade-guide-concept-tag`。
   - **工程操作类页面**（多工程统筹、项目模式、待办审批、运行历史、插件目录、远程配对）必须严格继承宿主 `--font-heading`、`--radius-card`、`--radius-control` 与语义色，完整适配 `apple` / `google` / `soft` / `graphite` 四套 `[data-style]` 预设与壁纸遮罩。
5. **现代 CSS 布局与性能基线**：
   - **命名容器查询（`@container`）**：插件工作台（`pm-stage`）、多工程统筹（`prog-stage`）、待办审批（`inbox-stage`）、运行历史（`hist-stage`）、远程配对卡（`ra-card`）优先以容器宽度响应布局，而非绑定全局 `@media` 视口宽度。
   - **响应式无障碍表格**：数据矩阵（如 `.ade-prog-matrix`）必须提供 `<caption>`、`role="region"`、`tabIndex={0}`、`scope="col|row"`、粘性表头，并在窄容器下通过 `data-label` + `::before` 变形为堆叠卡片。
   - **等宽遥测与首屏外渲染优化**：KPI 概览优先使用单容器发丝线分割 + `font-variant-numeric: tabular-nums`；长列表仅对首屏外行（如 `:nth-child(n + 12)`）应用 `content-visibility: auto; contain-intrinsic-size: auto none auto 64px;`；可切换长短内容的滚动体设置 `scrollbar-gutter: stable`。
   - **移动端安全区与触控人体工学**：`/mobile-inbox` 等独立移动页面必须保留 `viewport-fit=cover`、`env(safe-area-inset-*)` 留白与 `@media (pointer: coarse)` 下 `>=44px` 触控热区，长路径/命令仅使用 `overflow-wrap: anywhere`（禁止在常规正文使用 `word-break: break-all`）。

---

## 6. 主题系统、双模式对比度与背景图规范

### 6.1 开放主题存储与实时同步
- 持久化文件：`<data_dir>/runs/themes.json`（包含当前生效状态 `active` 与用户/Agent 保存的 `custom_themes[]`，壁纸原图存放在 `<data_dir>/runs/theme_wallpapers/`）。
- 全链路接口：
  - HTTP API：`GET/POST/PUT/DELETE /api/themes*`、`GET/POST/DELETE /api/themes/wallpapers*`
  - SSE 推送：`theme_updated` 事件驱动多标签页实时刷新
  - Agent 接入：MCP 工具 `wf_theme` + 日常对话 `/theme` 斜杠命令（用户气泡展示自然中文提示词，禁止裸露内部指令模板）+ 全局桥接 `window.__WORKFLOW_THEME_API__`

### 6.2 双模式切换对比度安全（关键防回归）
- 当用户从深色自定义主题（带有内联 `--bg` / `--text` 等 `tokens`）切换至浅色模式（如 `/theme light` 或点击明暗按钮），或反向切换时：
  - **后端（`crates/ade-core/src/themes.rs`）**：若目标 `mode` 与当前 `active.mode` 不同且未显式传入新 `tokens`，必须清空旧模式遗留的 `tokens`（或从匹配该 `mode` 的已保存主题恢复）。
  - **前端（`web/src/utils/uiPrefs.ts`）**：`applyActiveThemeFromBackend` **必须先执行 `clearCustomThemeTokens()` 再执行 `saveUiPrefs(...)`**，否则旧自定义主题的深色/浅色 inline CSS 变量会覆盖新模式令牌，导致文字不可读。

### 6.3 主题背景图（Wallpaper）安全与可读性
- **安全边界**：仅允许通过本地文件上传光栅图片（`PNG / JPEG / WebP / GIF`，单图上限 15 MB），后端强制进行魔数校验，**严格拒绝 SVG 与外部 URL**（防 XSS 与 SSRF）。
- **可读性保障**：提供 `全工作台 (all)` / `仅对话区 (chat)` 两种渲染范围，以及 `背景可见度 (opacity)`、`模糊柔和度 (blur_px)`、`护眼文字遮罩 (scrim)` 三个独立滑块；背景图层位于独立伪元素底层，配合 `scrim` 保证浅/深色模式下正文对比度始终清晰可读。
- **打包持久化**：用户在「我的主题库」保存主题时，连同 `mode`、`base_style`、`custom_colors`、`tokens` 与 `wallpaper` 完整打包落盘，后续一键切换即同时还原配色与背景图。

### 6.4 绝对 CSS 与视觉禁令
1. **禁止在圆角卡片上使用彩色左侧粗边框/竖条**：严禁在带 `border-radius` 的卡片容器（如审批卡、待办卡、移动端卡、通知卡）上写 `border-left: 2px/3px/4px solid <accent/amber/danger>`，该写法会沿圆角弯曲成不协调的月牙弧条。卡片统一采用 `1px` 等宽细边框，风险与优先级层级通过语义徽章（`.badge-*`）、状态圆点与按钮层级表达。
2. **禁止硬编码业务颜色**：业务 CSS 或内联 `style` 中禁止写 `#fff`、`#0f172a` 等死色（仅纯色遮罩上的高对比标签或调色盘预览点例外），一律使用 `var(--...)`。
3. **禁止分散声明主题块**：禁止在 `tokens.css` 与 `theme-presets.css` 之外新增 `:root` / `[data-theme]` 令牌块。
4. **禁止用 `!important` 覆盖主题**：通过语义令牌与清晰层叠层级解决优先级问题。
5. **禁止放行不安全 CSS 值**：任何来自用户或 Agent 的自定义 CSS token 必须经白名单键检查，拒绝包含 `url(`、`javascript:`、`;`、`expression(` 等注入特征的值。

---

## 7. 微动效与物理触感规范（M1–M5）

Studio 的所有交互微动效以**克制、功能导向、低认知负担**为原则，禁止在工作台引入偏营销展示类的视差风景、逐字波浪翻转、粘液变形或 3D 镜头特效：

1. **统一物理缓动令牌（`tokens.css`）**：
   - `--ease-swift: cubic-bezier(0.32, 0.72, 0, 1)`：用于滑块、浮层、折叠栈等干脆减速位移动效；
   - `--ease-snap`（纯 CSS `linear()` 约 4% 微过冲）：用于箭头旋转、标签/卡片柔焦入场（`.wf-blur-in`）；
   - `--ease-spring`（纯 CSS `linear()` 弹簧曲线）：用于 `.ade-switch` 开关拨钮回弹与勾选图标弹入。
2. **下拉与浮层（M1）**：全站 `SelectPopover` 与主对话「阅读宽度」浮层统一采用**共享滑动高亮底板**（`.sp-hover-pill` / `.ade-width-hover-pill`）、单箭头平滑旋转 `180°`、溢出滚动边缘 `mask-image` 柔隐遮罩与弹性对勾。
3. **分段控件与分区导航（M2）**：所有 `.ag-seg-pill` 与 `.ade-pill-tabs` 优先使用 `SlidingIndicatorTrack`（`web/src/components/SlidingIndicatorTrack.tsx`）提供共享物理滑动滑块（自动适配全部 4 套 `[data-style]` 令牌与窄屏换行）；设置页分区切换使用极克制的 `±10px` 方向感知滑入（`.ade-tab-panel-left` / `.ade-tab-panel-right`）。
4. **高频异步操作按钮（M3）**：保存、提炼、复制等异步按钮优先使用 `MorphActionButton`（`web/src/components/MorphActionButton.tsx`），在 `grid-area: 1/1` 容器内完成「待命 → 执行中 → 已完成 ✓」原位模糊滑换与 SVG 描边对勾，零布局抖动。
5. **折叠堆叠式通知栈（M5）**：全局 `ToastHost` 在同时存在多条通知时自动折叠为顶部居中叠层卡片，鼠标悬停平滑展开并暂停倒计时，离开自动收拢。
6. **零开销降级强制约束**：所有新增动效必须同时受 `html[data-perf-mode="lite"]`（轻量性能模式）与 `@media (prefers-reduced-motion: reduce)` 控制，关闭时自动降级为瞬时切换。

---

## 8. 新增页面与组件的推荐写法（`.wf-*` 原语）

新增二级视图或配置区块时，优先复用 `primitives.css` 与既有 `ade-*` 模式，减少散落样式：

- **页面容器**：`.secondary-view` → `.ade-page-container` → `.ade-clean-head`（`.ade-clean-title` + `.ade-clean-subtitle` + `.ade-pill-tabs` / `.ade-clean-actions`）
- **设置卡片**：`.ade-settings-grid` → `<section className="info-card ade-settings-card">` → `.ade-settings-card-head` + 若干 `.ade-settings-row`（`.ade-settings-label` + 右侧控件）
- **数据概览**：`.wf-kpi-grid` + `.wf-kpi-card`（`.wf-kpi-label` / `.wf-kpi-value`）
- **空状态**：`.wf-empty-state` 或 `.ade-empty-hint`

---

## 9. UI 改动强制视觉验收门禁（Visual QA Gate）

任何触及 `web/` 的功能开发或样式改动，在构建（`cd web && npm run build`）完成后，**必须**在隔离的 `--test-mode` 服务上通过真实浏览器截图完成以下 5 项视觉审查（**禁止仅靠 DOM 查询断言宣称通过**）：

1. **原生控件清零检查**：确认本次改动视图及打开的弹窗中原生 `<select>` 数量为 `0`。
2. **交互浮层全展开检查**：逐一点开所有新增或改动的下拉菜单（`SelectPopover`）、Popover、Modal、空状态，确认不裁切、不遮挡、Esc 行为正确。
3. **双模式与主题切换检查**：分别在 **Dark Mode**、**Light Mode**、**自定义主题 + 背景图** 状态下截屏核对对比度、可读性与边框细腻度，确认切换明暗后无残余错色。
4. **排版与防挤爆检查**：目视检查顶栏无拥挤折行、所有状态徽章/Tab 均为单行高度、多列卡片标题优雅省略号截断、页脚按钮对齐不溢出。
5. **零报错基线**：浏览器 Console 无错误、Network 无非预期 4xx/5xx 请求。
