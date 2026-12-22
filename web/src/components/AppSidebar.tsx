import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Archive,
  ArchiveRestore,
  Blocks,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FolderGit2,
  FolderPlus,
  FolderSearch,
  FolderX,
  GitBranch,
  HelpCircle,
  History,
  Inbox,
  Layers,
  Loader2,
  Lock,
  Moon,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Search,
  Settings,
  Shield,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Sun,
  Trash2,
  Webhook,
  Workflow,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { loadUiPrefs, subscribeUiPrefs } from "../utils/uiPrefs";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { NO_PROJECT_ID, useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import type { BotInfo, SupervisorSessionSummary, WorkflowMeta } from "../types";

interface AppSidebarProps {
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onOpenQuickSearch: () => void;
}

type PinnedKey = string; // "bot:<id>" | "wf:<id>"

const PINNED_ITEMS_KEY = "wf_sidebar_pinned_items_v1";
const PREFERRED_WF_ORDER = ["quickstart_demo", "pr_code_audit", "research_swarm_report"];

function loadPinnedKeys(): PinnedKey[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PINNED_ITEMS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((x): x is string => typeof x === "string" && (x.startsWith("bot:") || x.startsWith("wf:")));
  } catch {
    return null;
  }
}

function savePinnedKeys(keys: PinnedKey[]) {
  try {
    window.localStorage.setItem(PINNED_ITEMS_KEY, JSON.stringify(keys));
  } catch {
    // ignore storage errors
  }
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

type ThreadActivityKey = "running" | "warn" | "error" | "online" | "idle";

interface ThreadStatusMeta {
  key: ThreadActivityKey;
  dotClass: string;
  label: string | null;
  tooltip: string;
}

function getThreadStatus(t: SupervisorSessionSummary): ThreadStatusMeta {
  const st = String(t.status || "").toUpperCase();
  if (st === "RUNNING") {
    return {
      key: "running",
      dotClass: "running",
      label: "运行中",
      tooltip: "运行中 — AI 正在思考、生成回复或调用工具",
    };
  }
  if (st === "WAITING_PERMISSION") {
    return {
      key: "warn",
      dotClass: "warn",
      label: "待授权",
      tooltip: "等待人工授权 — ACP 工具调用等待确认",
    };
  }
  if (st === "ERROR") {
    return {
      key: "error",
      dotClass: "error",
      label: "异常",
      tooltip: "会话异常 — ACP 连接或执行失败，点击查看详情",
    };
  }
  if (t.is_live || st === "READY") {
    return {
      key: "online",
      dotClass: "online",
      label: "在线",
      tooltip: "ACP 进程在线待命 — 热连接已保持，发消息即时响应",
    };
  }
  return {
    key: "idle",
    dotClass: "",
    label: null,
    tooltip: "ACP 进程休眠 — 点击顶部「待连接」或发消息自动唤醒",
  };
}

function shortProvider(pid?: string): string {
  if (!pid) return "acp";
  return pid.replace(/-acp$/i, "");
}

function getBotIcon(bot: BotInfo): React.ReactNode {
  const tk = String(bot.trigger?.kind || "manual").toLowerCase();
  if (tk === "cron") return <Clock size={13} />;
  if (tk === "file_watch") return <FolderSearch size={13} />;
  if (tk === "git_watch") return <GitBranch size={13} />;
  if (tk === "webhook") return <Webhook size={13} />;
  return <Bot size={13} />;
}

function getWorkflowIcon(wf: WorkflowMeta): React.ReactNode {
  const tags = wf.tags || [];
  const steps = wf.steps || [];
  if (
    tags.some((t) => /swarm|bot|multi.?agent/i.test(t)) ||
    steps.some((s) => String(s.kind || "").toLowerCase() === "bot_unit")
  ) {
    return <Bot size={13} />;
  }
  if (
    Boolean(wf.has_ai_nodes) ||
    steps.some((s) => {
      const k = String(s.kind || "").toLowerCase();
      return k === "agent_skill" || k === "agent_router";
    })
  ) {
    return <Sparkles size={13} />;
  }
  return <Workflow size={13} />;
}

export const AppSidebar: React.FC<AppSidebarProps> = ({ theme, onToggleTheme, onOpenQuickSearch }) => {
  const brandGradId = `ade-brand-bg-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const loadGraph = useGraphStore((s) => s.loadGraph);

  const overview = useRunStore((s) => s.overview);
  const overviewError = useRunStore((s) => s.overviewError);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const runs = useRunStore((s) => s.runs);
  const runsTotal = useRunStore((s) => s.runsTotal);
  const bots = useRunStore((s) => s.bots);
  const botFeed = useRunStore((s) => s.botFeed);
  const toggleBotEnabled = useRunStore((s) => s.toggleBotEnabled);
  const focusedBotId = useRunStore((s) => s.focusedBotId);
  const focusBot = useRunStore((s) => s.focusBot);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const viewMode = useRunStore((s) => s.viewMode);
  const setViewMode = useRunStore((s) => s.setViewMode);
  const sseConnected = useRunStore((s) => s.sseConnected);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);
  const [showSidebarPerfHud, setShowSidebarPerfHud] = useState<boolean>(() => Boolean(loadUiPrefs().showSidebarPerfHud));
  const [privacyEnabled, setPrivacyEnabled] = useState<boolean>(true);
  const [togglingPrivacy, setTogglingPrivacy] = useState<boolean>(false);

  useEffect(() => subscribeUiPrefs((next) => setShowSidebarPerfHud(Boolean(next.showSidebarPerfHud))), []);

  useEffect(() => {
    void api
      .getSettings()
      .then((res) => {
        if (typeof res?.privacy?.enabled === "boolean") {
          setPrivacyEnabled(res.privacy.enabled);
        }
      })
      .catch(() => {});
    const onPrivacyUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ enabled?: boolean }>).detail;
      if (typeof detail?.enabled === "boolean") {
        setPrivacyEnabled(detail.enabled);
      }
    };
    window.addEventListener("wf:privacy-updated", onPrivacyUpdated);
    return () => window.removeEventListener("wf:privacy-updated", onPrivacyUpdated);
  }, []);

  const handleTogglePrivacy = async () => {
    if (togglingPrivacy) return;
    const next = !privacyEnabled;
    setTogglingPrivacy(true);
    setPrivacyEnabled(next);
    try {
      await api.updateSettings({ privacy: { enabled: next } });
      window.dispatchEvent(new CustomEvent("wf:privacy-updated", { detail: { enabled: next } }));
      showToast(
        next
          ? "隐私门禁已开启：AI 视图与外发消息将自动脱敏"
          : "隐私门禁已关闭：可随时再次点击开启",
        next ? "ok" : "info"
      );
    } catch (err: any) {
      setPrivacyEnabled(!next);
      showToast(err?.message || "切换隐私门禁失败", "error");
    } finally {
      setTogglingPrivacy(false);
    }
  };

  const projects = useWorkbenchStore((s) => s.projects);
  const threads = useWorkbenchStore((s) => s.threads);
  const pinnedThreadIds = useWorkbenchStore((s) => s.pinnedThreadIds);
  const archivedThreadIds = useWorkbenchStore((s) => s.archivedThreadIds);
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const renameThread = useWorkbenchStore((s) => s.renameThread);
  const deleteThread = useWorkbenchStore((s) => s.deleteThread);
  const togglePinThread = useWorkbenchStore((s) => s.togglePinThread);
  const toggleArchiveThread = useWorkbenchStore((s) => s.toggleArchiveThread);
  const addProject = useWorkbenchStore((s) => s.addProject);
  const setGuideOpen = useWorkbenchStore((s) => s.setGuideOpen);

  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [pinnedSectionCollapsed, setPinnedSectionCollapsed] = useState(false);
  const [pinPickerOpen, setPinPickerOpen] = useState(false);
  const [customPinnedKeys, setCustomPinnedKeys] = useState<PinnedKey[] | null>(() => loadPinnedKeys());
  const [archivedCollapsed, setArchivedCollapsed] = useState(true);
  const [menuState, setMenuState] = useState<{ thread: SupervisorSessionSummary; x: number; y: number } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pinPickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuState) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuState(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuState(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuState]);

  useEffect(() => {
    if (!pinPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pinPickerRef.current && !pinPickerRef.current.contains(e.target as Node)) {
        setPinPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPinPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pinPickerOpen]);

  const handleCommitRename = async (sessionId: string) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next) return;
    const ok = await renameThread(sessionId, next);
    if (ok) showToast("已重命名会话", "ok");
  };

  const handleCopyThread = async (t: SupervisorSessionSummary) => {
    setMenuState(null);
    try {
      const res = await api.getSession(t.session_id);
      const msgs = (res.messages || []) as Array<{ role?: string; content?: string }>;
      const md = msgs
        .filter((m) => m.content && (m.role === "user" || m.role === "assistant"))
        .map((m) => `### ${m.role === "user" ? "User" : shortProvider(t.provider_id)}\n\n${m.content}`)
        .join("\n\n---\n\n");
      await navigator.clipboard.writeText(md || t.title || t.session_id);
      showToast("已复制会话 Markdown 记录", "ok");
    } catch {
      showToast("复制会话内容失败", "error");
    }
  };

  const inboxCount = overview?.inbox_count || 0;
  const pendingProposals = overview?.pending_proposals || 0;
  const locksCount = overview?.locks?.length || 0;
  const workflows = overview?.workflows || [];
  const workflowsCount = workflows.length;
  const programsCount = overview?.programs_count || 0;
  const botsCount = Math.max(overview?.bots_count || 0, bots.length);
  const plugins = (overview?.plugins || []).filter((p) => (p.tool_id || p.id) !== "orlo-runtime");
  const onlinePlugins = plugins.filter((p) => {
    const st = String(p.live_status || p.status || "").toUpperCase();
    return st === "ONLINE" || st === "READY";
  }).length;
  const availableProviders = (overview?.acp_providers || []).filter(
    (p) => p.available && !String(p.provider_id || p.id || "").toLowerCase().includes("mock")
  ).length;

  const groupedThreads = useMemo(() => {
    const pinnedSet = new Set(pinnedThreadIds);
    const archivedSet = new Set(archivedThreadIds);
    const byProject = new Map<string, SupervisorSessionSummary[]>();
    const ungrouped: SupervisorSessionSummary[] = [];
    const archived: SupervisorSessionSummary[] = [];
    const projIds = new Set(projects.map((p) => p.id));

    for (const p of projects) byProject.set(p.id, []);
    for (const t of threads) {
      if (archivedSet.has(t.session_id)) {
        archived.push(t);
        continue;
      }
      if (t.project_id && projIds.has(t.project_id)) {
        byProject.get(t.project_id)!.push(t);
      } else {
        ungrouped.push(t);
      }
    }
    const sortPinnedFirst = (list: SupervisorSessionSummary[]) =>
      list.sort((a, b) => Number(pinnedSet.has(b.session_id)) - Number(pinnedSet.has(a.session_id)));
    for (const list of byProject.values()) sortPinnedFirst(list);
    sortPinnedFirst(ungrouped);
    return { byProject, ungrouped, archived, pinnedSet, archivedSet };
  }, [projects, threads, pinnedThreadIds, archivedThreadIds]);

  const threadActivity = useMemo(() => {
    let running = 0;
    let warn = 0;
    let online = 0;
    for (const t of threads) {
      if (groupedThreads.archivedSet.has(t.session_id)) continue;
      const k = getThreadStatus(t).key;
      if (k === "running") running += 1;
      else if (k === "warn") warn += 1;
      else if (k === "online") online += 1;
    }
    return { running, warn, online };
  }, [threads, groupedThreads.archivedSet]);

  const workflowRunCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of runs) {
      map.set(r.workflow_id, (map.get(r.workflow_id) || 0) + 1);
    }
    return map;
  }, [runs]);

  const botRunCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of bots) {
      map.set(b.id, Math.max(b.today_hits || 0, b.recent_runs?.length || 0));
    }
    const feedCounts = new Map<string, number>();
    for (const fr of botFeed) {
      feedCounts.set(fr.bot_id, (feedCounts.get(fr.bot_id) || 0) + 1);
    }
    for (const [bid, cnt] of feedCounts.entries()) {
      map.set(bid, Math.max(map.get(bid) || 0, cnt));
    }
    return map;
  }, [bots, botFeed]);

  const pinnedItems = useMemo(() => {
    const botMap = new Map(bots.map((b) => [b.id, b]));
    const wfMap = new Map(workflows.map((w) => [w.id, w]));

    const resolved: Array<{ key: PinnedKey; kind: "bot"; bot: BotInfo } | { key: PinnedKey; kind: "wf"; wf: WorkflowMeta }> = [];
    if (customPinnedKeys !== null) {
      for (const key of customPinnedKeys) {
        if (key.startsWith("bot:")) {
          const b = botMap.get(key.slice(4));
          if (b) resolved.push({ key, kind: "bot", bot: b });
        } else if (key.startsWith("wf:")) {
          const w = wfMap.get(key.slice(3));
          if (w) resolved.push({ key, kind: "wf", wf: w });
        }
      }
      return resolved;
    }

    const orderedWfs = [
      ...PREFERRED_WF_ORDER.map((id) => wfMap.get(id)).filter((w): w is WorkflowMeta => Boolean(w)),
      ...workflows.filter((w) => !PREFERRED_WF_ORDER.includes(w.id)),
    ];
    for (const w of orderedWfs) {
      if (resolved.length >= 3) break;
      resolved.push({ key: `wf:${w.id}`, kind: "wf", wf: w });
    }
    const sortedBots = [...bots].sort((a, b) => {
      const ae = Number(Boolean(a.effective_enabled ?? a.enabled));
      const be = Number(Boolean(b.effective_enabled ?? b.enabled));
      if (ae !== be) return be - ae;
      return (botRunCounts.get(b.id) || 0) - (botRunCounts.get(a.id) || 0);
    });
    for (const b of sortedBots) {
      if (resolved.length >= 3) break;
      resolved.push({ key: `bot:${b.id}`, kind: "bot", bot: b });
    }
    return resolved;
  }, [bots, workflows, customPinnedKeys, botRunCounts]);

  const activePinnedKeySet = useMemo(() => new Set(pinnedItems.map((it) => it.key)), [pinnedItems]);

  const togglePinnedKey = (key: PinnedKey) => {
    const base = customPinnedKeys !== null ? [...customPinnedKeys] : pinnedItems.map((it) => it.key);
    const next = base.includes(key) ? base.filter((k) => k !== key) : [...base, key];
    setCustomPinnedKeys(next);
    savePinnedKeys(next);
  };

  const resetPinnedKeys = () => {
    setCustomPinnedKeys(null);
    try {
      window.localStorage.removeItem(PINNED_ITEMS_KEY);
    } catch {
      // ignore
    }
  };

  const health24h = useMemo(() => {
    const startMs = Date.now() - 24 * 3600_000;
    let total24h = 0;
    let totalWarn = 0;
    let totalErr = 0;

    const record = (iso?: string, statusRaw?: string) => {
      if (!iso) return;
      const ts = Date.parse(iso);
      if (Number.isNaN(ts) || ts < startMs) return;
      const st = String(statusRaw || "").toUpperCase();
      total24h += 1;
      if (st === "FAILED" || st === "REJECTED" || st === "ERROR") {
        totalErr += 1;
      } else if (st === "WAITING_AI" || st === "WAITING_HUMAN" || st === "RETRY" || st === "SKIPPED") {
        totalWarn += 1;
      }
    };

    for (const r of runs) record(r.created_at, r.status);
    for (const br of botFeed) record(br.created_at, br.status);

    const attentionCount = totalWarn + totalErr;

    let state: "ok" | "warn" | "err" = "ok";
    let statusLabel = "系统健康";
    if (overviewError || totalErr > 0) {
      state = "err";
      statusLabel = "异常";
    } else if (inboxCount > 0 || attentionCount > 0 || !sseConnected) {
      state = "warn";
      statusLabel = inboxCount > 0 ? "待处理" : !sseConnected ? "重连中" : "需关注";
    }

    return { total24h, attentionCount, state, statusLabel };
  }, [runs, botFeed, overviewError, inboxCount, sseConnected]);

  const handleAddProject = () => {
    openFsPicker({
      title: "选择本地项目目录添加到工作台",
      mode: "dir",
      onPick: async (pickedPath) => {
        const norm = pickedPath.replace(/\\/g, "/");
        const name = norm.split("/").filter(Boolean).pop() || "Local Project";
        const created = await addProject({ path: pickedPath, name });
        if (created) {
          showToast(`已添加项目：${created.name}`, "ok");
          setActiveTab("threads");
          startNewThreadDraft(created.id);
        } else {
          showToast("添加项目失败，请确认目录存在", "error");
        }
      },
    });
  };

  const renderThreadRow = (t: SupervisorSessionSummary, archived = false) => {
    const isActive = activeTab === "threads" && activeThreadId === t.session_id;
    const isPinned = groupedThreads.pinnedSet.has(t.session_id);
    const isMenuOpen = menuState?.thread.session_id === t.session_id;
    const st = getThreadStatus(t);
    return (
      <div
        key={t.session_id}
        className={`ade-thread-item ${archived ? "is-archived" : ""} ${isActive ? "active" : ""} ${isMenuOpen ? "menu-open" : ""} is-state-${st.key}`}
        onClick={() => {
          if (renamingId === t.session_id) return;
          setActiveTab("threads");
          selectThread(t.session_id);
        }}
      >
        <span className="ade-thread-status-ico" title={st.tooltip} aria-label={st.tooltip}>
          {st.key === "running" ? (
            <Loader2 size={11} className="ade-thread-spinner spin" />
          ) : (
            <span className={`dot ${st.dotClass}`} style={{ width: 6, height: 6 }} />
          )}
        </span>
        <div className="ade-thread-main">
          {renamingId === t.session_id && !archived ? (
            <input
              className="ade-thread-rename-input"
              autoFocus
              value={renameDraft}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void handleCommitRename(t.session_id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCommitRename(t.session_id);
                if (e.key === "Escape") setRenamingId(null);
              }}
            />
          ) : (
            <div className="ade-thread-title" title={t.title || t.session_id}>
              {!archived && isPinned && <Pin size={10} className="ade-thread-pin-ico" />}
              <span>{t.title || "未命名会话"}</span>
            </div>
          )}
          <div className="ade-thread-meta">
            <span className="mono">{shortProvider(t.provider_id)}</span>
            {st.label && (
              <span className={`ade-thread-state is-${st.key}`} title={st.tooltip}>
                {st.label}
              </span>
            )}
            {t.worktree_path && !archived && (
              <span className="ade-wt-tag" title={t.worktree_path}>
                <GitBranch size={10} />
                <span>WT</span>
              </span>
            )}
            <span>{formatRelativeTime(t.updated_at || t.created_at)}</span>
          </div>
        </div>
        <div className="ade-thread-actions">
          <button
            type="button"
            className="ade-thread-act-btn"
            title={archived ? "取消归档" : "归档会话"}
            onClick={(e) => {
              e.stopPropagation();
              toggleArchiveThread(t.session_id);
              showToast(archived ? "已恢复会话" : "已归档会话", archived ? "ok" : "info");
            }}
          >
            {archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
          </button>
          <button
            type="button"
            className="ade-thread-act-btn"
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              setMenuState(
                isMenuOpen
                  ? null
                  : { thread: t, x: rect.right + 4, y: Math.min(rect.top, window.innerHeight - 230) }
              );
            }}
          >
            <MoreVertical size={12} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <aside className={`ade-sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
      {/* Collapsed Icon Rail Layer */}
      <div className="ade-sidebar-collapsed-layer" aria-hidden={!sidebarCollapsed}>
        <div className="ade-sidebar-top collapsed">
          <button
            type="button"
            className="ade-icon-btn ade-sidebar-toggle-btn"
            title="展开侧边栏"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setSidebarCollapsed(false)}
          >
            <PanelLeftOpen size={16} />
          </button>
          <button
            type="button"
            className="ade-icon-btn primary"
            title="新建日常会话"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => {
              setActiveTab("threads");
              startNewThreadDraft();
            }}
          >
            <SquarePen size={15} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title="快捷搜索 (Ctrl+K)"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={onOpenQuickSearch}
          >
            <Search size={15} />
          </button>
        </div>

        <nav className="ade-rail-icons">
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "inbox" ? "active" : ""}`}
            title={`待办审批${inboxCount ? ` (${inboxCount})` : ""}`}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("inbox")}
          >
            <Inbox size={16} />
            {inboxCount > 0 && <span className="ade-icon-badge">{inboxCount}</span>}
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "studio" ? "active" : ""}`}
            title="工作流"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("studio")}
          >
            <Workflow size={16} />
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "programs" ? "active" : ""}`}
            title="多工程统筹"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("programs")}
          >
            <Layers size={16} />
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "history" ? "active" : ""}`}
            title="运行历史与统计"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("history")}
          >
            <History size={16} />
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "bots" ? "active" : ""}`}
            title="自动化"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("bots")}
          >
            <Bot size={16} />
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "plugins" ? "active" : ""}`}
            title="引擎与插件"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("plugins")}
          >
            <Blocks size={16} />
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "memory" ? "active" : ""}`}
            title="记忆库"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("memory")}
          >
            <Brain size={16} />
          </button>
        </nav>

        <div className="ade-sidebar-bottom collapsed">
          <button
            type="button"
            className="ade-icon-btn"
            style={{ color: privacyEnabled ? "var(--emerald)" : "var(--amber)" }}
            title={privacyEnabled ? "隐私门禁已开启（点击快捷关闭）" : "隐私门禁已关闭（点击快捷开启）"}
            disabled={togglingPrivacy}
            aria-pressed={privacyEnabled}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => void handleTogglePrivacy()}
          >
            {privacyEnabled ? <Shield size={15} /> : <ShieldOff size={15} />}
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "settings" ? "active" : ""}`}
            title="设置与日志"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("settings")}
          >
            <Settings size={15} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title="功能说明与快速上手"
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setGuideOpen(true)}
          >
            <HelpCircle size={15} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title={theme === "dark" ? "切换浅色主题" : "切换深色主题"}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={onToggleTheme}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </div>

      {/* Expanded Full Sidebar Layer */}
      <div className="ade-sidebar-expanded-layer" aria-hidden={sidebarCollapsed}>
        {/* 1. Compact Brand Header + Quick Create (+) + Collapse */}
        <div className="ade-sidebar-top">
          <div className="ade-brand" onClick={() => setActiveTab("threads")}>
            <span className="ade-brand-mark" aria-hidden="true">
              <svg viewBox="0 0 64 64" width="26" height="26" fill="none" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <linearGradient id={brandGradId} x1="3" y1="3" x2="61" y2="61" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="#faf8f4" />
                    <stop offset="100%" stopColor="#efece5" />
                  </linearGradient>
                </defs>
                <rect x="3" y="3" width="58" height="58" rx="14.5" fill={`url(#${brandGradId})`} stroke="rgba(15,23,42,0.14)" strokeWidth="1.2" />
                <path d="M17.3 20.2L29.1 32L17.3 43.8" stroke="#111317" strokeWidth="5.6" strokeLinecap="butt" strokeLinejoin="miter" />
                <path d="M23.7 26.6A12.16 12.16 0 1 1 27.1 41.6" stroke="#111317" strokeWidth="5.6" strokeLinecap="butt" />
                <circle cx="46.7" cy="32" r="4.65" fill="#111317" />
              </svg>
            </span>
            <span className="ade-brand-title">Orlo</span>
            <span
              className={`ade-brand-badge mono ${overviewError ? "is-error" : ""}`}
              title={overviewError ? `加载概览失败：${overviewError}（点击重试）` : `${availableProviders} 个 ACP 引擎可用`}
              onClick={(e) => {
                if (overviewError) {
                  e.stopPropagation();
                  void refreshOverview();
                }
              }}
            >
              {overviewError ? (
                "重试"
              ) : (
                <>
                  {availableProviders > 0 && <span className="ade-brand-badge-dot" aria-hidden="true" />}
                  <span>{availableProviders} ACP</span>
                </>
              )}
            </span>
          </div>
          <div className="ade-top-actions">
            <button
              type="button"
              className="ade-icon-btn sm ade-top-search-btn"
              title="全局搜索 (Ctrl+K)"
              aria-label="全局搜索 (Ctrl+K)"
              onClick={onOpenQuickSearch}
            >
              <Search size={14} />
            </button>
            <button
              type="button"
              className="ade-icon-btn sm ade-sidebar-toggle-btn"
              title="收起侧边栏"
              tabIndex={sidebarCollapsed ? -1 : 0}
              onClick={() => setSidebarCollapsed(true)}
            >
              <PanelLeftClose size={14} />
            </button>
          </div>
        </div>

        {/* 2. Prominent New Conversation Primary Action */}
        <div className="ade-new-thread-wrap">
          <button
            type="button"
            className="ade-new-thread-btn"
            onClick={() => {
              setActiveTab("threads");
              startNewThreadDraft();
            }}
          >
            <SquarePen size={14} className="ade-new-thread-ico" />
            <span>新建会话</span>
            <Plus size={13} className="ade-new-thread-plus" aria-hidden="true" />
          </button>
        </div>

        {/* 3. Primary Navigation */}
        <nav className="ade-nav-section" aria-label="主导航">
          <button
            type="button"
            className={`ade-nav-item ${activeTab === "inbox" ? "active" : ""}`}
            onClick={() => setActiveTab("inbox")}
          >
            <Inbox size={14} />
            <span>待办审批</span>
            {inboxCount > 0 && <span className="ade-nav-pill amber mono">{inboxCount}</span>}
          </button>

          <button
            type="button"
            className={`ade-nav-item ${activeTab === "studio" ? "active" : ""}`}
            onClick={() => setActiveTab("studio")}
          >
            <Workflow size={14} />
            <span>工作流</span>
            <span className="ade-nav-count mono">{workflowsCount}</span>
          </button>

          <button
            type="button"
            className={`ade-nav-item ${activeTab === "programs" ? "active" : ""}`}
            onClick={() => setActiveTab("programs")}
          >
            <Layers size={14} />
            <span>多工程统筹</span>
            <span className="ade-nav-count mono">{programsCount}</span>
          </button>

          <button
            type="button"
            className={`ade-nav-item ${activeTab === "history" ? "active" : ""}`}
            onClick={() => setActiveTab("history")}
          >
            <History size={14} />
            <span>运行历史</span>
            <span className="ade-nav-count mono">{(runsTotal || runs.length) + botFeed.length}</span>
          </button>

          <button
            type="button"
            className={`ade-nav-item ${activeTab === "bots" ? "active" : ""}`}
            onClick={() => setActiveTab("bots")}
          >
            <Bot size={14} />
            <span>自动化</span>
            <span className="ade-nav-count mono">{botsCount}</span>
          </button>

          <button
            type="button"
            className={`ade-nav-item ${activeTab === "plugins" ? "active" : ""}`}
            onClick={() => setActiveTab("plugins")}
          >
            <Blocks size={14} />
            <span>引擎与插件</span>
            <span className="ade-nav-count mono">
              {onlinePlugins}/{plugins.length}
            </span>
          </button>
        </nav>

        {/* 4. Scrollable Middle Area: Projects/Threads + Pinned Micro-Cards */}
        <div className="ade-tree-section">
          <div className="ade-tree-scroll">
            {/* Part A: Projects & Daily Threads */}
            <div className="ade-section-head">
              <div className="ade-section-head-left">
                <span>项目与会话</span>
                {threadActivity.running > 0 ? (
                  <span
                    className="ade-section-live-pill is-running"
                    title={`${threadActivity.running} 个会话运行中${threadActivity.warn ? ` · ${threadActivity.warn} 个待授权` : ""}${threadActivity.online ? ` · ${threadActivity.online} 个在线待命` : ""}`}
                  >
                    <Loader2 size={9} className="spin" />
                    <span>{threadActivity.running} 运行中</span>
                  </span>
                ) : threadActivity.warn > 0 ? (
                  <span
                    className="ade-section-live-pill is-warn"
                    title={`${threadActivity.warn} 个会话等待工具授权`}
                  >
                    <span>{threadActivity.warn} 待授权</span>
                  </span>
                ) : threadActivity.online > 0 ? (
                  <span
                    className="ade-section-live-pill is-online"
                    title={`${threadActivity.online} 个会话 ACP 进程在线待命`}
                  >
                    <span>{threadActivity.online} 在线</span>
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                className="ade-mini-action"
                title="添加本地目录作为项目"
                onClick={handleAddProject}
              >
                <FolderPlus size={13} />
              </button>
            </div>

            {projects.map((proj) => {
              const pThreads = groupedThreads.byProject.get(proj.id) || [];
              const isCollapsed = !!collapsedProjects[proj.id];
              const isProjSelected = selectedProjectId === proj.id && activeTab === "threads";
              const projHasRunning = pThreads.some((t) => getThreadStatus(t).key === "running");
              const projHasWarn = !projHasRunning && pThreads.some((t) => getThreadStatus(t).key === "warn");
              const projHasOnline = !projHasRunning && !projHasWarn && pThreads.some((t) => getThreadStatus(t).key === "online");
              return (
                <div key={proj.id} className="ade-project-group">
                  <div className={`ade-project-row ${isProjSelected ? "selected" : ""}`}>
                    <button
                      type="button"
                      className="ade-project-toggle"
                      onClick={() =>
                        setCollapsedProjects((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }))
                      }
                    >
                      {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      <FolderGit2 size={13} className="ade-project-ico" />
                      <span className="ade-project-name" title={proj.path}>
                        {proj.name}
                      </span>
                      {isCollapsed && (projHasRunning || projHasWarn || projHasOnline) && (
                        <span
                          className="ade-project-live-ico"
                          title={
                            projHasRunning
                              ? "该项目下有正在运行的会话"
                              : projHasWarn
                                ? "该项目下有等待授权的会话"
                                : "该项目下有在线的 ACP 会话"
                          }
                        >
                          {projHasRunning ? (
                            <Loader2 size={10} className="ade-thread-spinner spin" />
                          ) : (
                            <span
                              className={`dot ${projHasWarn ? "warn" : "online"}`}
                              style={{ width: 6, height: 6 }}
                            />
                          )}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="ade-project-add"
                      title={`在 ${proj.name} 中新建会话`}
                      onClick={() => {
                        setActiveTab("threads");
                        startNewThreadDraft(proj.id);
                      }}
                    >
                      <Plus size={12} />
                    </button>
                  </div>

                  {!isCollapsed && (
                    <div className="ade-thread-list">
                      {pThreads.length === 0 ? (
                        <div className="ade-thread-empty">暂无会话，点 + 开始</div>
                      ) : (
                        pThreads.map((t) => renderThreadRow(t, false))
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {groupedThreads.ungrouped.length > 0 && (
              <div className="ade-project-group">
                <div className={`ade-project-row ${selectedProjectId === NO_PROJECT_ID && activeTab === "threads" ? "selected" : ""}`}>
                  <div className="ade-project-toggle" style={{ cursor: "default" }}>
                    <FolderX size={12.5} className="ade-project-ico" />
                    <span className="ade-project-name">无项目会话</span>
                  </div>
                  <button
                    type="button"
                    className="ade-project-add"
                    title="新建无项目自由对话"
                    onClick={() => {
                      setActiveTab("threads");
                      startNewThreadDraft(NO_PROJECT_ID);
                    }}
                  >
                    <Plus size={12} />
                  </button>
                </div>
                <div className="ade-thread-list">
                  {groupedThreads.ungrouped.map((t) => renderThreadRow(t, false))}
                </div>
              </div>
            )}

            {groupedThreads.archived.length > 0 && (
              <div className="ade-project-group">
                <div className="ade-project-row">
                  <button
                    type="button"
                    className="ade-project-toggle"
                    onClick={() => setArchivedCollapsed((v) => !v)}
                  >
                    {archivedCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                    <Archive size={12} className="ade-project-ico" />
                    <span className="ade-project-name">已归档会话</span>
                  </button>
                  <span className="ade-nav-count mono" style={{ marginRight: 6 }}>
                    {groupedThreads.archived.length}
                  </span>
                </div>
                {!archivedCollapsed && (
                  <div className="ade-thread-list">
                    {groupedThreads.archived.map((t) => renderThreadRow(t, true))}
                  </div>
                )}
              </div>
            )}

            {/* Part B: Pinned Workflows & Bots (Calm Single-Row List) */}
            {(bots.length > 0 || workflows.length > 0) && (
              <div className="ade-pin-section">
                <div className="ade-section-head ade-pin-head">
                  <button
                    type="button"
                    className="ade-pin-head-toggle"
                    onClick={() => setPinnedSectionCollapsed((v) => !v)}
                  >
                    {pinnedSectionCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                    <span>快捷置顶</span>
                  </button>
                  <div className="ade-pin-head-actions" ref={pinPickerRef}>
                    <button
                      type="button"
                      className={`ade-mini-action ${pinPickerOpen ? "active" : ""}`}
                      title="自定义置顶的工作流 / 自动化"
                      onClick={() => setPinPickerOpen((v) => !v)}
                    >
                      <SlidersHorizontal size={12} />
                    </button>
                    {pinPickerOpen && (
                      <div className="ade-pin-picker" onClick={(e) => e.stopPropagation()}>
                        <div className="ade-pin-picker-head">
                          <span>选择置顶项</span>
                          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            {customPinnedKeys !== null && (
                              <button type="button" className="ade-pin-picker-reset" onClick={resetPinnedKeys}>
                                恢复默认
                              </button>
                            )}
                            <button
                              type="button"
                              className="ade-mini-action"
                              aria-label="关闭置顶选择器"
                              title="关闭"
                              onClick={() => setPinPickerOpen(false)}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                        <div className="ade-pin-picker-list">
                          {bots.length > 0 && <div className="ade-pin-picker-sub">自动化</div>}
                          {bots.map((b) => {
                            const k = `bot:${b.id}`;
                            const checked = activePinnedKeySet.has(k);
                            return (
                              <button
                                key={k}
                                type="button"
                                className={`ade-pin-picker-item ${checked ? "checked" : ""}`}
                                onClick={() => togglePinnedKey(k)}
                              >
                                <Bot size={12} />
                                <span className="ade-pin-picker-name">{b.name}</span>
                                {checked && <Check size={12} className="ade-pin-picker-check" />}
                              </button>
                            );
                          })}
                          {workflows.length > 0 && <div className="ade-pin-picker-sub">工作流</div>}
                          {workflows.map((w) => {
                            const k = `wf:${w.id}`;
                            const checked = activePinnedKeySet.has(k);
                            return (
                              <button
                                key={k}
                                type="button"
                                className={`ade-pin-picker-item ${checked ? "checked" : ""}`}
                                onClick={() => togglePinnedKey(k)}
                              >
                                <Workflow size={12} />
                                <span className="ade-pin-picker-name">{w.name}</span>
                                {checked && <Check size={12} className="ade-pin-picker-check" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {!pinnedSectionCollapsed && (
                  <div className="ade-pin-list">
                    {pinnedItems.length === 0 ? (
                      <div className="ade-thread-empty">点击右上角按钮添加置顶项</div>
                    ) : (
                      pinnedItems.map((entry) => {
                        if (entry.kind === "bot") {
                          const bot = entry.bot;
                          const enabled = Boolean(bot.effective_enabled ?? bot.enabled);
                          const count = botRunCounts.get(bot.id) || 0;
                          const isFocusedBot = activeTab === "bots" && focusedBotId === bot.id;
                          return (
                            <div
                              key={entry.key}
                              className={`ade-pin-row ${enabled ? "" : "is-paused"} ${isFocusedBot ? "active" : ""}`}
                              onClick={() => {
                                focusBot(bot.id);
                                setActiveTab("bots");
                              }}
                              title={`${bot.name}（点击定位到该哨兵卡片，右侧开关可快速启停）`}
                            >
                              <span className={`ade-pin-row-ico ${enabled ? "is-on" : ""}`}>
                                {getBotIcon(bot)}
                              </span>
                              <span className="ade-pin-row-name">{bot.name}</span>
                              {count > 0 ? (
                                <span className="ade-pin-row-meta mono">{count}次</span>
                              ) : !enabled ? (
                                <span className="ade-pin-row-meta">已暂停</span>
                              ) : null}
                              <button
                                type="button"
                                role="switch"
                                aria-checked={enabled}
                                aria-label={`${enabled ? "暂停" : "启用"} ${bot.name}`}
                                className={`ade-mini-switch ${enabled ? "on" : ""}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void toggleBotEnabled(bot.id, !enabled);
                                }}
                              >
                                <span className="ade-mini-switch-thumb" />
                              </button>
                            </div>
                          );
                        }

                        const wf = entry.wf;
                        const wfCount = workflowRunCounts.get(wf.id) || 0;
                        const isActiveWf = activeTab === "studio" && activeGraph?.id === wf.id;
                        return (
                          <div
                            key={entry.key}
                            className={`ade-pin-row ${isActiveWf ? "active" : ""}`}
                            onClick={() => {
                              void loadGraph(wf.id);
                              setActiveTab("studio");
                            }}
                            title={wf.description || wf.name}
                          >
                            <span className="ade-pin-row-ico">{getWorkflowIcon(wf)}</span>
                            <span className="ade-pin-row-name">{wf.name}</span>
                            <span className="ade-pin-row-meta mono">
                              {wfCount > 0 ? `${wfCount}次` : `${wf.steps?.length || 0}步`}
                            </span>
                            <button
                              type="button"
                              className="ade-pin-play-btn"
                              title={`运行「${wf.name}」`}
                              onClick={(e) => {
                                e.stopPropagation();
                                openLaunchModal(wf.id);
                              }}
                            >
                              <Play size={11} />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            )}

            {menuState &&
              createPortal(
                <div
                  ref={menuRef}
                  className="ade-thread-menu"
                  style={{ left: menuState.x, top: menuState.y }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const target = menuState.thread;
                      setMenuState(null);
                      setRenameDraft(target.title || "");
                      setRenamingId(target.session_id);
                    }}
                  >
                    <Pencil size={13} />
                    <span>重命名</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const pinned = togglePinThread(menuState.thread.session_id);
                      setMenuState(null);
                      showToast(pinned ? "已置顶会话" : "已取消置顶", "info");
                    }}
                  >
                    {groupedThreads.pinnedSet.has(menuState.thread.session_id) ? <PinOff size={13} /> : <Pin size={13} />}
                    <span>{groupedThreads.pinnedSet.has(menuState.thread.session_id) ? "取消置顶" : "置顶会话"}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => void handleCopyThread(menuState.thread)}
                  >
                    <Copy size={13} />
                    <span>复制对话记录</span>
                  </button>
                  <div className="ade-thread-menu-sep" />
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const archived = toggleArchiveThread(menuState.thread.session_id);
                      setMenuState(null);
                      showToast(archived ? "已归档会话" : "已取消归档", "info");
                    }}
                  >
                    {groupedThreads.archivedSet.has(menuState.thread.session_id) ? (
                      <ArchiveRestore size={13} />
                    ) : (
                      <Archive size={13} />
                    )}
                    <span>{groupedThreads.archivedSet.has(menuState.thread.session_id) ? "取消归档" : "归档会话"}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item danger"
                    onClick={() => {
                      const id = menuState.thread.session_id;
                      setMenuState(null);
                      void deleteThread(id).then((ok) => {
                        if (ok) showToast("已删除会话", "info");
                      });
                    }}
                  >
                    <Trash2 size={13} />
                    <span>删除会话</span>
                  </button>
                </div>,
                document.body
              )}
          </div>
        </div>

        {/* 5. Compact System Footer: 2×2 Grid + Utility Bar */}
        <div className="ade-sidebar-bottom">
          <div className="ade-sys-grid">
            <button
              type="button"
              className={`ade-sys-chip ${activeTab === "memory" ? "active" : ""}`}
              onClick={() => setActiveTab("memory")}
            >
              <Brain size={12} />
              <span>记忆库</span>
            </button>
            <button
              type="button"
              className={`ade-sys-chip ${activeTab === "proposals" ? "active" : ""}`}
              onClick={() => setActiveTab("proposals")}
            >
              <Sparkles size={12} />
              <span>进化提案</span>
              {pendingProposals > 0 && <span className="ade-sys-badge amber mono">{pendingProposals}</span>}
            </button>
            <button
              type="button"
              className={`ade-sys-chip ${activeTab === "locks" ? "active" : ""}`}
              onClick={() => setActiveTab("locks")}
            >
              <Lock size={12} />
              <span>资源锁</span>
              {locksCount > 0 && <span className="ade-sys-badge mono">{locksCount}</span>}
            </button>
            <button
              type="button"
              className={`ade-sys-chip ${activeTab === "settings" ? "active" : ""}`}
              onClick={() => setActiveTab("settings")}
            >
              <Settings size={12} />
              <span>设置与日志</span>
            </button>
          </div>

          <div className="ade-footer-bar">
            <button
              type="button"
              className={`ade-privacy-pill ${privacyEnabled ? "privacy-on" : "privacy-off"}`}
              data-testid="sidebar-privacy-toggle-btn"
              disabled={togglingPrivacy}
              aria-pressed={privacyEnabled}
              title={
                privacyEnabled
                  ? "点击快捷关闭隐私门禁（当前已开启脱敏保护，写操作与敏感目录仍需人工授权）"
                  : "点击快捷开启隐私门禁（当前已关闭敏感词脱敏）"
              }
              onClick={() => void handleTogglePrivacy()}
            >
              {privacyEnabled ? <Shield size={12} /> : <ShieldOff size={12} />}
              <span>{privacyEnabled ? "隐私门禁已开启" : "隐私门禁已关闭"}</span>
            </button>

            <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
              {showSidebarPerfHud && (
                <button
                  type="button"
                  className="ade-icon-btn sm"
                  data-testid="sidebar-perf-hud-btn"
                  title={
                    overviewError
                      ? `连接异常：${overviewError}（点击重试）`
                      : `${health24h.statusLabel} · 最近 24h ${health24h.total24h} 次运行${
                          inboxCount > 0
                            ? ` · ${inboxCount} 待审`
                            : health24h.attentionCount > 0
                            ? ` · ${health24h.attentionCount} 重试`
                            : ""
                        } · ${sseConnected ? "实时事件流已连接" : "事件流重连中"}（点击打开性能调试面板）`
                  }
                  onClick={() => {
                    if (overviewError) {
                      void refreshOverview();
                      return;
                    }
                    openWindow({
                      id: "perf-hud",
                      kind: "perf",
                      title: "性能调试面板 (Ctrl+Shift+P)",
                      runId: "",
                      w: 620,
                      h: 470,
                    });
                  }}
                  style={{ position: "relative" }}
                >
                  <Activity size={13} />
                  <span
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 5,
                      height: 5,
                      borderRadius: "50%",
                      background:
                        health24h.state === "err"
                          ? "var(--danger)"
                          : health24h.state === "warn"
                          ? "var(--amber)"
                          : "var(--emerald)",
                    }}
                  />
                </button>
              )}
              <button
                type="button"
                className="ade-icon-btn sm"
                title="功能说明与快速上手"
                onClick={() => setGuideOpen(true)}
              >
                <HelpCircle size={14} />
              </button>
              <button
                type="button"
                className="ade-icon-btn sm"
                title={theme === "dark" ? "切换浅色主题" : "切换深色主题"}
                onClick={onToggleTheme}
              >
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
};
