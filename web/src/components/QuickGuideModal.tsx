import React, { useEffect, useState } from "react";
import { ArrowUpRight, RotateCcw, X } from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore, type GuideModalTab } from "../stores/workbenchStore";
import { loadUiPrefs, saveUiPrefs, subscribeUiPrefs } from "../utils/uiPrefs";
import {
  SHORTCUT_CATALOG,
  formatComboDisplay,
  getEffectiveShortcut,
  type ShortcutScope,
} from "../utils/shortcuts";
import { EditorialPosterStage, type PosterFlavor, type PosterMotif } from "./EditorialPosterStage";
import { ModalDialog } from "./ModalDialog";
import {
  getSectionGuide,
  isShortcutCue,
  openSectionGuide,
  resetAllSectionGuides,
  SECTION_GUIDES,
  type BuiltinGuideTab,
  type SectionGuideCue,
} from "../features/guide/sectionGuides";
import { useI18n } from "../i18n";
import type { ResolvedLocale } from "../i18n/types";

interface ShortcutItem {
  keys: string;
  label: string;
  detail: string;
}

interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

interface EditorialChapter {
  num: string;
  tag: string;
  motif: PosterMotif;
  title: string;
  summary: string;
  footerNote: string;
  cues: SectionGuideCue[];
}

const EDITORIAL_CHAPTERS: EditorialChapter[] = [
  {
    num: "01",
    tag: "专题导览 · 01",
    motif: "threads",
    title: "隔离会话与分支",
    summary: "在独立 Git Worktree 副本中并行推进编码任务，主工作区始终保持干净，审阅 Diff 后一键合并。",
    footerNote: "Worktree 分支隔离 · 实时变更审阅",
    cues: [
      { key: "Worktree", label: "分支隔离开发", detail: "会话级独立副本与上下文，改动不污染主工作区。" },
      { key: "/  @", label: "指令与上下文引用", detail: "输入 / 调用工作流与主题，@ 精准挂载文件或目录。" },
      { key: "Ctrl+Shift+D", label: "实时 Diff 审阅", detail: "侧边抽屉即时查看变更、添加批注并提交或合并。" },
    ],
  },
  {
    num: "02",
    tag: "专题导览 · 02",
    motif: "graphs",
    title: "确定性图与硬门禁",
    summary: "把脚本、工具与 AI 节点编排成可复用的确定性有向图，高风险节点由硬 L2 人工门禁把关。",
    footerNote: "GraphIR 确定性执行 · L2 硬人工门禁",
    cues: [
      { key: "GraphIR", label: "确定性稳定复现", detail: "纯脚本与工具节点无需 LLM 即可零幻觉稳定执行。" },
      { key: "L2 Gate", label: "硬人工审批门禁", detail: "敏感产出与关键步骤自动暂停，人工确认后继续。" },
      { key: "Ctrl+I", label: "画布 AI 副驾改图", detail: "自然语言增删节点、重构连线并自动整理拓扑布局。" },
    ],
  },
  {
    num: "03",
    tag: "专题导览 · 03",
    motif: "workbench",
    title: "可扩展工作台模式",
    summary: "面向多仓库协同与定制化工具插件，原生融合多工程统筹、项目模式与一级独立扩展工作台。",
    footerNote: "多工程统筹 · 一级插件扩展视图",
    cues: [
      { key: "多工程统筹", label: "跨仓库协同推进", detail: "按需纳入多个本地目录，统一追踪方案评审与变更。" },
      { key: "项目模式", label: "按需切换工作域", detail: "随时绑定项目目录或进入自由对话，经验沉淀入库。" },
      { key: "MCP / UI", label: "插件与独立扩展页", detail: "挂载本地 MCP 工具服务、悬浮小窗及一级扩展页。" },
    ],
  },
  {
    num: "04",
    tag: "专题导览 · 04",
    motif: "keys",
    title: "全键盘流与可逆撤回",
    summary: "高频操作全键盘直达，消息退回、会话删除、画布节点与连线操作均配备即时撤回保护。",
    footerNote: "全键盘流 · 无畏误触的可逆撤回",
    cues: [
      { key: "Ctrl+K", label: "全局快捷搜索", detail: "毫秒级检索日常会话、工作流、自动化与快捷指令。" },
      { key: "Ctrl+Z", label: "画布与删除撤回", detail: "画布编辑、节点删除与 5 秒内会话删除一键恢复。" },
      { key: "Alt+Z", label: "消息退回重编", detail: "将最近一条用户消息完整退回输入框继续编辑。" },
    ],
  },
];

