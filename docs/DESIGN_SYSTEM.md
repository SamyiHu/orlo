# Orlo Design System & Theme Guide

Orlo 采用 **双主题令牌层（`tokens.css`）+ 可复用基础组件层（`primitives.css`）** 架构，支持 **Obsidian-Graphite Dark** 与 **Crisp Daylight Light** 两套主题无缝切换。

## 1. 样式加载顺序 (`web/src/styles/index.css`)

1. `tokens.css` — 唯一真理源（Single Source of Truth），定义颜色、表面层级、边框、圆角、间距、字体、动效、滚动条与层级令牌。
2. `primitives.css` — 面向新页面与新组件的 `.wf-*` 语义化基础类。
3. `theme.css` — 现有业务视图样式（后续按功能域逐步拆分为 `styles/views/*.css`）。

## 2. 核心设计令牌速查 (`tokens.css`)

| 类别 | 常用变量 | 说明 |
| :--- | :--- | :--- |
| 外壳与画布 | `--shell-rail-bg`, `--shell-card-bg`, `--shell-card-border`, `--shell-card-shadow` | 左侧凹陷边栏与右侧悬浮圆角主卡片（14px） |
| 表面层级 | `--surface-canvas`, `--surface-card`, `--surface-elevated`, `--surface-popover`, `--bg-input` | 页面底色、卡片、抬升层、浮层与输入框 |
| 交互反馈 | `--state-hover`, `--state-active`, `--win-btn-hover`, `--win-btn-active`, `--focus-ring` | 浅/深色自适应悬停、按压与焦点环 |
| 边框 | `--border-subtle`, `--border`, `--border-strong`, `--border-focus` | 极细分割线与强调边框 |
| 文本 | `--text`, `--text-secondary`, `--text-muted`, `--text-subtle` | 4 级清晰对比度阶梯 |
| 语义色 | `--accent`, `--emerald`, `--amber`, `--danger`, `--violet`, `--cyan`（均配 `*-soft`） | 主操作、成功、警告、危险与标签高亮 |
| 圆角 | `--radius-xs(4px)` / `sm(6px)` / `md(8px)` / `lg(10px)` / `xl(14px)` / `2xl(18px)` / `pill` | 统一全站圆角节奏 |
| 间距与布局 | `--space-1`..`--space-10`（4px 基准）, `--page-max-width(960px)` | 所有二级页面与卡片间距基准 |
| 字体与动效 | `--font-sans`, `--font-mono`, `--text-xs`..`--text-2xl`, `--dur-fast(110ms)` | 字号、等宽数字与过渡曲线 |

## 3. 新增页面/组件的标准写法（零散写 CSS）

后续新增任何二级视图、配置面板或卡片，优先直接复用 `.wf-*` 基础类：

- **页面容器**：`.wf-page` → `.wf-page-header`（`.wf-page-title` + `.wf-page-subtitle`）→ 若干 `.wf-section`
- **数据概览**：`.wf-kpi-grid` + `.wf-kpi-card`（`.wf-kpi-label` / `.wf-kpi-value`）
- **内容卡片**：`.wf-card`（静态）或 `.wf-card-interactive`（可点击悬停）
- **空状态**：`.wf-empty-state`（自动带 1.5px 虚线圆角边框）
- **控件**：`.wf-btn`（`+ .wf-btn-primary / .wf-btn-ghost / .wf-btn-danger / .wf-btn-sm`）、`.wf-input`、`.wf-textarea`、`.wf-select`
- **筛选与标签**：`.wf-pill`（`+ .is-active`）、`.wf-badge`（`+ .is-accent / .is-success / .is-warn / .is-danger`）

## 4. 铁律（面向人与 AI 协作者）

1. **禁止硬编码颜色**：不要在业务 CSS 或内联 `style` 中写 `#fff`、`#0f172a` 等死色，一律使用 `var(--...)`。
2. **禁止分散声明主题块**：不要在 `theme.css` 或新文件中再加 `:root` / `[data-theme]` 变量块，所有新令牌统一收口到 `tokens.css`。
3. **禁止用 `!important` 覆盖主题**：通过提高选择器层级或使用语义令牌解决样式优先级问题。
