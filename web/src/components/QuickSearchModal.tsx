import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Blocks,
  Bot,
  Brain,
  CornerDownLeft,
  Focus,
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
  Sparkles,
  SquarePen,
  Sun,
  Workflow,
  X,
} from "lucide-react";
import { makePluginWorkbenchTab, useGraphStore } from "../stores/graphStore";
import { resolveWorkbenchVisible } from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import type { PluginInfo } from "../types";
import { loadUiPrefs, saveUiPrefs } from "../utils/uiPrefs";

interface QuickSearchModalProps {
  open: boolean;
  onClose: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
}

interface SearchItem {
  id: string;
  group: "actions" | "threads" | "workflows" | "bots";
  title: string;
  subtitle?: string;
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
  workflows: "工作流",
  bots: "自动化 Bot",
};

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
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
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
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const setGuideOpen = useWorkbenchStore((s) => s.setGuideOpen);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  const flatItems = useMemo<SearchItem[]>(() => {
    const q = query.trim().toLowerCase();
    const match = (...parts: Array<string | undefined | null>) => {
      if (!q) return true;
      return parts.some((p) => (p || "").toLowerCase().includes(q));
    };

    const projMap = new Map(projects.map((p) => [p.id, p.name]));
    const archivedSet = new Set(archivedThreadIds);

    const workbenchPluginActions: SearchItem[] = ((overview?.plugins || []) as PluginInfo[])
      .filter((p) => resolveWorkbenchVisible(p))
      .sort((a, b) => (a.ui?.nav_order ?? 0) - (b.ui?.nav_order ?? 0))
      .map((p) => {
        const pid = p.tool_id || p.id || "";
        const navLabel = (p.ui?.nav_label || p.label || pid).trim();
        return {
          id: `act:wb-plugin:${pid}`,
          group: "actions" as const,
          title: `打开${navLabel}`,
          subtitle: p.description || "一级工作台扩展插件",
          keywords: pid,
          badge: "工作台",
          badgeTone: "muted" as const,
          icon: <Blocks size={14} />,
          onSelect: () => {
            setActiveTab(makePluginWorkbenchTab(pid));
            onClose();
          },
        };
      });

    const actionDefs: SearchItem[] = [
      ...(activeTab === "studio"
        ? [
            {
              id: "act:studio-copilot",
              group: "actions" as const,
              title: "唤起画布 AI 编排副驾 (Ctrl+I)",
              subtitle: "用自然语言新增、连线或重构当前工作流节点",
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
        title: "新建日常会话",
        subtitle: "在当前项目中开始新的 AI 对话",
        icon: <SquarePen size={14} />,
        onSelect: () => {
          setActiveTab("threads");
          startNewThreadDraft();
          onClose();
        },
      },
      {
        id: "act:shortcuts",
        group: "actions",
        title: "键盘快捷键速查 (Ctrl+/)",
        subtitle: "查看画布撤回、删除、克隆与日常会话全部快捷键",
        icon: <Keyboard size={14} />,
        onSelect: () => {
          setGuideOpen(true, "shortcuts");
          onClose();
        },
      },
      {
        id: "act:inbox",
        group: "actions",
        title: "打开待办审批",
        subtitle: "处理待确认节点、操作授权与优化提案",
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
        title: "打开工作流画布",
        subtitle: "可视化编排与运行监控",
        icon: <Workflow size={14} />,
        onSelect: () => {
          setActiveTab("studio");
          onClose();
        },
      },
      {
        id: "act:programs",
        group: "actions",
        title: "打开多工程统筹",
        subtitle: "跨多个项目统一跟踪进度、代码改动与方案评审",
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
        title: "打开运行历史与统计",
        subtitle: "查看运行统计、24 小时趋势与执行记录",
        icon: <History size={14} />,
        onSelect: () => {
          setActiveTab("history");
          onClose();
        },
      },
      {
        id: "act:bots",
        group: "actions",
        title: "打开自动化任务",
        subtitle: "管理定时运行、文件监听与消息触发任务",
        icon: <Bot size={14} />,
        onSelect: () => {
          setActiveTab("bots");
          onClose();
        },
      },
      {
        id: "act:memory",
        group: "actions",
        title: "打开记忆库",
        subtitle: "搜索与管理长期项目记忆",
        icon: <Brain size={14} />,
        onSelect: () => {
          setActiveTab("memory");
          onClose();
        },
      },
      {
        id: "act:plugins",
        group: "actions",
        title: "打开引擎与插件",
        subtitle: "检查 AI 引擎登录状态与管理扩展工具",
        icon: <Blocks size={14} />,
        onSelect: () => {
          setActiveTab("plugins");
          onClose();
        },
      },
      {
        id: "act:perf",
        group: "actions",
        title: "打开性能调试面板",
        subtitle: "查看 Rust 内存、FPS 与慢接口 (Ctrl+Shift+P)",
        icon: <Activity size={14} />,
        onSelect: () => {
          openWindow({
            id: "perf-hud",
            kind: "perf",
            title: "性能调试面板 (Ctrl+Shift+P)",
            runId: "",
            w: 620,
            h: 470,
          });
          onClose();
        },
      },
      {
        id: "act:reload-wf",
        group: "actions",
        title: "热重载工作流目录",
        subtitle: "重新扫描 workflows/ 声明式图",
        icon: <RefreshCw size={14} />,
        onSelect: () => {
          void reloadWorkflows();
          onClose();
        },
      },
      {
        id: "act:toggle-sidebar-mode",
        group: "actions",
        title: (loadUiPrefs().sidebarMode || "focus") === "focus" ? "侧边栏切换为完整控制台" : "侧边栏切换为专注编码模式",
        subtitle: "在精简聚焦与完整工作台导航间一键切换",
        icon: (loadUiPrefs().sidebarMode || "focus") === "focus" ? <LayoutGrid size={14} /> : <Focus size={14} />,
        onSelect: () => {
          const cur = loadUiPrefs().sidebarMode || "focus";
          saveUiPrefs({ sidebarMode: cur === "focus" ? "full" : "focus" });
          onClose();
        },
      },
      {
        id: "act:toggle-theme",
        group: "actions",
        title: theme === "dark" ? "切换为浅色主题" : "切换为深色主题",
        subtitle: "立即应用外观主题",
        icon: theme === "dark" ? <Sun size={14} /> : <Moon size={14} />,
        onSelect: () => {
          onToggleTheme();
          onClose();
        },
      },
    ];
    const actions = actionDefs.filter((it) => match(it.title, it.subtitle, it.keywords));

    const threadItems: SearchItem[] = threads
      .filter((t) => (q ? true : !archivedSet.has(t.session_id)))
      .filter((t) => match(t.title, t.session_id, t.provider_id, t.project_id ? projMap.get(t.project_id) : ""))
      .slice(0, q ? 12 : 6)
      .map((t) => {
        const pName = t.project_id ? projMap.get(t.project_id) : "";
        const rel = formatRelativeTime(t.updated_at || t.created_at);
        return {
          id: `thr:${t.session_id}`,
          group: "threads" as const,
          title: t.title || "未命名会话",
          subtitle: [pName, shortProvider(t.provider_id), rel].filter(Boolean).join(" · "),
          badge: archivedSet.has(t.session_id) ? "已归档" : undefined,
          badgeTone: "muted" as const,
          icon: <MessageSquare size={14} />,
          onSelect: () => {
            setActiveTab("threads");
            selectThread(t.session_id);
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
        badge: `${wf.steps?.length || 0} 步`,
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
          badge: on ? "运行中" : "已暂停",
          badgeTone: on ? "ok" : "muted",
          icon: <Bot size={14} />,
          onSelect: () => {
            focusBot(b.id);
            setActiveTab("bots");
            onClose();
          },
        };
      });

    if (q) {
      return [...threadItems, ...workflowItems, ...botItems, ...actions];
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
    onClose,
    onToggleTheme,
    openWindow,
    overview,
    projects,
    query,
    reloadWorkflows,
    selectThread,
    setActiveTab,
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
        aria-label="全局快捷搜索"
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
            placeholder="搜索会话、工作流、Bot 或快捷操作…"
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="ade-qsearch-clear"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X size={13} />
            </button>
          )}
          <kbd className="ade-kbd-chip mono">ESC</kbd>
        </div>

        <div ref={listRef} className="ade-qsearch-list">
          {flatItems.length === 0 ? (
            <div className="ade-qsearch-empty">未找到与「{query.trim()}」匹配的条目</div>
          ) : (
            grouped.map(({ group, items }) => (
              <div key={group} className="ade-qsearch-group">
                <div className="ade-qsearch-group-label">{GROUP_LABELS[group]}</div>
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
                      {item.subtitle && <span className="ade-qsearch-item-sub">{item.subtitle}</span>}
                    </div>
                    {item.badge && (
                      <span className={`ade-qsearch-badge mono ${item.badgeTone || "muted"}`}>{item.badge}</span>
                    )}
                    {item.workflowIdForRun && (
                      <button
                        type="button"
                        className="ade-qsearch-run-btn"
                        title="直接启动此工作流"
                        onClick={(e) => {
                          e.stopPropagation();
                          openLaunchModal(item.workflowIdForRun!);
                          onClose();
                        }}
                      >
                        <Play size={10} />
                        <span>运行</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>

        <div className="ade-qsearch-foot">
          <span>
            <kbd className="ade-kbd-chip mono">↑</kbd> <kbd className="ade-kbd-chip mono">↓</kbd> 选择
          </span>
          <span>
            <kbd className="ade-kbd-chip mono">
              <CornerDownLeft size={10} />
            </kbd>{" "}
            打开
          </span>
          <span className="ade-qsearch-foot-right">Ctrl+B 侧栏 · Ctrl+/ 快捷键 · 画布内 Ctrl+I 副驾</span>
        </div>
      </div>
    </div>,
    document.body
  );
};