const EDITORIAL_CHAPTERS_EN: EditorialChapter[] = [
  {
    num: "01",
    tag: "GUIDE · 01",
    motif: "threads",
    title: "Isolated Threads & Worktrees",
    summary: "Run parallel coding tasks inside dedicated Git worktrees while keeping your main workspace clean — review diffs and merge with one click.",
    footerNote: "Worktree Branch Isolation · Live Diff Review",
    cues: [
      { key: "Worktree", label: "Branch Isolation", detail: "Thread-scoped worktree and context keep edits off your main checkout." },
      { key: "/  @", label: "Commands & Mentions", detail: "Type / to launch workflows or themes; @ to attach files or folders." },
      { key: "Ctrl+Shift+D", label: "Live Diff Review", detail: "Inspect changes, add inline line comments, and commit or merge." },
    ],
  },
  {
    num: "02",
    tag: "GUIDE · 02",
    motif: "graphs",
    title: "Deterministic Graphs & L2 Gates",
    summary: "Compose scripts, tools, and AI nodes into reusable DAGs, with hard human L2 approval gates guarding high-risk steps.",
    footerNote: "GraphIR Deterministic Runs · Hard L2 Human Gates",
    cues: [
      { key: "GraphIR", label: "Repeatable Execution", detail: "Pure script and tool graphs run zero-LLM with deterministic output." },
      { key: "L2 Gate", label: "Human Sign-Off", detail: "Sensitive outputs and critical checkpoints pause until you approve." },
      { key: "Ctrl+I", label: "Canvas AI Copilot", detail: "Add nodes, rewire edges, and tidy layouts with natural language." },
    ],
  },
  {
    num: "03",
    tag: "GUIDE · 03",
    motif: "workbench",
    title: "Extensible Workbench Modes",
    summary: "Coordinate multiple local repositories and custom tool plugins with native Programs, Project scopes, and full-page workbench extensions.",
    footerNote: "Multi-Repo Programs · Workbench Plugins",
    cues: [
      { key: "Programs", label: "Multi-Repo Coordination", detail: "Track cross-repo changes, board reviews, and unit progress together." },
      { key: "Projects", label: "Scoped Workspaces", detail: "Switch between bound project folders and free chat anytime." },
      { key: "MCP / UI", label: "Plugins & Surfaces", detail: "Mount local MCP servers, floating widgets, and full-page views." },
    ],
  },
  {
    num: "04",
    tag: "GUIDE · 04",
    motif: "keys",
    title: "Keyboard Flow & Safe Undo",
    summary: "Reach high-frequency actions straight from the keyboard, with instant undo for rewinding messages, deleting threads, and graph edits.",
    footerNote: "Keyboard-First · Reversible Undo Protection",
    cues: [
      { key: "Ctrl+K", label: "Global Quick Search", detail: "Jump across threads, messages, workflows, automations, and actions." },
      { key: "Ctrl+Z", label: "Canvas & Delete Undo", detail: "Undo graph edits, deleted nodes, and thread deletes within 5 seconds." },
      { key: "Alt+Z", label: "Rewind Last Message", detail: "Pull your last user turn back into the composer to edit and resend." },
    ],
  },
];

const JUMP_LINKS_ZH: Array<{ id: BuiltinGuideTab; label: string }> = [
  { id: "threads", label: "日常会话" },
  { id: "inbox", label: "待办审批" },
  { id: "studio", label: "工作流" },
  { id: "programs", label: "多工程统筹" },
  { id: "bots", label: "自动化" },
  { id: "plugins", label: "引擎与插件" },
  { id: "memory", label: "记忆库" },
  { id: "settings", label: "设置" },
];

const JUMP_LINKS_EN: Array<{ id: BuiltinGuideTab; label: string }> = [
  { id: "threads", label: "Daily Chat" },
  { id: "inbox", label: "Approvals" },
  { id: "studio", label: "Workflows" },
  { id: "programs", label: "Programs" },
  { id: "bots", label: "Automations" },
  { id: "plugins", label: "Engines & Plugins" },
  { id: "memory", label: "Memory" },
  { id: "settings", label: "Settings" },
];

