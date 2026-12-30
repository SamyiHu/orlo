import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  BarChart3,
  Blocks,
  Bot,
  Brain,
  CornerDownLeft,
  Focus,
  FolderPlus,
  History,
  Inbox,
  Keyboard,
  LayoutGrid,
  Layers,
  MessageSquare,
  Moon,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Snowflake,
  Sparkles,
  SquarePen,
  Sun,
  Workflow,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { makePluginWorkbenchTab, useGraphStore } from "../stores/graphStore";
import { resolveWorkbenchVisible } from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import type { PluginInfo } from "../types";
import { getHomeLayoutOptions, loadUiPrefs, saveUiPrefs } from "../utils/uiPrefs";
import { formatComboDisplay, getEffectiveShortcut } from "../utils/shortcuts";
import { formatRelativeTimeI18n, setUiLocale, useI18n } from "../i18n";

interface QuickSearchModalProps {
  open: boolean;
  onClose: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
}

interface SearchItem {
  id: string;
  group: "actions" | "threads" | "messages" | "workflows" | "bots";
  title: string;
  subtitle?: string;
  subtitleNode?: React.ReactNode;
  keywords?: string;
  badge?: string;
  badgeTone?: "ok" | "muted" | "amber";
  icon: React.ReactNode;
  onSelect: () => void;
  workflowIdForRun?: string;
}

const GROUP_LABELS: Record<SearchItem["group"], string> = {
  actions: "快捷操作",
  threads: "日常会话",
  messages: "消息内容",
  workflows: "工作流",
  bots: "自动化 Bot",
};

interface MessageHitItem {
  event_id: number;
  session_id: string;
  seq: number;
  role: "user" | "assistant" | string;
  thread_title: string;
  project_id?: string | null;
  provider_id: string;
  snippet: string;
  created_at: string;
}

function renderHighlightedSnippet(text: string, rawQuery: string): React.ReactNode {
  const q = rawQuery.trim();
  if (!q || !text) return text;
  const terms = Array.from(
    new Set([q, ...q.split(/\s+/).filter((t) => t.length >= 2)])
  ).sort((a, b) => b.length - a.length);
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return text;
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <mark key={i} className="ade-qsearch-mark">
        {part}
      </mark>
    ) : (
      <React.Fragment key={i}>{part}</React.Fragment>
    )
  );
}

function shortProvider(pid?: string): string {
  if (!pid) return "acp";
  return pid.replace(/-acp$/i, "");
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  return `${Math.floor(diffSec / 86400)}天前`;
}

export const QuickSearchModal: React.FC<QuickSearchModalProps> = ({
  open,
  onClose,
  theme,
  onToggleTheme,
}) => {
  const { locale, isEn, t, pick } = useI18n();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [messageHits, setMessageHits] = useState<MessageHitItem[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const setCommandBarOpen = useGraphStore((s) => s.setCommandBarOpen);
  const overview = useRunStore((s) => s.overview);
  const bots = useRunStore((s) => s.bots);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const focusBot = useRunStore((s) => s.focusBot);
  const reloadWorkflows = useRunStore((s) => s.reloadWorkflows);
  const openWindow = useWindowStore((s) => s.openWindow);

  const projects = useWorkbenchStore((s) => s.projects);
  const threads = useWorkbenchStore((s) => s.threads);
  const archivedThreadIds = useWorkbenchStore((s) => s.archivedThreadIds);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const jumpToThreadMessage = useWorkbenchStore((s) => s.jumpToThreadMessage);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const setGuideOpen = useWorkbenchStore((s) => s.setGuideOpen);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    setMessageHits([]);
    setSearchingMessages(false);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!open || !trimmed) {
      setMessageHits([]);
      setSearchingMessages(false);
      return;
    }
    const ac = new AbortController();
    setSearchingMessages(true);
    const timer = window.setTimeout(() => {
      void api
        .searchThreadMessages(trimmed, { limit: 12, signal: ac.signal })
        .then((res) => {
          if (ac.signal.aborted) return;
          setMessageHits(Array.isArray(res?.hits) ? res.hits : []);
        })
        .catch(() => {
          if (!ac.signal.aborted) setMessageHits([]);
        })
        .finally(() => {
          if (!ac.signal.aborted) setSearchingMessages(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [open, query]);

  const flatItems = useMemo<SearchItem[]>(() => {
    const q = query.trim().toLowerCase();
    const match = (...parts: Array<string | undefined | null>) => {
      if (!q) return true;
      return parts.some((p) => (p || "").toLowerCase().includes(q));
    };

    const projMap = new Map(projects.map((p) => [p.id, p.name]));
    const archivedSet = new Set(archivedThreadIds);

    const workbenchPluginActions: SearchItem[] = ((overview?.plugins || []) as PluginInfo[])
      .filter((p) => (p.tool_id || p.id) !== "orlo-runtime" && resolveWorkbenchVisible(p))
      .sort((a, b) => (a.ui?.nav_order ?? 0) - (b.ui?.nav_order ?? 0))
      .map((p) => {
        const pid = p.tool_id || p.id || "";
        const navLabel = (p.ui?.nav_label || p.label || pid).trim();
        return {
          id: `act:wb-plugin:${pid}`,
          group: "actions" as const,
          title: isEn ? `Open ${navLabel}` : `打开${navLabel}`,
          subtitle: p.description || pick("一级工作台扩展插件", "Workbench plugin"),
          keywords: `${pid} ${p.label || ""} ${navLabel} plugin workbench 插件 工作台`,
          badge: pick("工作台", "Plugin"),
          badgeTone: "muted" as const,
          icon: <Blocks size={14} />,
          onSelect: () => {
            setActiveTab(makePluginWorkbenchTab(pid));
            onClose();
          },
        };
      });

    const kb = loadUiPrefs().keybindings;
    const fmtKey = (id: Parameters<typeof getEffectiveShortcut>[0]) => {
      const c = getEffectiveShortcut(id, kb);
      return c ? formatComboDisplay(c, true) : "";
    };
    const copilotKey = fmtKey("studio.copilot");
    const shortcutsKey = fmtKey("global.shortcutsGuide");
    const perfKey = fmtKey("global.perfHud");

    const actionDefs: SearchItem[] = [
      ...(activeTab === "studio"
        ? [
            {
              id: "act:studio-copilot",
              group: "actions" as const,
              title: copilotKey
                ? pick(`唤起画布 AI 编排副驾 (${copilotKey})`, `Open Canvas AI Copilot (${copilotKey})`)
                : pick("唤起画布 AI 编排副驾", "Open Canvas AI Copilot"),
              subtitle: pick("用自然语言新增、连线或重构当前工作流节点", "Add, connect, or refactor workflow nodes with natural language"),
              icon: <Sparkles size={14} />,
              onSelect: () => {
                setCommandBarOpen(true);
                onClose();
              },
            },
          ]
        : []),
      {
        id: "act:new-thread",
        group: "actions",
        title: pick("新建日常会话", "New Daily Chat"),
        subtitle: pick("在当前项目中开始新的 AI 对话", "Start a new AI conversation in the active project"),
        keywords: "new thread chat 新建 会话 对话",
        icon: <SquarePen size={14} />,
        onSelect: () => {
          setActiveTab("threads");
          startNewThreadDraft();
          onClose();
        },
      },
      {
        id: "act:add-project",
        group: "actions",
        title: pick("添加本地项目文件夹", "Add Local Project Folder"),
        subtitle: pick("选择本地目录并加入侧栏项目列表", "Bind a local directory into the workspace"),
        keywords: "project folder dir add 添加项目 新建项目 目录 文件夹",
        icon: <FolderPlus size={14} />,
        onSelect: () => {
          setAddProjectOpen(true);
          onClose();
        },
      },
      {
        id: "act:shortcuts",
        group: "actions",
        title: shortcutsKey
          ? pick(`键盘快捷键速查 (${shortcutsKey})`, `Keyboard Shortcuts (${shortcutsKey})`)
          : pick("键盘快捷键速查", "Keyboard Shortcuts"),
        subtitle: pick("查看画布撤回、删除、克隆与日常会话全部快捷键", "View all global, canvas, and chat shortcuts"),
        keywords: "shortcuts keymap hotkeys 快捷键 速查",
        icon: <Keyboard size={14} />,
        onSelect: () => {
          setGuideOpen(true, "shortcuts");
          onClose();
        },
      },
      {
        id: "act:usage-board",
        group: "actions",
        title: pick("打开 Token 用量与日额度看板（设置）", "Open Token Usage & Quota Board (Settings)"),
        subtitle: pick("查看活跃热力图、消耗趋势折线、缓存节省与按 API 单价折算", "Inspect activity heatmap, consumption trends, cache savings, and API cost"),
        keywords: "token usage quota heatmap cost price api claudedesk 用量 额度 热力图 折线 折算 价格 看板",
        icon: <BarChart3 size={14} />,
        onSelect: () => {
          try {
            window.sessionStorage.setItem("wf_settings_subtab", "usage");
          } catch {
            // ignore
          }
          setActiveTab("settings");
          window.dispatchEvent(new CustomEvent("wf:open-settings-tab", { detail: "usage" }));
          onClose();
        },
      },
      {
        id: "act:customize-shortcuts",
        group: "actions",
        title: pick("自定义快捷键（设置）", "Customize Shortcuts (Settings)"),
        subtitle: pick("查看、录制修改或恢复全部全局 / 会话 / 画布快捷键", "Record, edit, or reset all keybindings"),
        keywords: "shortcuts keybindings 快捷键 按键 改键 设置",
        icon: <Keyboard size={14} />,
        onSelect: () => {
          try {
            window.sessionStorage.setItem("wf_settings_subtab", "shortcuts");
          } catch {
            // ignore
          }
          setActiveTab("settings");
          window.dispatchEvent(new CustomEvent("wf:open-settings-tab", { detail: "shortcuts" }));
          onClose();
        },
      },
      {
        id: "act:toggle-holiday",
        group: "actions",
        title: (loadUiPrefs().holidayEffects || "auto") !== "off"
          ? pick("关闭节日特效", "Disable Seasonal Effects")
          : pick("开启节日特效", "Enable Seasonal Effects"),
        subtitle: pick("开启后在特定节日期间自动展示节日氛围特效", "Automatically show subtle festive effects on holidays"),
        keywords: "snow christmas holiday santa new year spring lantern 节日 特效",
        icon: <Snowflake size={14} />,
        onSelect: () => {
          const cur = loadUiPrefs();
          const enabled = (cur.holidayEffects || "auto") !== "off";
          saveUiPrefs({ holidayEffects: enabled ? "off" : "auto" });
          onClose();
        },
      },
      {
        id: "act:inbox",
        group: "actions",
        title: pick("打开待办审批", "Open Approvals"),
        subtitle: pick("处理待确认节点、操作授权与优化提案", "Review pending L2 gates, permissions, and proposals"),
        keywords: "inbox approvals gate l2 待办 审批 授权",
        badge: (overview?.inbox_count || 0) > 0 ? String(overview?.inbox_count) : undefined,
        badgeTone: "amber",
        icon: <Inbox size={14} />,
        onSelect: () => {
          setActiveTab("inbox");
          onClose();
        },
      },
      {
        id: "act:studio",
        group: "actions",
        title: pick("打开工作流画布", "Open Workflows"),
        subtitle: pick("可视化编排与运行监控", "Visual workflow DAG editor & live monitor"),
        keywords: "studio workflows dag graph 工作流 画布 编排",
        icon: <Workflow size={14} />,
        onSelect: () => {
          setActiveTab("studio");
          onClose();
        },
      },
      {
        id: "act:programs",
        group: "actions",
        title: pick("打开多工程统筹", "Open Programs"),
        subtitle: pick("跨多个项目统一跟踪进度、代码改动与方案评审", "Coordinate work across multiple repositories"),
        keywords: "programs multi-project board 多工程 统筹 联席评审",
        badge: (overview?.programs_count || 0) > 0 ? String(overview?.programs_count) : undefined,
        icon: <Layers size={14} />,
        onSelect: () => {
          setActiveTab("programs");
          onClose();
        },
      },
      ...workbenchPluginActions,
      {
        id: "act:history",
        group: "actions",
        title: pick("打开运行历史与统计", "Open History"),
        subtitle: pick("查看运行统计、24 小时趋势与执行记录", "Inspect execution runs and 24h metrics"),
        keywords: "history runs stats metrics 运行历史 统计 记录",
        icon: <History size={14} />,
        onSelect: () => {
          setActiveTab("history");
          onClose();
        },
      },
      {
        id: "act:bots",
        group: "actions",
        title: pick("打开自动化任务", "Open Automations"),
        subtitle: pick("管理定时运行、文件监听与消息触发任务", "Manage scheduled, file-watch, and webhook sentinels"),
        keywords: "bots automations cron sentinel 自动化 哨兵 定时",
        icon: <Bot size={14} />,
        onSelect: () => {
          setActiveTab("bots");
          onClose();
        },
      },
      {
        id: "act:memory",
        group: "actions",
        title: pick("打开记忆库", "Open Memory"),
        subtitle: pick("搜索与管理长期项目记忆", "Search and manage shared project memories"),
        keywords: "memory fts knowledge 记忆库 长期记忆",
        icon: <Brain size={14} />,
        onSelect: () => {
          setActiveTab("memory");
          onClose();
        },
      },
      {
        id: "act:plugins",
        group: "actions",
        title: pick("打开引擎与插件", "Open Engines & Plugins"),
        subtitle: pick("检查 AI 引擎登录状态与管理扩展工具", "Manage ACP engines, MCP servers, and plugins"),
        keywords: "plugins engines acp mcp 引擎 插件 工具",
        icon: <Blocks size={14} />,
        onSelect: () => {
          setActiveTab("plugins");
          onClose();
        },
      },
      {
        id: "act:customize-sidebar",
        group: "actions",
        title: t("nav.customizeSidebar"),
        subtitle: pick("配置工作台外置、收纳、隐藏及置顶常用区", "Configure Top / More / Hidden per workbench and Pinned section"),
        keywords: "sidebar workbench customize hide pin fold nav 侧边栏 工作台 自定义 隐藏 收纳 外置 置顶 导航",
        icon: <SlidersHorizontal size={14} />,
        onSelect: () => {
          onClose();
          window.dispatchEvent(new CustomEvent("wf:open-sidebar-customize"));
        },
      },
      {
        id: "act:perf",
        group: "actions",
        title: pick("打开性能调试面板", "Open Performance Monitor"),
        subtitle: perfKey
          ? pick(`查看 Rust 内存、FPS 与慢接口 (${perfKey})`, `Inspect Rust memory, FPS, and slow APIs (${perfKey})`)
          : pick("查看 Rust 内存、FPS 与慢接口", "Inspect Rust memory, FPS, and slow APIs"),
        keywords: "perf hud fps memory slow api 性能 调试 内存",
        icon: <Activity size={14} />,
        onSelect: () => {
          openWindow({
            id: "perf-hud",
            kind: "perf",
            title: isEn
              ? perfKey
                ? `Performance Monitor (${perfKey})`
                : "Performance Monitor"
              : perfKey
                ? `性能调试面板 (${perfKey})`
                : "性能调试面板",
            runId: "",
            w: 680,
            h: 470,
          });
          onClose();
        },
      },
      {
        id: "act:reload-wf",
        group: "actions",
        title: pick("热重载工作流目录", "Reload Workflows Directory"),
        subtitle: pick("重新扫描 workflows/ 声明式图", "Rescan declarative graphs in workflows/"),
        keywords: "reload workflows scan 热重载 工作流",
        icon: <RefreshCw size={14} />,
        onSelect: () => {
          void reloadWorkflows();
          onClose();
        },
      },
      {
        id: "act:toggle-sidebar-mode",
        group: "actions",
        title:
          (loadUiPrefs().sidebarMode || "focus") === "focus"
            ? pick("侧边栏切换为完整控制台", "Switch Sidebar to Full Console")
            : pick("侧边栏切换为专注编码模式", "Switch Sidebar to Focus Mode"),
        subtitle: pick("在精简聚焦与完整工作台导航间一键切换", "Toggle between compact focus mode and full navigation"),
        keywords: "sidebar focus full mode 侧边栏 专注 完整",
        icon: (loadUiPrefs().sidebarMode || "focus") === "focus" ? <LayoutGrid size={14} /> : <Focus size={14} />,
        onSelect: () => {
          const cur = loadUiPrefs().sidebarMode || "focus";
          saveUiPrefs({ sidebarMode: cur === "focus" ? "full" : "focus" });
          onClose();
        },
      },
      ...getHomeLayoutOptions(locale).map((opt) => ({
        id: `act:home-layout:${opt.id}`,
        group: "actions" as const,
        title: pick(`切换新会话布局：${opt.label}`, `Home Layout: ${opt.label}`),
        subtitle: opt.subtitle,
        keywords: `layout 布局 首页 新会话 ${opt.id} ${opt.label} antigravity codex`,
        badge: (loadUiPrefs().homeLayout || "classic") === opt.id ? pick("当前", "Active") : undefined,
        badgeTone: "ok" as const,
        icon: <LayoutGrid size={14} />,
        onSelect: () => {
          saveUiPrefs({ homeLayout: opt.id });
          onClose();
        },
      })),
      {
        id: "act:toggle-trace-mode",
        group: "actions",
        title:
          (loadUiPrefs().traceDisplayMode || "segmented") === "unified"
            ? pick("执行过程切换为分段流式", "Switch Trace Style to Interleaved")
            : pick("执行过程切换为聚合折叠", "Switch Trace Style to Unified Fold"),
        subtitle: pick(
          "在多步流式直出与顶部聚合折叠两种风格间切换",
          "Toggle between interleaved steps and one folded top trace"
        ),
        keywords: "trace style fold interleaved unified 过程 思考 折叠 分段 聚合 流式",
        badge:
          (loadUiPrefs().traceDisplayMode || "segmented") === "unified"
            ? pick("当前：聚合", "Unified")
            : pick("当前：流式", "Interleaved"),
        badgeTone: "muted",
        icon: <Layers size={14} />,
        onSelect: () => {
          const cur = loadUiPrefs().traceDisplayMode || "segmented";
          saveUiPrefs({ traceDisplayMode: cur === "unified" ? "segmented" : "unified" });
          onClose();
        },
      },
      {
        id: "act:toggle-language",
        group: "actions",
        title: isEn ? "Switch Language to 简体中文" : "切换语言为 English",
        subtitle: pick("在中英文界面与 AI 审批说明间即时切换", "Switch UI and AI tool-approval copy between English and Chinese"),
        keywords: "language english chinese i18n locale 语言 英语 中文",
        badge: isEn ? "EN → 中文" : "中文 → EN",
        badgeTone: "muted",
        icon: <Sparkles size={14} />,
        onSelect: () => {
          setUiLocale(isEn ? "zh-CN" : "en-US");
          onClose();
        },
      },
      {
        id: "act:toggle-theme",
        group: "actions",
        title: theme === "dark" ? t("nav.switchLight") : t("nav.switchDark"),
        subtitle: pick("立即应用外观主题", "Apply color mode immediately"),
        icon: theme === "dark" ? <Sun size={14} /> : <Moon size={14} />,
        onSelect: () => {
          onToggleTheme();
          onClose();
        },
      },
    ];
    const actions = actionDefs.filter((it) => match(it.title, it.subtitle, it.keywords));

    const threadItems: SearchItem[] = threads
      .filter((tr) => (q ? true : !archivedSet.has(tr.session_id)))
      .filter((tr) => match(tr.title, tr.session_id, tr.provider_id, tr.project_id ? projMap.get(tr.project_id) : ""))
      .slice(0, q ? 12 : 6)
      .map((tr) => {
        const pName = tr.project_id ? projMap.get(tr.project_id) : "";
        const rel = formatRelativeTimeI18n(tr.updated_at || tr.created_at, locale);
        return {
          id: `thr:${tr.session_id}`,
          group: "threads" as const,
          title: tr.title || pick("未命名会话", "Untitled Chat"),
          subtitle: [pName, shortProvider(tr.provider_id), rel].filter(Boolean).join(" · "),
          badge: archivedSet.has(tr.session_id) ? t("nav.archived") : undefined,
          badgeTone: "muted" as const,
          icon: <MessageSquare size={14} />,
          onSelect: () => {
            setActiveTab("threads");
            selectThread(tr.session_id);
            onClose();
          },
        };
      });

    const workflowItems: SearchItem[] = (overview?.workflows || [])
      .filter((wf) => match(wf.name, wf.id, wf.description, ...(wf.tags || [])))
      .slice(0, q ? 12 : 6)
      .map((wf) => ({
        id: `wf:${wf.id}`,
        group: "workflows" as const,
        title: wf.name,
        subtitle: wf.description || wf.id,
        badge: pick(`${wf.steps?.length || 0} 步`, `${wf.steps?.length || 0} steps`),
        badgeTone: "muted" as const,
        icon: <Workflow size={14} />,
        workflowIdForRun: wf.id,
        onSelect: () => {
          void loadGraph(wf.id);
          setActiveTab("studio");
          onClose();
        },
      }));

    const botItems: SearchItem[] = bots
      .filter((b) => match(b.name, b.id, b.description, b.trigger?.kind, b.target?.workflow_id))
      .slice(0, q ? 10 : 4)
      .map((b) => {
        const on = Boolean(b.effective_enabled ?? b.enabled);
        return {
          id: `bot:${b.id}`,
          group: "bots" as const,
          title: b.name,
          subtitle: b.description || `${b.trigger?.kind || "manual"} → ${b.target?.workflow_id || b.target?.kind}`,
          badge: on ? pick("运行中", "Active") : pick("已暂停", "Paused"),
          badgeTone: on ? "ok" : "muted",
          icon: <Bot size={14} />,
          onSelect: () => {
            focusBot(b.id);
            setActiveTab("bots");
            onClose();
          },
        };
      });

    const messageItems: SearchItem[] = q
      ? messageHits.map((hit) => {
          const roleLabel = hit.role === "user" ? pick("我", "You") : "AI";
          const pName = hit.project_id ? projMap.get(hit.project_id) : "";
          const rel = formatRelativeTimeI18n(hit.created_at, locale);
          const metaSuffix = [pName, rel].filter(Boolean).join(" · ");
          const baseTitle = hit.thread_title || pick("未命名会话", "Untitled Chat");
          return {
            id: `msg:${hit.event_id}`,
            group: "messages" as const,
            title: metaSuffix ? `${baseTitle} · ${metaSuffix}` : baseTitle,
            subtitle: hit.snippet,
            subtitleNode: renderHighlightedSnippet(hit.snippet, query),
            badge: roleLabel,
            badgeTone: hit.role === "user" ? "muted" : "ok",
            icon: <MessageSquare size={14} />,
            onSelect: () => {
              setActiveTab("threads");
              jumpToThreadMessage(
                hit.session_id,
                hit.seq,
                hit.role === "user" ? "user" : "assistant",
                query.trim()
              );
              onClose();
            },
          };
        })
      : [];

    if (q) {
      return [...threadItems, ...messageItems, ...workflowItems, ...botItems, ...actions];
    }
    if (activeTab === "studio") {
      const studioCopilot = actions.filter((a) => a.id === "act:studio-copilot");
      const otherActions = actions.filter((a) => a.id !== "act:studio-copilot");
      return [
        ...studioCopilot,
        ...threadItems.slice(0, 3),
        ...workflowItems.slice(0, 4),
        ...botItems.slice(0, 2),
        ...otherActions.slice(0, 2),
      ];
    }
    return [...threadItems.slice(0, 3), ...workflowItems.slice(0, 4), ...botItems.slice(0, 2), ...actions.slice(0, 3)];
  }, [
    activeTab,
    archivedThreadIds,
    bots,
    focusBot,
    loadGraph,
    jumpToThreadMessage,
    locale,
    messageHits,
    onClose,
    onToggleTheme,
    openWindow,
    overview,
    pick,
    projects,
    query,
    reloadWorkflows,
    selectThread,
    setActiveTab,
    setAddProjectOpen,
    setCommandBarOpen,
    setGuideOpen,
    startNewThreadDraft,
    theme,
    threads,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector(`[data-qidx="${activeIndex}"]`);
    if (activeEl instanceof HTMLElement) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open]);

  if (!open) return null;

  const grouped: Array<{ group: SearchItem["group"]; items: Array<{ item: SearchItem; idx: number }> }> = [];
  const seen = new Map<SearchItem["group"], Array<{ item: SearchItem; idx: number }>>();
  flatItems.forEach((item, idx) => {
    let bucket = seen.get(item.group);
    if (!bucket) {
      bucket = [];
      seen.set(item.group, bucket);
      grouped.push({ group: item.group, items: bucket });
    }
    bucket.push({ item, idx });
  });

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatItems.length > 0) setActiveIndex((i) => (i + 1) % flatItems.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatItems.length > 0) setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      flatItems[activeIndex]?.onSelect();
    }
  };

  return createPortal(
    <div className="ade-qsearch-backdrop" onMouseDown={onClose} role="presentation">
      <div
        className="ade-qsearch-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={pick("全局快捷搜索", "Quick Search")}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="ade-qsearch-input-row">
          <Search size={15} className="ade-qsearch-ico" />
          <input
            ref={inputRef}
            className="ade-qsearch-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("qsearch.placeholder")}
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="ade-qsearch-clear"
              aria-label={t("common.clear")}
              onClick={() => setQuery("")}
            >
              <X size={13} />
            </button>
          )}
          <kbd className="ade-kbd-chip mono">ESC</kbd>
        </div>

        <div ref={listRef} className="ade-qsearch-list">
          {flatItems.length === 0 ? (
            <div className="ade-qsearch-empty">
              {searchingMessages
                ? pick("正在检索消息…", "Searching messages…")
                : t("qsearch.empty")}
            </div>
          ) : (
            grouped.map(({ group, items }) => (
              <div key={group} className="ade-qsearch-group">
                <div className="ade-qsearch-group-label">
                  {group === "actions"
                    ? pick("快捷操作", "Quick Actions")
                    : group === "threads"
                      ? t("qsearch.groupThreads")
                      : group === "messages"
                        ? t("qsearch.groupMessages")
                        : group === "workflows"
                          ? t("qsearch.groupWorkflows")
                          : t("nav.bots")}
                </div>
                {items.map(({ item, idx }) => (
                  <div
                    key={item.id}
                    data-qidx={idx}
                    className={`ade-qsearch-item ${idx === activeIndex ? "is-selected" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={item.onSelect}
                  >
                    <span className="ade-qsearch-item-ico">{item.icon}</span>
                    <div className="ade-qsearch-item-main">
                      <span className="ade-qsearch-item-title">{item.title}</span>
                      {(item.subtitleNode || item.subtitle) && (
                        <span className="ade-qsearch-item-sub">
                          {item.subtitleNode ?? item.subtitle}
                        </span>
                      )}
                    </div>
                    {item.badge && (
                      <span className={`ade-qsearch-badge mono ${item.badgeTone || "muted"}`}>{item.badge}</span>
                    )}
                    {item.workflowIdForRun && (
                      <button
                        type="button"
                        className="ade-qsearch-run-btn"
                        title={t("studio.runBtn")}
                        onClick={(e) => {
                          e.stopPropagation();
                          openLaunchModal(item.workflowIdForRun!);
                          onClose();
                        }}
                      >
                        <Play size={10} />
                        <span>{t("common.run")}</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ))
          )}
          {searchingMessages && flatItems.length > 0 && (
            <div className="ade-qsearch-inline-status">
              {pick("正在搜索消息正文…", "Searching message content…")}
            </div>
          )}
        </div>

        <div className="ade-qsearch-foot">
          <span>
            <kbd className="ade-kbd-chip mono">↑</kbd> <kbd className="ade-kbd-chip mono">↓</kbd> {pick("选择", "Navigate")}
          </span>
          <span>
            <kbd className="ade-kbd-chip mono">
              <CornerDownLeft size={10} />
            </kbd>{" "}
            {t("common.open")}
          </span>
          <span className="ade-qsearch-foot-right">
            {[
              getEffectiveShortcut("global.toggleSidebar", loadUiPrefs().keybindings)
                ? `${formatComboDisplay(getEffectiveShortcut("global.toggleSidebar", loadUiPrefs().keybindings), true)} ${pick("侧栏", "Sidebar")}`
                : "",
              getEffectiveShortcut("global.shortcutsGuide", loadUiPrefs().keybindings)
                ? `${formatComboDisplay(getEffectiveShortcut("global.shortcutsGuide", loadUiPrefs().keybindings), true)} ${pick("快捷键", "Shortcuts")}`
                : "",
              getEffectiveShortcut("studio.copilot", loadUiPrefs().keybindings)
                ? `${pick("画布内 ", "Canvas ")}${formatComboDisplay(getEffectiveShortcut("studio.copilot", loadUiPrefs().keybindings), true)} ${pick("副驾", "Copilot")}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
};