function buildShortcutGroups(keybindings: Record<string, string>, isEn: boolean): ShortcutGroup[] {
  const fromScope = (scope: ShortcutScope): ShortcutItem[] =>
    SHORTCUT_CATALOG.filter((d) => d.scope === scope).map((d) => {
      const eff = getEffectiveShortcut(d.id, keybindings);
      return {
        keys: eff ? formatComboDisplay(eff, true) : isEn ? "Unbound" : "未绑定",
        label: isEn ? d.labelEn : d.label,
        detail: isEn ? d.detailEn : d.detail,
      };
    });

  return [
    {
      title: isEn ? "Global" : "全局通用",
      items: fromScope("global"),
    },
    {
      title: isEn ? "Workflow Canvas (Undo / Delete / Clone)" : "工作流画布（撤回 / 删除 / 克隆）",
      items: [
        {
          keys: "Delete / Backspace",
          label: isEn ? "Delete Selected Node or Edge" : "删除选中节点或连线",
          detail: isEn ? "Shows an instant Undo toast to restore deleted items" : "删除后自动弹出「撤回」提示，可一键恢复",
        },
        ...fromScope("studio"),
        {
          keys: "Ctrl+C / X / V",
          label: isEn ? "Copy / Cut / Paste Nodes" : "复制 / 剪切 / 粘贴节点",
          detail: isEn ? "Duplicate nodes when no text is selected; successive pastes offset automatically" : "无选中文本时快速复用节点，连续粘贴自动错位",
        },
        {
          keys: "Esc",
          label: isEn ? "Clear Selection" : "取消选中",
          detail: isEn ? "Deselect the current node or edge" : "清除当前节点或连线的选中状态",
        },
      ],
    },
    {
      title: isEn ? "Daily Chat & Review (Rewind / Delete / Stop)" : "日常会话与审阅（撤回 / 删除 / 中止）",
      items: [
        ...fromScope("daily"),
        {
          keys: "Delete / F2",
          label: isEn ? "Manage Sidebar Thread" : "侧栏会话管理",
          detail: isEn ? "When focused on a sidebar thread, Delete removes and F2 renames" : "聚焦左侧会话项后，Delete 软删除、F2 重命名",
        },
        {
          keys: "Ctrl+Z",
          label: isEn ? "Undo Thread Delete" : "撤回会话删除",
          detail: isEn ? "Restore a deleted thread within the 5-second undo window" : "在 5 秒撤回窗口内按 Ctrl+Z 立即恢复已删会话",
        },
        {
          keys: "Esc",
          label: isEn ? "Abort AI Generation" : "中止 AI 生成",
          detail: isEn ? "Immediately stop the active response or connection" : "生成或连接过程中按 Esc 立即停止当前回复",
        },
        {
          keys: "Enter / Ctrl+Enter",
          label: isEn ? "Send Message" : "发送对话消息",
          detail: isEn ? "Sends according to your shortcut preference (the other inserts a newline)" : "按设置偏好发送消息（另一组合用于换行）",
        },
      ],
    },
  ];
}

function buildCurrentBrief(activeTabStr: string, locale: ResolvedLocale): {
  title: string;
  summary: string;
  cues: SectionGuideCue[];
  builtinId: BuiltinGuideTab | null;
  chapterNum: string;
} {
  const isEn = locale === "en-US";
  const builtin = getSectionGuide(activeTabStr, locale);
  if (builtin) {
    const idx = SECTION_GUIDES.findIndex((g) => g.id === builtin.id);
    return {
      title: builtin.title,
      summary: builtin.summary,
      cues: builtin.cues,
      builtinId: builtin.id,
      chapterNum: String(idx >= 0 ? idx + 1 : 1).padStart(2, "0"),
    };
  }

  const pluginSlug = activeTabStr.startsWith("plugin:")
    ? activeTabStr.slice("plugin:".length)
    : activeTabStr;

  return {
    title: pluginSlug
      ? isEn
        ? `Workbench Plugin · ${pluginSlug}`
        : `扩展工作台 · ${pluginSlug}`
      : isEn
        ? "Full-Page Workbench Plugin"
        : "一级扩展工作台插件",
    summary: isEn
      ? "You are viewing a full-page workbench plugin connected directly to a local tool service or native surface."
      : "当前处于一级扩展工作台插件视图，可在主工作区中直接与本地工具服务或原生插件面板交互。",
    builtinId: null,
    chapterNum: "EXT",
    cues: isEn
      ? [
          { key: "Workbench", label: "Full-Width Surface", detail: "Occupies the main stage while sharing sidebar navigation and app theme." },
          { key: "Ctrl+K", label: "Quick Switch", detail: "Jump back to chats, workflows, or other plugins anytime." },
          { key: "Plugins", label: "Manage Status", detail: "Start/stop services or switch surfaces from Engines & Plugins." },
        ]
      : [
          { key: "一级视图", label: "全幅工作台承载", detail: "独立占据主内容区，与侧边栏导航和全局明暗主题保持一致。" },
          { key: "Ctrl+K", label: "快速切回工程", detail: "随时按 Ctrl+K 或点击左侧栏在会话、画布与插件视图间切换。" },
          { key: "引擎与插件", label: "管理扩展状态", detail: "可在「引擎与插件」页启停服务、切换承载表面或排查连接。" },
        ],
  };
}

export const QuickGuideModal: React.FC = () => {
  const { locale, isEn, pick, t } = useI18n();
  const open = useWorkbenchStore((s) => s.guideOpen);
  const guideTab = useWorkbenchStore((s) => s.guideTab);
  const setOpen = useWorkbenchStore((s) => s.setGuideOpen);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const showToast = useRunStore((s) => s.showToast);

  const view: GuideModalTab = guideTab;
  const setView = (next: GuideModalTab) => setOpen(true, next);
  const [chapterIdx, setChapterIdx] = useState<number>(0);
  const [guidesEnabled, setGuidesEnabled] = useState<boolean>(() => loadUiPrefs().sectionGuidesEnabled !== false);
  const [keybindings, setKeybindings] = useState<Record<string, string>>(() => loadUiPrefs().keybindings || {});

  useEffect(() => {
    return subscribeUiPrefs((next) => {
      setGuidesEnabled(next.sectionGuidesEnabled !== false);
      setKeybindings(next.keybindings || {});
    });
  }, []);

  if (!open) return null;

  const chapters = isEn ? EDITORIAL_CHAPTERS_EN : EDITORIAL_CHAPTERS;
  const jumpLinks = isEn ? JUMP_LINKS_EN : JUMP_LINKS_ZH;
  const shortcutGroups = buildShortcutGroups(keybindings, isEn);
  const openShortcutsSettings = () => {
    try {
      window.sessionStorage.setItem("wf_settings_subtab", "shortcuts");
    } catch {
      // ignore storage errors
    }
    setActiveTab("settings");
    window.dispatchEvent(new CustomEvent("wf:open-settings-tab", { detail: "shortcuts" }));
    setOpen(false);
  };

  const activeTabStr = String(activeTab);
  const currentBrief = buildCurrentBrief(activeTabStr, locale);
  const activeChapter = chapters[chapterIdx] || chapters[0];

  const posterProps: {
    flavor: PosterFlavor;
    motif: PosterMotif;
    chapterNum: string;
    chapterTag: string;
    headline: string;
    footerNote: string;
  } =
    view === "all"
      ? {
          flavor: "codex",
          motif: activeChapter.motif,
          chapterNum: activeChapter.num,
          chapterTag: activeChapter.tag,
          headline: activeChapter.title,
          footerNote: activeChapter.footerNote,
        }
      : view === "current"
        ? {
            flavor: "zed",
            motif: "current_view",
            chapterNum: currentBrief.chapterNum,
            chapterTag: pick("当前视图 · 结构蓝图", "CURRENT VIEW · BLUEPRINT"),
            headline: currentBrief.title,
            footerNote: currentBrief.builtinId
              ? pick("当前视图布局与高频操作", "Layout & high-frequency actions")
              : pick("一级扩展工作台插件", "Full-page workbench plugin"),
          }
        : {
            flavor: "field",
            motif: "keymap",
            chapterNum: pick("键位", "KEYS"),
            chapterTag: pick("快捷键速查", "KEYMAP"),
            headline: pick("快捷键速查", "Keyboard Shortcuts"),
            footerNote: pick("全局 · 画布 · 会话高频键位总览", "Global · Canvas · Daily Chat keybindings"),
          };

  const jumpWithTour = (tab: BuiltinGuideTab) => {
    setActiveTab(tab);
    if (tab === "threads") startNewThreadDraft();
    setOpen(false);
    window.setTimeout(() => openSectionGuide(tab), 60);
  };

  return (
    <ModalDialog
      open={open}
      onClose={() => setOpen(false)}
      ariaLabel={pick("使用指南", "Quick Guide")}
      testId="quick-guide-modal"
      className="ade-guide-dialog"
    >
      <div className="modal-card ade-guide-modal is-editorial-split">
        {/* Left 43%: Full-bleed atmospheric editorial poster */}
        <div className="ade-guide-split-left">
          <EditorialPosterStage
            variant="split"
            flavor={posterProps.flavor}
            motif={posterProps.motif}
            chapterNum={posterProps.chapterNum}
            chapterTag={posterProps.chapterTag}
            headline={posterProps.headline}
            footerNote={posterProps.footerNote}
          />
        </div>

        {/* Right 57%: Pure flat, borderless editorial typography & hairline rows */}
        <div className="ade-guide-split-right">
          <header className="ade-guide-underline-nav">
            <div className="ade-guide-underline-tabs" role="tablist" aria-label={pick("指南分区", "Guide sections")}>
              <button
                type="button"
                role="tab"
                aria-selected={view === "all"}
                className={`ade-guide-underline-tab ${view === "all" ? "is-active" : ""}`}
                data-testid="quick-guide-all-tab"
                onClick={() => setView("all")}
              >
                {pick("概念导览", "Overview")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "current"}
                className={`ade-guide-underline-tab ${view === "current" ? "is-active" : ""}`}
                data-testid="quick-guide-current-tab"
                onClick={() => setView("current")}
              >
                {pick("当前视图", "Current View")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "shortcuts"}
                className={`ade-guide-underline-tab ${view === "shortcuts" ? "is-active" : ""}`}
                data-testid="quick-guide-shortcuts-tab"
                onClick={() => setView("shortcuts")}
              >
                {pick("快捷键速查", "Shortcuts")}
              </button>
            </div>
            <button
              type="button"
              className="ade-guide-close-btn"
              aria-label={t("common.close")}
              onClick={() => setOpen(false)}
            >
              <X size={15} />
            </button>
          </header>

          <div className="ade-guide-split-body">
            {view === "all" ? (
              <div className="ade-guide-chapter-view">
                <div className="ade-guide-chapter-head">
                  <span className="ade-guide-chapter-kicker mono">
                    {pick(`第 ${activeChapter.num} / 04 章`, `CHAPTER ${activeChapter.num} / 04`)}
                  </span>
                  <h2 className="ade-guide-chapter-title" title={activeChapter.title}>
                    {activeChapter.title}
                  </h2>
                  <p className="ade-guide-chapter-summary">{activeChapter.summary}</p>
                </div>

                <div className="ade-guide-flat-list">
                  {activeChapter.cues.map((cue, idx) => (
                    <div key={idx} className="ade-guide-flat-row">
                      {isShortcutCue(cue) ? (
                        <kbd className="ade-tour-kbd is-lg">{cue.key}</kbd>
                      ) : (
                        <span className="ade-guide-concept-tag">{cue.key}</span>
                      )}
                      <div className="ade-guide-ref-body">
                        <strong className="ade-guide-ref-label">{cue.label}</strong>
                        <span className="ade-guide-ref-detail">{cue.detail}</span>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="ade-guide-chapter-pager" role="tablist" aria-label={pick("概念章节切换", "Switch guide chapter")}>
                  {chapters.map((ch, idx) => {
                    const isActive = idx === chapterIdx;
                    return (
                      <button
                        key={ch.num}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        className={`ade-guide-chapter-btn ${isActive ? "is-active" : ""}`}
                        data-testid={`guide-chapter-${idx}`}
                        title={`${ch.num} ${ch.title}`}
                        onClick={() => setChapterIdx(idx)}
                      >
                        <span className="mono">{ch.num}</span>
                      </button>
                    );
                  })}
                </div>

                <nav className="ade-guide-jump-row" aria-label={pick("视图直达", "Jump to view")}>
                  {jumpLinks.map((item, idx) => {
                    const isCurrent = activeTabStr === item.id;
                    return (
                      <React.Fragment key={item.id}>
                        {idx > 0 && (
                          <span className="ade-guide-jump-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <button
                          type="button"
                          className={`ade-guide-jump-link ${isCurrent ? "is-current" : ""}`}
                          onClick={() => jumpWithTour(item.id)}
                        >
                          {item.label}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </nav>
              </div>
            ) : view === "current" ? (
              <div className="ade-guide-current-view">
                <div className="ade-guide-current-head">
                  <div className="ade-guide-current-head-copy">
                    <span className="ade-guide-chapter-kicker mono">
                      {currentBrief.builtinId ? pick("当前功能区", "CURRENT SECTION") : pick("扩展工作台", "EXTENSION")}
                    </span>
                    <h2 className="ade-guide-chapter-title" title={currentBrief.title}>
                      {currentBrief.title}
                    </h2>
                    <p className="ade-guide-chapter-summary">{currentBrief.summary}</p>
                  </div>
                  <button
                    type="button"
                    className="ade-guide-ghost-action"
                    data-testid="quick-guide-float-current-btn"
                    onClick={() => {
                      if (currentBrief.builtinId) {
                        jumpWithTour(currentBrief.builtinId);
                      } else {
                        setOpen(false);
                        showToast(pick("当前为一级扩展工作台插件视图", "Viewing a full-page workbench plugin"), "info");
                      }
                    }}
                  >
                    <span>{pick("页内轻提示", "Show Inline Tip")}</span>
                    <ArrowUpRight size={12} />
                  </button>
                </div>

                <div className="ade-guide-flat-list">
                  {currentBrief.cues.map((cue, idx) => (
                    <div key={idx} className="ade-guide-flat-row">
                      {isShortcutCue(cue) ? (
                        <kbd className="ade-tour-kbd is-lg">{cue.key}</kbd>
                      ) : (
                        <span className="ade-guide-concept-tag">{cue.key}</span>
                      )}
                      <div className="ade-guide-ref-body">
                        <strong className="ade-guide-ref-label">{cue.label}</strong>
                        <span className="ade-guide-ref-detail">{cue.detail}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="ade-guide-shortcut-groups" data-testid="quick-guide-shortcuts-panel">
                <div className="ade-guide-shortcut-banner">
                  <span>{pick("支持在设置中自由修改或禁用任意快捷键", "Customize or disable any shortcut in Settings")}</span>
                  <button
                    type="button"
                    className="ade-guide-ghost-action"
                    data-testid="quick-guide-customize-shortcuts-btn"
                    onClick={openShortcutsSettings}
                  >
                    <span>{pick("自定义快捷键", "Customize Shortcuts")}</span>
                    <ArrowUpRight size={12} />
                  </button>
                </div>
                {shortcutGroups.map((group) => (
                  <section key={group.title} className="ade-guide-shortcut-group">
                    <h4 className="ade-guide-shortcut-group-title">{group.title}</h4>
                    <div className="ade-guide-flat-list">
                      {group.items.map((item) => (
                        <div
                          key={`${group.title}-${item.keys}-${item.label}`}
                          className="ade-guide-flat-row ade-guide-shortcut-row"
                        >
                          <kbd className="ade-tour-kbd is-lg ade-shortcut-kbd">{item.keys}</kbd>
                          <div className="ade-guide-ref-body">
                            <strong className="ade-guide-ref-label">{item.label}</strong>
                            <span className="ade-guide-ref-detail">{item.detail}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </div>

          <footer className="ade-guide-split-footer">
            <div className="ade-guide-footer-left">
              <label className="ade-guide-check-label">
                <input
                  type="checkbox"
                  checked={guidesEnabled}
                  onChange={(e) => {
                    saveUiPrefs({ sectionGuidesEnabled: e.target.checked });
                    showToast(
                      e.target.checked
                        ? pick("已开启首次进入页面提示", "Enabled first-visit section tips")
                        : pick("已关闭首次进入页面提示", "Disabled first-visit section tips"),
                      "info"
                    );
                  }}
                />
                <span>{pick("首次进页轻提示", "First-visit tips")}</span>
              </label>
              <button
                type="button"
                className="ade-guide-footer-ghost"
                onClick={() => {
                  resetAllSectionGuides();
                  saveUiPrefs({ sectionGuidesEnabled: true });
                  showToast(pick("已重置全部页面提示状态", "Reset all section tip states"), "ok");
                }}
              >
                <RotateCcw size={11} />
                <span>{pick("重置", "Reset")}</span>
              </button>
            </div>
            <button
              type="button"
              className="ade-guide-footer-esc"
              onClick={() => setOpen(false)}
            >
              <kbd className="ade-tour-kbd">Esc</kbd>
              <span>{t("common.close")}</span>
            </button>
          </footer>
        </div>
      </div>
    </ModalDialog>
  );
};
