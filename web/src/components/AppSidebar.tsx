import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  Blocks,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  FolderX,
  Focus,
  GitBranch,
  GitFork,
  HelpCircle,
  History,
  Inbox,
  LayoutGrid,
  Layers,
  Loader2,
  Moon,
  MoreVertical,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Search,
  Settings,
  ShieldCheck,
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
import { useI18n } from "../i18n";
import {
  RECENT_VISIBLE_THREAD_CAP,
  formatUltraCompactAgo,
  resolveProjectCollapsed,
  sliceVisibleProjectThreads,
  sortRecentThreads,
  sortSidebarThreads,
  type SidebarProjectCap,
  type SidebarSortOrder,
} from "../utils/sidebarTree";
import { syncElementScrollFades } from "../utils/autoHideScrollbars";
import {
  DEFAULT_SIDEBAR_FOLDED_TABS,
  loadUiPrefs,
  resolveSidebarItemPlacement,
  saveUiPrefs,
  subscribeUiPrefs,
  type SidebarItemPlacement,
  type SidebarMode,
} from "../utils/uiPrefs";
import { SmoothCollapse } from "./SmoothCollapse";
import { BrandHeaderCluster } from "./BrandHeaderCluster";
import { ThreadHoverCard, formatHoverTimestamp, type ThreadHoverPreviewData } from "./ThreadHoverCard";
import { openProjectInSettings } from "./CreateProjectModal";
import { renderPluginIcon } from "./PluginMiniWidget";
import {
  makePluginWorkbenchTab,
  useGraphStore,
  type StudioTab,
} from "../stores/graphStore";
import { resolveWorkbenchVisible, usePluginUiStore } from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import { useUpdateStore } from "../stores/updateStore";
import { NO_PROJECT_ID, useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import type { BotInfo, DelegationItem, PluginNavPlacement, ProjectInfo, SupervisorSessionSummary, WorkflowMeta } from "../types";

interface AppSidebarProps {
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onOpenQuickSearch: () => void;
  framelessTitlebar?: boolean;
}

type PinnedKey = string; // "bot:<id>" | "wf:<id>"

const PINNED_ITEMS_KEY = "wf_sidebar_pinned_items_v1";
const COLLAPSED_PROJECTS_KEY = "wf_sidebar_collapsed_projects_v1";
const SIDEBAR_TREE_VIEW_KEY = "wf_sidebar_tree_view_v1";
const SIDEBAR_TREE_PREFS_KEY = "wf_sidebar_tree_prefs_v1";
const PREFERRED_WF_ORDER = ["quickstart_demo", "pr_code_audit", "research_swarm_report"];

type SidebarTreeViewMode = "projects" | "recent";
type TreeSubmenuKey = "group" | "sort" | "collapse";

interface SidebarTreePrefs {
  view: SidebarTreeViewMode;
  sort: SidebarSortOrder;
  onlyArchived: boolean;
  hideEmptyProjects: boolean;
  projectCap: SidebarProjectCap;
}

const DEFAULT_SIDEBAR_TREE_PREFS: SidebarTreePrefs = {
  view: "projects",
  sort: "updated",
  onlyArchived: false,
  hideEmptyProjects: false,
  projectCap: 4,
};

function loadCollapsedProjects(): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PROJECTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveCollapsedProjects(next: Record<string, boolean>) {
  try {
    window.localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function loadSidebarTreePrefs(): SidebarTreePrefs {
  if (typeof window === "undefined") return { ...DEFAULT_SIDEBAR_TREE_PREFS };
  try {
    const raw = window.localStorage.getItem(SIDEBAR_TREE_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<SidebarTreePrefs>;
      const view: SidebarTreeViewMode = p.view === "recent" ? "recent" : "projects";
      const sort: SidebarSortOrder =
        p.sort === "title" || p.sort === "created" ? p.sort : "updated";
      const projectCap: SidebarProjectCap =
        p.projectCap === 8 || p.projectCap === 0 ? p.projectCap : 4;
      return {
        view,
        sort,
        onlyArchived: Boolean(p.onlyArchived),
        hideEmptyProjects: Boolean(p.hideEmptyProjects),
        projectCap,
      };
    }
    const legacyView = window.localStorage.getItem(SIDEBAR_TREE_VIEW_KEY);
    return {
      ...DEFAULT_SIDEBAR_TREE_PREFS,
      view: legacyView === "recent" ? "recent" : "projects",
    };
  } catch {
    return { ...DEFAULT_SIDEBAR_TREE_PREFS };
  }
}

function saveSidebarTreePrefs(next: SidebarTreePrefs) {
  try {
    window.localStorage.setItem(SIDEBAR_TREE_PREFS_KEY, JSON.stringify(next));
    window.localStorage.setItem(SIDEBAR_TREE_VIEW_KEY, next.view);
  } catch {
    // ignore storage errors
  }
}

type ConfigurableBuiltinTab = "inbox" | "plugins" | "studio" | "programs" | "history" | "bots" | "memory";

const CONFIGURABLE_BUILTIN_TABS: readonly ConfigurableBuiltinTab[] = [
  "inbox",
  "plugins",
  "studio",
  "programs",
  "history",
  "bots",
  "memory",
] as const;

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

type ThreadActivityKey = "running" | "warn" | "error" | "online" | "idle";

interface ThreadStatusMeta {
  key: ThreadActivityKey;
  dotClass: string;
  label: string | null;
  tooltip: string;
}

function getThreadStatus(t: SupervisorSessionSummary, isEn = false): ThreadStatusMeta {
  const st = String(t.status || "").toUpperCase();
  if (st === "RUNNING") {
    return {
      key: "running",
      dotClass: "running",
      label: isEn ? "Running" : "运行中",
      tooltip: isEn ? "Agent is running" : "正在运行",
    };
  }
  if (st === "WAITING_PERMISSION") {
    return {
      key: "warn",
      dotClass: "warn",
      label: isEn ? "Approval" : "待授权",
      tooltip: isEn ? "Waiting for tool approval" : "等待工具确认",
    };
  }
  if (st === "ERROR") {
    return {
      key: "error",
      dotClass: "error",
      label: isEn ? "Error" : "异常",
      tooltip: isEn ? "Execution failed, click to inspect" : "执行出错，点击查看",
    };
  }
  return {
    key: "idle",
    dotClass: "",
    label: null,
    tooltip: "",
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

export const AppSidebar: React.FC<AppSidebarProps> = ({
  theme,
  onToggleTheme,
  onOpenQuickSearch,
  framelessTitlebar = false,
}) => {
  const { locale, isEn, t, pick } = useI18n();
  const activeTab = useGraphStore((s) => s.activeTab);
  const settingsModalOpen = useGraphStore((s) => s.settingsModalOpen);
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
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);
  const updateStatus = useUpdateStore((s) => s.status);
  const setUpdateModalOpen = useUpdateStore((s) => s.setModalOpen);
  const showSidebarUpdatePill = Boolean(
    updateStatus &&
      updateStatus.update_available &&
      !updateStatus.skipped &&
      (updateStatus.status === "ready" ||
        updateStatus.status === "downloading" ||
        updateStatus.status === "verifying" ||
        updateStatus.status === "available")
  );
  const workbenchBadges = usePluginUiStore((s) => s.workbenchBadges);
  const [showSidebarPerfHud, setShowSidebarPerfHud] = useState<boolean>(() => Boolean(loadUiPrefs().showSidebarPerfHud));
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(() => loadUiPrefs().sidebarMode || "focus");
  const [sidebarItemPlacement, setSidebarItemPlacement] = useState<Record<string, SidebarItemPlacement>>(
    () => loadUiPrefs().sidebarItemPlacement || {}
  );
  const [showPinnedSection, setShowPinnedSection] = useState<boolean>(
    () => loadUiPrefs().showPinnedSection !== false
  );
  const [focusMoreOpen, setFocusMoreOpen] = useState<boolean>(false);
  const [customizeOpen, setCustomizeOpen] = useState<boolean>(false);
  const [navCtxMenu, setNavCtxMenu] = useState<{
    itemId: string;
    label: string;
    configuredPlacement: SidebarItemPlacement;
    isInbox: boolean;
    x: number;
    y: number;
  } | null>(null);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const sidebarNavRef = useRef<HTMLElement | null>(null);
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const customizeBtnRef = useRef<HTMLButtonElement | null>(null);
  const customizePopRef = useRef<HTMLDivElement | null>(null);
  const navCtxMenuRef = useRef<HTMLDivElement | null>(null);
  const [privacyEnabled, setPrivacyEnabled] = useState<boolean>(true);
  const [togglingPrivacy, setTogglingPrivacy] = useState<boolean>(false);
  const [privacyAuditTotal, setPrivacyAuditTotal] = useState<number>(0);

  const workbenchPlugins = useMemo(
    () =>
      (overview?.plugins || [])
        .filter((p) => (p.tool_id || p.id) !== "orlo-runtime" && resolveWorkbenchVisible(p))
        .sort((a, b) => (a.ui?.nav_order ?? 0) - (b.ui?.nav_order ?? 0)),
    [overview?.plugins]
  );

  useEffect(
    () =>
      subscribeUiPrefs((next) => {
        setShowSidebarPerfHud(Boolean(next.showSidebarPerfHud));
        setSidebarMode(next.sidebarMode || "focus");
        setSidebarItemPlacement(next.sidebarItemPlacement || {});
        setShowPinnedSection(next.showPinnedSection !== false);
      }),
    []
  );

  const handleToggleSidebarMode = () => {
    const next: SidebarMode = sidebarMode === "focus" ? "full" : "focus";
    saveUiPrefs({ sidebarMode: next });
    showToast(next === "focus" ? t("nav.toastFocusOn") : t("nav.toastFocusOff"), "info");
  };

  const handleSetItemPlacement = useCallback((itemId: string, placement: SidebarItemPlacement) => {
    const cur = loadUiPrefs().sidebarItemPlacement || {};
    const next = { ...cur, [itemId]: placement };
    setSidebarItemPlacement(next);
    saveUiPrefs({ sidebarItemPlacement: next });
  }, []);

  const handleRestoreItemVisible = useCallback((itemId: string) => {
    const cur = loadUiPrefs().sidebarItemPlacement || {};
    if (!(itemId in cur)) return;
    const next = { ...cur };
    delete next[itemId];
    setSidebarItemPlacement(next);
    saveUiPrefs({ sidebarItemPlacement: next });
  }, []);

  const handleToggleShowPinnedSection = useCallback(() => {
    const next = !showPinnedSection;
    setShowPinnedSection(next);
    saveUiPrefs({ showPinnedSection: next });
  }, [showPinnedSection]);

  const handleResetSidebarCustomization = useCallback(() => {
    setSidebarItemPlacement({});
    setShowPinnedSection(true);
    saveUiPrefs({
      sidebarItemPlacement: {},
      showPinnedSection: true,
      sidebarFoldedTabs: [...DEFAULT_SIDEBAR_FOLDED_TABS],
    });
    showToast(t("nav.customizeResetToast"), "info");
  }, [showToast, t]);

  const hasCustomSidebarOverrides =
    Object.keys(sidebarItemPlacement).length > 0 || !showPinnedSection;

  useEffect(() => {
    const fetchPrivacyState = () => {
      void api
        .getPrivacyAudit(1)
        .then((res) => {
          if (typeof res?.enabled === "boolean") setPrivacyEnabled(res.enabled);
          setPrivacyAuditTotal(res?.summary?.total ?? 0);
        })
        .catch(() => {
          void api
            .getSettings()
            .then((res) => {
              if (typeof res?.privacy?.enabled === "boolean") {
                setPrivacyEnabled(res.privacy.enabled);
              }
            })
            .catch(() => {});
        });
    };
    fetchPrivacyState();
    const onPrivacyUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ enabled?: boolean }>).detail;
      if (typeof detail?.enabled === "boolean") {
        setPrivacyEnabled(detail.enabled);
      }
      fetchPrivacyState();
    };
    const onAuditUpdated = () => fetchPrivacyState();
    window.addEventListener("wf:privacy-updated", onPrivacyUpdated);
    window.addEventListener("wf:privacy-audit-updated", onAuditUpdated);
    return () => {
      window.removeEventListener("wf:privacy-updated", onPrivacyUpdated);
      window.removeEventListener("wf:privacy-audit-updated", onAuditUpdated);
    };
  }, []);

  const openPrivacyLogs = () => {
    try {
      window.sessionStorage.setItem("wf_settings_subtab", "security");
    } catch {
      // ignore
    }
    setActiveTab("settings");
    window.dispatchEvent(new CustomEvent("wf:open-settings-tab", { detail: "security" }));
  };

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
          ? "隐私模式已开启：敏感信息与密钥将自动隐藏保护"
          : "隐私模式已关闭：可随时再次点击开启",
        next ? "ok" : "info"
      );
    } catch (err: any) {
      setPrivacyEnabled(!next);
      showToast(err?.message || "切换隐私模式失败", "error");
    } finally {
      setTogglingPrivacy(false);
    }
  };

  const projects = useWorkbenchStore((s) => s.projects);
  const threads = useWorkbenchStore((s) => s.threads);
  const delegations = useWorkbenchStore((s) => s.delegations);
  const pinnedThreadIds = useWorkbenchStore((s) => s.pinnedThreadIds);
  const archivedThreadIds = useWorkbenchStore((s) => s.archivedThreadIds);
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeSubSessionId = useWorkbenchStore((s) => s.activeSubSessionId);
  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);
  const renameThread = useWorkbenchStore((s) => s.renameThread);
  const generateThreadTitle = useWorkbenchStore((s) => s.generateThreadTitle);
  const [generatingTitleId, setGeneratingTitleId] = useState<string | null>(null);
  const softDeleteThread = useWorkbenchStore((s) => s.softDeleteThread);
  const undoLastThreadDelete = useWorkbenchStore((s) => s.undoLastThreadDelete);
  const togglePinThread = useWorkbenchStore((s) => s.togglePinThread);
  const toggleArchiveThread = useWorkbenchStore((s) => s.toggleArchiveThread);
  const addProject = useWorkbenchStore((s) => s.addProject);
  const updateProject = useWorkbenchStore((s) => s.updateProject);
  const deleteProject = useWorkbenchStore((s) => s.deleteProject);
  const setGuideOpen = useWorkbenchStore((s) => s.setGuideOpen);

  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>(() =>
    loadCollapsedProjects()
  );
  const [treePrefs, setTreePrefs] = useState<SidebarTreePrefs>(() => loadSidebarTreePrefs());
  const treeView = treePrefs.view;
  const [expandedProjectLists, setExpandedProjectLists] = useState<Record<string, boolean>>({});
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [treeOptionsOpen, setTreeOptionsOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<TreeSubmenuKey | null>(null);
  const [submenuTop, setSubmenuTop] = useState(0);
  const [submenuFlipLeft, setSubmenuFlipLeft] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const treeOptionsBtnRef = useRef<HTMLButtonElement | null>(null);
  const treeOptionsPopRef = useRef<HTMLDivElement | null>(null);
  const treeOptionsCardRef = useRef<HTMLDivElement | null>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);

  // Unified right-of-sidebar anchor calculator shared by Customize, Tree Options, and Pin Picker popovers
  const computeSidebarPopoverPos = useCallback(
    (
      triggerEl: HTMLElement | null,
      popW: number,
      popH: number,
      fallbackTop = 96,
      requireCollapseOpen = false
    ) => {
      const btnRect = triggerEl?.getBoundingClientRect();
      const asideRect = sidebarAsideRef.current?.getBoundingClientRect();
      const navRect = sidebarNavRef.current?.getBoundingClientRect();
      const expandedRight = (asideRect?.left ?? 0) + 264;
      const anchorLeft = Math.max(asideRect?.right ?? 264, expandedRight) + 8;
      const triggerVisible = Boolean(
        triggerEl &&
          btnRect &&
          btnRect.height > 0 &&
          btnRect.top > 0 &&
          (!requireCollapseOpen || triggerEl.closest(".ade-collapse.is-open"))
      );
      const anchorTop = triggerVisible
        ? btnRect!.top - 8
        : navRect && navRect.top > 0
          ? navRect.top
          : fallbackTop;
      const margin = 12;
      const left = Math.max(margin, Math.min(window.innerWidth - popW - margin, Math.round(anchorLeft)));
      const top = Math.max(margin, Math.min(window.innerHeight - popH - margin, Math.round(anchorTop)));
      return { left, top };
    },
    []
  );

  const updateCollapsedProjects = useCallback(
    (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
      setCollapsedProjects((prev) => {
        const next = updater(prev);
        saveCollapsedProjects(next);
        return next;
      });
    },
    []
  );

  const updateTreePrefs = useCallback((patch: Partial<SidebarTreePrefs>) => {
    setTreePrefs((prev) => {
      const next = { ...prev, ...patch };
      saveSidebarTreePrefs(next);
      return next;
    });
  }, []);

  const setTreeViewMode = useCallback(
    (next: SidebarTreeViewMode) => {
      updateTreePrefs({ view: next });
    },
    [updateTreePrefs]
  );

  const cancelSubmenuClose = useCallback(() => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  }, []);

  const scheduleSubmenuClose = useCallback(() => {
    cancelSubmenuClose();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      setActiveSubmenu(null);
      submenuCloseTimerRef.current = null;
    }, 120);
  }, [cancelSubmenuClose]);

  const openSubmenuForRow = useCallback(
    (key: TreeSubmenuKey, rowEl: HTMLElement | null) => {
      cancelSubmenuClose();
      setActiveSubmenu(key);
      const cardRect = treeOptionsCardRef.current?.getBoundingClientRect();
      const rowRect = rowEl?.getBoundingClientRect();
      if (cardRect && rowRect) {
        const rawTop = rowRect.top - cardRect.top - 5;
        const maxTop = Math.max(0, window.innerHeight - cardRect.top - 140);
        setSubmenuTop(Math.max(0, Math.min(rawTop, maxTop)));
      }
    },
    [cancelSubmenuClose]
  );

  const handleResetSmartCollapse = useCallback(() => {
    setCollapsedProjects({});
    try {
      window.localStorage.removeItem(COLLAPSED_PROJECTS_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleSetAllProjectsCollapsed = useCallback(
    (collapsed: boolean) => {
      updateCollapsedProjects((prev) => {
        const next = { ...prev };
        for (const proj of projects) next[proj.id] = collapsed;
        return next;
      });
    },
    [projects, updateCollapsedProjects]
  );

  useEffect(() => {
    if (sidebarCollapsed) setTreeOptionsOpen(false);
  }, [sidebarCollapsed]);

  useEffect(() => {
    const el = treeScrollRef.current;
    if (!el) return;
    const sync = () => syncElementScrollFades(treeScrollRef.current);
    sync();
    const timer = window.setTimeout(sync, 200);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (ro) ro.observe(el);
    return () => {
      window.clearTimeout(timer);
      if (ro) ro.disconnect();
    };
  }, [projects.length, threads.length, collapsedProjects, treePrefs, sidebarCollapsed]);

  useEffect(() => {
    if (!treeOptionsOpen) {
      cancelSubmenuClose();
      setActiveSubmenu(null);
    }
  }, [treeOptionsOpen, cancelSubmenuClose]);

  useEffect(
    () => () => {
      cancelSubmenuClose();
    },
    [cancelSubmenuClose]
  );

  const applyTreeOptionsPos = useCallback(
    (clampOnly = false) => {
      const pop = treeOptionsPopRef.current;
      if (!pop) return;
      const cardEl = treeOptionsCardRef.current;
      const popW = cardEl?.offsetWidth || 228;
      const popH = cardEl?.offsetHeight || 200;
      const margin = 12;
      if (clampOnly) {
        const curTop = parseFloat(pop.style.top || "0");
        const maxTop = Math.max(margin, window.innerHeight - popH - margin);
        if (curTop > maxTop) {
          pop.style.top = `${Math.round(maxTop)}px`;
        }
        return;
      }
      const { left, top } = computeSidebarPopoverPos(treeOptionsBtnRef.current, popW, popH, 140);
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
      setSubmenuFlipLeft(left + popW + 176 > window.innerWidth - margin);
    },
    [computeSidebarPopoverPos]
  );

  // Promote Tree Options popover into Top-Layer and write final coords synchronously before first paint (zero jitter)
  useLayoutEffect(() => {
    const pop = treeOptionsPopRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!treeOptionsOpen || !pop) return;
    try {
      if (!pop.matches(":popover-open") && typeof pop.showPopover === "function") {
        pop.showPopover();
      }
    } catch {
      pop.setAttribute("data-open-fallback", "1");
    }
    applyTreeOptionsPos(false);
    const onResize = () => applyTreeOptionsPos(false);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      try {
        if (pop.matches(":popover-open") && typeof pop.hidePopover === "function") {
          pop.hidePopover();
        }
      } catch {
        // ignore
      }
      pop.removeAttribute("data-open-fallback");
    };
  }, [treeOptionsOpen, applyTreeOptionsPos]);

  // If expanding Advanced causes bottom overflow, smoothly clamp upward after height settles
  useEffect(() => {
    if (!treeOptionsOpen || !advancedOpen) return;
    const timer = window.setTimeout(() => applyTreeOptionsPos(true), 170);
    return () => window.clearTimeout(timer);
  }, [treeOptionsOpen, advancedOpen, applyTreeOptionsPos]);

  useEffect(() => {
    if (!treeOptionsOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (treeOptionsPopRef.current?.contains(target)) return;
      if (treeOptionsBtnRef.current?.contains(target)) return;
      setTreeOptionsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (activeSubmenu) {
          setActiveSubmenu(null);
        } else {
          setTreeOptionsOpen(false);
        }
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [treeOptionsOpen, activeSubmenu]);
  const [pinnedSectionCollapsed, setPinnedSectionCollapsed] = useState(false);
  const [pinPickerOpen, setPinPickerOpen] = useState(false);
  const [customPinnedKeys, setCustomPinnedKeys] = useState<PinnedKey[] | null>(() => loadPinnedKeys());
  const [archivedCollapsed, setArchivedCollapsed] = useState(true);
  const [menuState, setMenuState] = useState<{ thread: SupervisorSessionSummary; x: number; y: number } | null>(null);
  const [projectMenuState, setProjectMenuState] = useState<{ project: ProjectInfo; x: number; y: number } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [projectRenameDraft, setProjectRenameDraft] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const pinPickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const pinPickerPopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuState && !projectMenuState) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuState && menuRef.current && !menuRef.current.contains(target)) {
        setMenuState(null);
      }
      if (projectMenuState && projectMenuRef.current && !projectMenuRef.current.contains(target)) {
        setProjectMenuState(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuState(null);
        setProjectMenuState(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuState, projectMenuState]);

  // Promote Pin Picker popover into Top-Layer right next to sidebar (zero jitter, never clipped by scroll container)
  useLayoutEffect(() => {
    const pop = pinPickerPopRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!pinPickerOpen || !pop) return;
    try {
      if (!pop.matches(":popover-open") && typeof pop.showPopover === "function") {
        pop.showPopover();
      }
    } catch {
      pop.setAttribute("data-open-fallback", "1");
    }
    const applyPos = () => {
      const popW = pop.offsetWidth || 252;
      const popH = pop.offsetHeight || Math.min(320, window.innerHeight - 24);
      const { left, top } = computeSidebarPopoverPos(pinPickerBtnRef.current, popW, popH, 260);
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    };
    applyPos();
    window.addEventListener("resize", applyPos);
    return () => {
      window.removeEventListener("resize", applyPos);
      try {
        if (pop.matches(":popover-open") && typeof pop.hidePopover === "function") {
          pop.hidePopover();
        }
      } catch {
        // ignore
      }
      pop.removeAttribute("data-open-fallback");
    };
  }, [pinPickerOpen, computeSidebarPopoverPos]);

  useEffect(() => {
    if (!pinPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (pinPickerPopRef.current?.contains(target)) return;
      if (pinPickerBtnRef.current?.contains(target)) return;
      setPinPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPinPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [pinPickerOpen]);

  const handleCommitRename = async (sessionId: string) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next) return;
    const ok = await renameThread(sessionId, next);
    if (ok) showToast("已重命名会话", "ok");
  };

  const handleCommitProjectRename = async (projectId: string, prevName: string) => {
    const next = projectRenameDraft.trim();
    setRenamingProjectId(null);
    if (!next || next === prevName) return;
    const updated = await updateProject(projectId, { name: next });
    if (updated) {
      showToast(`已重命名项目为「${updated.name}」`, "ok");
    } else {
      showToast("重命名项目失败", "error");
    }
  };

  const handleSoftDeleteThread = (sessionId: string) => {
    const removed = softDeleteThread(sessionId);
    if (!removed) return;
    showToast(`已删除会话「${removed.title || "未命名会话"}」`, "info", {
      actionLabel: "撤回",
      onAction: () => {
        const restored = undoLastThreadDelete();
        if (restored) {
          showToast(`已撤回删除「${restored.title || "未命名会话"}」`, "ok");
        }
      },
    });
  };

  const handleToggleArchiveWithUndo = (sessionId: string) => {
    const archived = toggleArchiveThread(sessionId);
    showToast(archived ? "已归档会话" : "已恢复会话", archived ? "info" : "ok", {
      actionLabel: "撤回",
      onAction: () => {
        const reverted = toggleArchiveThread(sessionId);
        showToast(reverted ? "已重新归档会话" : "已恢复会话", "ok");
      },
    });
  };

  const handleCopyThread = async (t: SupervisorSessionSummary) => {
    setMenuState(null);
    try {
      const res = await api.getSession(t.session_id);
      const msgs = (res.messages || []) as Array<{ role?: string; content?: string }>;
      const md = msgs
        .filter((m) => m.content && (m.role === "user" || m.role === "assistant"))
        .map((m) => `### ${m.role === "user" ? pick("用户", "User") : shortProvider(t.provider_id)}\n\n${m.content}`)
        .join("\n\n---\n\n");
      await navigator.clipboard.writeText(md || t.title || t.session_id);
      showToast(pick("已复制会话 Markdown 记录", "Copied thread Markdown"), "ok");
    } catch {
      showToast("复制会话内容失败", "error");
    }
  };

  const inboxCount = overview?.inbox_count || 0;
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

  const activeThreadProjectId = useMemo(() => {
    if (!activeThreadId) return null;
    return threads.find((t) => t.session_id === activeThreadId)?.project_id || null;
  }, [threads, activeThreadId]);

  useEffect(() => {
    if (!activeThreadProjectId) return;
    if (collapsedProjects[activeThreadProjectId] === true) {
      updateCollapsedProjects((prev) => ({ ...prev, [activeThreadProjectId]: false }));
    }
  }, [activeThreadId, activeThreadProjectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const isThreadUrgent = useCallback((t: SupervisorSessionSummary) => {
    const k = getThreadStatus(t).key;
    return k === "running" || k === "warn";
  }, []);

  const effectiveCollapsedByProject = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const proj of projects) {
      const pThreads = groupedThreads.byProject.get(proj.id) || [];
      const hasRunningOrWarn = pThreads.some(isThreadUrgent);
      map.set(
        proj.id,
        resolveProjectCollapsed({
          projectId: proj.id,
          totalProjects: projects.length,
          explicitState: collapsedProjects,
          selectedProjectId,
          activeThreadProjectId,
          hasRunningOrWarn,
          hasFilterQuery: false,
        })
      );
    }
    return map;
  }, [
    projects,
    groupedThreads.byProject,
    collapsedProjects,
    selectedProjectId,
    activeThreadProjectId,
    isThreadUrgent,
  ]);

  const allProjectsCollapsed = useMemo(
    () => projects.length > 0 && projects.every((p) => Boolean(effectiveCollapsedByProject.get(p.id))),
    [projects, effectiveCollapsedByProject]
  );

  const recentSortedThreads = useMemo(
    () =>
      sortRecentThreads(threads, {
        pinnedSet: groupedThreads.pinnedSet,
        archivedSet: groupedThreads.archivedSet,
        isUrgent: isThreadUrgent,
        sortOrder: treePrefs.sort,
      }),
    [threads, groupedThreads.pinnedSet, groupedThreads.archivedSet, isThreadUrgent, treePrefs.sort]
  );

  const sortedByProject = useMemo(() => {
    const map = new Map<string, SupervisorSessionSummary[]>();
    for (const proj of projects) {
      const rawList = groupedThreads.byProject.get(proj.id) || [];
      map.set(
        proj.id,
        sortSidebarThreads(rawList, {
          sortOrder: treePrefs.sort,
          pinnedSet: groupedThreads.pinnedSet,
          isUrgent: isThreadUrgent,
        })
      );
    }
    return map;
  }, [projects, groupedThreads.byProject, groupedThreads.pinnedSet, isThreadUrgent, treePrefs.sort]);

  const sortedArchivedThreads = useMemo(
    () =>
      sortSidebarThreads(groupedThreads.archived, {
        sortOrder: treePrefs.sort,
        pinnedSet: groupedThreads.pinnedSet,
        isUrgent: isThreadUrgent,
      }),
    [groupedThreads.archived, groupedThreads.pinnedSet, isThreadUrgent, treePrefs.sort]
  );

  const collapseModeLabel = useMemo(() => {
    if (allProjectsCollapsed) return pick("已折叠", "Collapsed");
    if (Object.keys(collapsedProjects).length === 0) return pick("智能", "Smart");
    if (projects.every((p) => !effectiveCollapsedByProject.get(p.id))) {
      return pick("已展开", "Expanded");
    }
    return pick("自定义", "Custom");
  }, [allProjectsCollapsed, collapsedProjects, projects, effectiveCollapsedByProject, pick]);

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
    setAddProjectOpen(true);
  };

  const delegationsByParent = useMemo(() => {
    const map = new Map<string, DelegationItem[]>();
    for (const d of delegations) {
      if (!d.parent_session_id || !d.sub_session_id) continue;
      const list = map.get(d.parent_session_id);
      if (list) list.push(d);
      else map.set(d.parent_session_id, [d]);
    }
    return map;
  }, [delegations]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      if (p.id && p.name) map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const [hoverPreview, setHoverPreview] = useState<{
    data: ThreadHoverPreviewData;
    rect: DOMRect;
  } | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const hoverPreviewOpenRef = useRef(false);
  hoverPreviewOpenRef.current = Boolean(hoverPreview);

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const dismissThreadHover = useCallback(() => {
    clearHoverTimers();
    setHoverPreview(null);
  }, [clearHoverTimers]);

  const scheduleThreadHover = useCallback(
    (el: HTMLElement, data: ThreadHoverPreviewData) => {
      clearHoverTimers();
      const apply = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        setHoverPreview({ data, rect });
      };
      if (hoverPreviewOpenRef.current) {
        apply();
      } else {
        hoverOpenTimerRef.current = window.setTimeout(() => {
          hoverOpenTimerRef.current = null;
          apply();
        }, 180);
      }
    },
    [clearHoverTimers]
  );

  const scheduleHideThreadHover = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHoverPreview(null);
    }, 100);
  }, []);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  useEffect(() => {
    if (menuState || renamingId) {
      dismissThreadHover();
    }
  }, [menuState, renamingId, dismissThreadHover]);

  const renderThreadRow = (
    thread: SupervisorSessionSummary,
    archived = false,
    opts?: { showProjectTag?: boolean }
  ) => {
    const childDelegations = !archived ? delegationsByParent.get(thread.session_id) || [] : [];
    const runningChildren = childDelegations.filter((d) => d.status === "running").length;
    const isActive = activeTab === "threads" && activeThreadId === thread.session_id;
    const isPinned = groupedThreads.pinnedSet.has(thread.session_id);
    const isMenuOpen = menuState?.thread.session_id === thread.session_id;
    const isRenamingRow = renamingId === thread.session_id && !archived;
    const st = getThreadStatus(thread, isEn);
    const rawProjectName = thread.project_id ? projectNameById.get(thread.project_id) || null : null;
    const buildHoverData = (): ThreadHoverPreviewData => {
      const projName = rawProjectName || (isEn ? "No folder" : "未绑定目录");
      const wtLabel = thread.worktree_path ? "Worktree" : null;
      const subText =
        childDelegations.length > 0
          ? runningChildren > 0
            ? isEn
              ? `${runningChildren}/${childDelegations.length} subagents`
              : `${runningChildren}/${childDelegations.length} 子智能体运行中`
            : isEn
              ? `${childDelegations.length} subagents`
              : `${childDelegations.length} 子智能体`
          : null;
      const statusKey = archived
        ? "archived"
        : st.key === "running"
          ? "running"
          : st.key === "warn"
            ? "warn"
            : st.key === "error"
              ? "error"
              : "idle";
      const statusText = archived
        ? isEn
          ? "Archived"
          : "已归档"
        : st.key === "running"
          ? isEn
            ? "Working"
            : "正在工作"
          : st.key === "warn"
            ? isEn
              ? "Waiting approval"
              : "等待确认"
            : st.key === "error"
              ? isEn
                ? "Error"
                : "执行异常"
              : isEn
                ? "Idle"
                : "空闲";
      const ts = formatHoverTimestamp(thread.updated_at || thread.created_at, isEn);
      return {
        title: thread.title || pick("未命名会话", "Untitled Chat"),
        projectName: projName,
        worktreeLabel: wtLabel,
        providerLabel: isEn
          ? `Local · ${shortProvider(thread.provider_id)}`
          : `这台电脑 · ${shortProvider(thread.provider_id)}`,
        updatedAt: isEn ? `Updated: ${ts}` : `更新时间：${ts}`,
        statusKey,
        statusText,
        subagentSummary: subText,
      };
    };
    return (
      <div
        key={thread.session_id}
        tabIndex={0}
        className={`ade-thread-item ${archived ? "is-archived" : ""} ${isActive ? "active" : ""} ${isMenuOpen ? "menu-open" : ""} ${isRenamingRow ? "is-renaming" : ""} is-state-${st.key}`}
        onMouseEnter={(e) => {
          if (renamingId === thread.session_id || menuState) return;
          scheduleThreadHover(e.currentTarget, buildHoverData());
        }}
        onMouseLeave={scheduleHideThreadHover}
        onMouseDown={dismissThreadHover}
        onFocus={(e) => {
          if (e.target !== e.currentTarget || renamingId === thread.session_id || menuState) return;
          if (e.currentTarget.matches(":focus-visible")) {
            scheduleThreadHover(e.currentTarget, buildHoverData());
          }
        }}
        onBlur={dismissThreadHover}
        onClick={() => {
          dismissThreadHover();
          if (renamingId === thread.session_id) return;
          setActiveTab("threads");
          selectThread(thread.session_id);
        }}
        onContextMenu={(e) => {
          dismissThreadHover();
          if (renamingId === thread.session_id) return;
          e.preventDefault();
          e.stopPropagation();
          setProjectMenuState(null);
          setMenuState({
            thread,
            x: Math.min(e.clientX, window.innerWidth - 196),
            y: Math.min(e.clientY, window.innerHeight - 250),
          });
        }}
        onKeyDown={(e) => {
          if (renamingId === thread.session_id) return;
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setActiveTab("threads");
            selectThread(thread.session_id);
          } else if (e.key === "F2" && !archived) {
            e.preventDefault();
            setRenameDraft(thread.title || "");
            setRenamingId(thread.session_id);
          } else if (
            e.key === "Delete" ||
            ((e.ctrlKey || e.metaKey) && e.key === "Backspace")
          ) {
            e.preventDefault();
            e.stopPropagation();
            handleSoftDeleteThread(thread.session_id);
          }
        }}
      >
        {st.key !== "idle" && (
          <span className="ade-thread-status-ico" title={st.tooltip} aria-label={st.tooltip}>
            {st.key === "running" ? (
              <Loader2 size={11} className="ade-thread-spinner spin" />
            ) : (
              <span className={`dot ${st.dotClass}`} style={{ width: 6, height: 6 }} />
            )}
          </span>
        )}
        <div className="ade-thread-main">
          {isRenamingRow ? (
            <input
              className="ade-thread-rename-input"
              autoFocus
              value={renameDraft}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void handleCommitRename(thread.session_id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCommitRename(thread.session_id);
                if (e.key === "Escape") setRenamingId(null);
              }}
            />
          ) : (
            <>
              <div className="ade-thread-title">
                {!archived && isPinned && <Pin size={10} className="ade-thread-pin-ico" />}
                <span>{thread.title || pick("未命名会话", "Untitled Chat")}</span>
              </div>
              <div className="ade-thread-trailing">
                {opts?.showProjectTag && rawProjectName && (
                  <span className="ade-thread-proj-tag" title={rawProjectName}>
                    {rawProjectName}
                  </span>
                )}
                {(st.key === "warn" || st.key === "error") && st.label && (
                  <span className={`ade-thread-state is-${st.key}`} title={st.tooltip}>
                    {st.label}
                  </span>
                )}
                {thread.worktree_path && !archived && (
                  <span className="ade-wt-ico" title={thread.worktree_path}>
                    <GitBranch size={10} aria-hidden="true" />
                  </span>
                )}
                {childDelegations.length > 0 && (
                  <span
                    className={`ade-thread-dlg-pill ${runningChildren > 0 ? "is-running" : ""}`}
                    data-testid={`sidebar-thread-delegations-badge-${thread.session_id}`}
                    title={
                      runningChildren > 0
                        ? `${runningChildren}/${childDelegations.length} 个子智能体运行中（在右上角概览面板中查看）`
                        : `${childDelegations.length} 个委派子智能体（在右上角概览面板中查看）`
                    }
                  >
                    <GitFork size={9.5} aria-hidden="true" />
                    <span>
                      {runningChildren > 0
                        ? `${runningChildren}/${childDelegations.length}`
                        : childDelegations.length}
                    </span>
                  </span>
                )}
                <span className="ade-thread-time">
                  {formatUltraCompactAgo(thread.updated_at || thread.created_at, locale)}
                </span>
              </div>
            </>
          )}
        </div>
        <div className="ade-thread-actions">
          <button
            type="button"
            className="ade-thread-act-btn"
            title={archived ? t("nav.unarchive") : t("nav.archive")}
            onClick={(e) => {
              e.stopPropagation();
              handleToggleArchiveWithUndo(thread.session_id);
            }}
          >
            {archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
          </button>
          <button
            type="button"
            className="ade-thread-act-btn"
            title={t("common.more")}
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              setMenuState(
                isMenuOpen
                  ? null
                  : { thread, x: rect.right + 4, y: Math.min(rect.top, window.innerHeight - 230) }
              );
            }}
          >
            <MoreVertical size={12} />
          </button>
        </div>
      </div>
    );
  };

  // Allow Ctrl+K Quick Search to open the Customize Workbenches popover directly
  useEffect(() => {
    const onOpenCustomize = () => {
      if (sidebarCollapsed) setSidebarCollapsed(false);
      setNavCtxMenu(null);
      setCustomizeOpen(true);
    };
    window.addEventListener("wf:open-sidebar-customize", onOpenCustomize);
    return () => window.removeEventListener("wf:open-sidebar-customize", onOpenCustomize);
  }, [sidebarCollapsed, setSidebarCollapsed]);

  // Close sidebar popovers cleanly when collapsing the sidebar
  useEffect(() => {
    if (sidebarCollapsed) {
      setCustomizeOpen(false);
      setTreeOptionsOpen(false);
      setPinPickerOpen(false);
      setNavCtxMenu(null);
    }
  }, [sidebarCollapsed]);

  // Promote Customize Workbenches popover into native Top-Layer and write final coords synchronously before first paint
  useLayoutEffect(() => {
    if (!customizeOpen) return;
    const pop = customizePopRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!pop) return;
    if (typeof pop.showPopover === "function") {
      try {
        if (!pop.matches(":popover-open")) pop.showPopover();
      } catch {
        pop.setAttribute("data-open-fallback", "1");
      }
    }
    const updatePos = () => {
      const popW = pop.offsetWidth || 264;
      const popH = pop.offsetHeight || Math.min(440, window.innerHeight - 24);
      const { left, top } = computeSidebarPopoverPos(customizeBtnRef.current, popW, popH, 96, true);
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    };
    updatePos();
    const asideEl = sidebarAsideRef.current;
    const ro =
      asideEl && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => updatePos())
        : null;
    if (ro && asideEl) ro.observe(asideEl);
    window.addEventListener("resize", updatePos);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updatePos);
      if (typeof pop.hidePopover === "function") {
        try {
          if (pop.matches(":popover-open")) pop.hidePopover();
        } catch {
          // ignore
        }
      }
      pop.removeAttribute("data-open-fallback");
    };
  }, [customizeOpen, computeSidebarPopoverPos]);

  useEffect(() => {
    if (!customizeOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (customizePopRef.current?.contains(target)) return;
      if (customizeBtnRef.current?.contains(target)) return;
      setCustomizeOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCustomizeOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [customizeOpen]);

  // Promote Sidebar Nav Context Menu into native Top-Layer
  useLayoutEffect(() => {
    if (!navCtxMenu) return;
    const pop = navCtxMenuRef.current;
    if (pop && typeof (pop as any).showPopover === "function") {
      try {
        (pop as any).showPopover();
      } catch {
        // already open
      }
    }
    return () => {
      if (pop && typeof (pop as any).hidePopover === "function") {
        try {
          (pop as any).hidePopover();
        } catch {
          // ignore
        }
      }
    };
  }, [navCtxMenu]);

  useEffect(() => {
    if (!navCtxMenu) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (navCtxMenuRef.current?.contains(target)) return;
      setNavCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setNavCtxMenu(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [navCtxMenu]);

  interface SidebarNavEntry {
    itemId: string;
    kind: "builtin" | "plugin";
    builtinId?: ConfigurableBuiltinTab;
    pluginId?: string;
    plugin?: (typeof workbenchPlugins)[number];
    tabKey: StudioTab;
    label: string;
    title: string;
    configuredPlacement: SidebarItemPlacement;
    effectivePlacement: SidebarItemPlacement;
    forcedByL2: boolean;
  }

  const getBuiltinLabel = useCallback(
    (tab: ConfigurableBuiltinTab): string => {
      switch (tab) {
        case "inbox":
          return t("nav.inbox");
        case "plugins":
          return t("nav.plugins");
        case "studio":
          return t("nav.studio");
        case "programs":
          return t("nav.programs");
        case "history":
          return t("nav.history");
        case "bots":
          return t("nav.bots");
        case "memory":
          return t("nav.memory");
      }
    },
    [t]
  );

  const renderBuiltinIcon = (tab: ConfigurableBuiltinTab, size: number): React.ReactNode => {
    switch (tab) {
      case "inbox":
        return <Inbox size={size} />;
      case "plugins":
        return <Blocks size={size} />;
      case "studio":
        return <Workflow size={size} />;
      case "programs":
        return <Layers size={size} />;
      case "history":
        return <History size={size} />;
      case "bots":
        return <Bot size={size} />;
      case "memory":
        return <Brain size={size} />;
    }
  };

  const sidebarNavEntries = useMemo<SidebarNavEntry[]>(() => {
    const pluginsByAnchor = new Map<PluginNavPlacement, typeof workbenchPlugins>();
    for (const p of workbenchPlugins) {
      const anchor = (p.ui?.nav_after || "programs") as PluginNavPlacement;
      const list = pluginsByAnchor.get(anchor);
      if (list) list.push(p);
      else pluginsByAnchor.set(anchor, [p]);
    }

    const out: SidebarNavEntry[] = [];
    const pushPluginsForAnchor = (anchor: PluginNavPlacement) => {
      const list = pluginsByAnchor.get(anchor);
      if (!list) return;
      for (const p of list) {
        const pid = p.tool_id || p.id || "";
        if (!pid) continue;
        const tabKey = makePluginWorkbenchTab(pid);
        const navLabel = (p.ui?.nav_label || p.label || pid).trim();
        const defaultInFocusMore = anchor !== "inbox";
        const configured = resolveSidebarItemPlacement(
          tabKey,
          sidebarMode,
          sidebarItemPlacement,
          defaultInFocusMore
        );
        out.push({
          itemId: tabKey,
          kind: "plugin",
          pluginId: pid,
          plugin: p,
          tabKey,
          label: navLabel,
          title: p.description || navLabel,
          configuredPlacement: configured,
          effectivePlacement: configured,
          forcedByL2: false,
        });
      }
    };

    for (const tab of CONFIGURABLE_BUILTIN_TABS) {
      const configured = resolveSidebarItemPlacement(tab, sidebarMode, sidebarItemPlacement);
      const forcedByL2 = tab === "inbox" && inboxCount > 0 && configured !== "top";
      const effective: SidebarItemPlacement = tab === "inbox" && inboxCount > 0 ? "top" : configured;
      const label = getBuiltinLabel(tab);
      const title =
        tab === "plugins"
          ? pick(
              `${availableProviders} 个真实 ACP 引擎可用 · ${onlinePlugins}/${plugins.length} 个外部插件在线`,
              `${availableProviders} ACP engines available · ${onlinePlugins}/${plugins.length} external plugins online`
            )
          : tab === "inbox" && inboxCount > 0
            ? `${label} (${inboxCount})`
            : label;
      out.push({
        itemId: tab,
        kind: "builtin",
        builtinId: tab,
        tabKey: tab,
        label,
        title,
        configuredPlacement: configured,
        effectivePlacement: effective,
        forcedByL2,
      });
      pushPluginsForAnchor(tab as PluginNavPlacement);
    }

    return out;
  }, [
    availableProviders,
    getBuiltinLabel,
    inboxCount,
    onlinePlugins,
    pick,
    plugins.length,
    sidebarItemPlacement,
    sidebarMode,
    workbenchPlugins,
  ]);

  const memoryNavEntry = useMemo(
    () => sidebarNavEntries.find((e) => e.itemId === "memory") || null,
    [sidebarNavEntries]
  );
  const showFooterMemoryChip =
    sidebarMode === "full" && memoryNavEntry?.effectivePlacement === "top";

  const topNavEntries = useMemo(
    () =>
      sidebarNavEntries.filter(
        (e) => e.effectivePlacement === "top" && !(e.itemId === "memory" && showFooterMemoryChip)
      ),
    [sidebarNavEntries, showFooterMemoryChip]
  );

  const moreNavEntries = useMemo(
    () => sidebarNavEntries.filter((e) => e.effectivePlacement === "more"),
    [sidebarNavEntries]
  );

  const railNavEntries = useMemo(
    () => sidebarNavEntries.filter((e) => e.effectivePlacement !== "hidden"),
    [sidebarNavEntries]
  );

  const activeMoreLabel = useMemo(() => {
    const matched = moreNavEntries.find((e) => e.tabKey === activeTab);
    return matched ? matched.label : null;
  }, [activeTab, moreNavEntries]);

  // When navigating (e.g. via Ctrl+K) into an item folded inside "更多工作台", auto-expand so active item is visible.
  useEffect(() => {
    if (activeMoreLabel) {
      setFocusMoreOpen(true);
    }
  }, [activeMoreLabel]);

  const openNavContextMenu = (e: React.MouseEvent, entry: SidebarNavEntry) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuState(null);
    setProjectMenuState(null);
    const menuW = 204;
    const menuH = 168;
    setNavCtxMenu({
      itemId: entry.itemId,
      label: entry.label,
      configuredPlacement: entry.configuredPlacement,
      isInbox: entry.itemId === "inbox",
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8)),
    });
  };

  const renderExpandedNavEntry = (entry: SidebarNavEntry) => {
    if (entry.kind === "plugin" && entry.plugin && entry.pluginId) {
      const pid = entry.pluginId;
      const rawBadge = workbenchBadges[pid];
      const badgeVal =
        rawBadge !== undefined && rawBadge !== null && String(rawBadge) !== ""
          ? rawBadge
          : pid === "project-mode"
            ? projects.length
            : null;
      return (
        <button
          key={entry.itemId}
          type="button"
          className={`ade-nav-item ${activeTab === entry.tabKey ? "active" : ""}`}
          data-testid={`sidebar-nav-plugin-${pid}`}
          title={entry.title}
          onClick={() => setActiveTab(entry.tabKey)}
          onContextMenu={(e) => openNavContextMenu(e, entry)}
        >
          {renderPluginIcon(entry.plugin.ui?.nav_icon || entry.plugin.ui?.header_icon, pid, 14)}
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {entry.label}
          </span>
          {badgeVal !== null && badgeVal !== undefined && String(badgeVal) !== "" && (
            <span className="ade-nav-count mono">{badgeVal}</span>
          )}
        </button>
      );
    }

    const tab = entry.builtinId!;
    let badge: React.ReactNode = null;
    if (tab === "inbox") {
      badge = inboxCount > 0 ? <span className="ade-nav-pill amber mono">{inboxCount}</span> : null;
    } else if (tab === "studio") {
      badge = <span className="ade-nav-count mono">{workflowsCount}</span>;
    } else if (tab === "programs") {
      badge = <span className="ade-nav-count mono">{programsCount}</span>;
    } else if (tab === "history") {
      badge = <span className="ade-nav-count mono">{(runsTotal || runs.length) + botFeed.length}</span>;
    } else if (tab === "bots") {
      badge = <span className="ade-nav-count mono">{botsCount}</span>;
    } else if (tab === "plugins") {
      badge = (
        <span className="ade-nav-count mono">
          {onlinePlugins > 0 ? `${availableProviders}+${onlinePlugins}` : `${availableProviders}`}
        </span>
      );
    }

    return (
      <button
        key={entry.itemId}
        type="button"
        className={`ade-nav-item ${activeTab === entry.tabKey ? "active" : ""}`}
        data-testid={`sidebar-nav-${tab}`}
        title={entry.title}
        onClick={() => setActiveTab(entry.tabKey)}
        onContextMenu={(e) => openNavContextMenu(e, entry)}
      >
        {renderBuiltinIcon(tab, 14)}
        <span>{entry.label}</span>
        {badge}
      </button>
    );
  };

  const renderCollapsedRailEntry = (entry: SidebarNavEntry) => {
    if (entry.kind === "plugin" && entry.plugin && entry.pluginId) {
      return (
        <button
          key={entry.itemId}
          type="button"
          className={`ade-icon-btn ${activeTab === entry.tabKey ? "active" : ""}`}
          data-testid={`sidebar-rail-plugin-${entry.pluginId}`}
          title={entry.label}
          tabIndex={sidebarCollapsed ? 0 : -1}
          onClick={() => setActiveTab(entry.tabKey)}
        >
          {renderPluginIcon(
            entry.plugin.ui?.nav_icon || entry.plugin.ui?.header_icon,
            entry.pluginId,
            16
          )}
        </button>
      );
    }
    const tab = entry.builtinId!;
    return (
      <button
        key={entry.itemId}
        type="button"
        className={`ade-icon-btn ${activeTab === entry.tabKey ? "active" : ""}`}
        data-testid={`sidebar-rail-${tab}`}
        title={entry.title}
        tabIndex={sidebarCollapsed ? 0 : -1}
        onClick={() => setActiveTab(entry.tabKey)}
      >
        {renderBuiltinIcon(tab, 16)}
        {tab === "inbox" && inboxCount > 0 && <span className="ade-icon-badge">{inboxCount}</span>}
      </button>
    );
  };

  return (
    <aside ref={sidebarAsideRef} className={`ade-sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
      {/* Collapsed Icon Rail Layer */}
      <div className="ade-sidebar-collapsed-layer" aria-hidden={!sidebarCollapsed} inert={!sidebarCollapsed}>
        <div className="ade-sidebar-top collapsed">
          {framelessTitlebar ? (
            <BrandHeaderCluster variant="collapsed" />
          ) : (
            <button
              type="button"
              className="ade-icon-btn ade-sidebar-toggle-btn"
              title={t("nav.expandSidebar")}
              tabIndex={sidebarCollapsed ? 0 : -1}
              onClick={() => setSidebarCollapsed(false)}
            >
              <PanelLeftOpen size={16} />
            </button>
          )}
          <button
            type="button"
            className="ade-icon-btn primary"
            title={
              activeTab !== "threads" && (activeThreadId || activeSubSessionId)
                ? pick("返回当前会话", "Return to active conversation")
                : t("nav.newChat")
            }
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => {
              if (activeTab !== "threads" && (activeThreadId || activeSubSessionId)) {
                setActiveTab("threads");
                return;
              }
              setActiveTab("threads");
              startNewThreadDraft();
            }}
          >
            <SquarePen size={15} />
          </button>
          {!framelessTitlebar && (
            <button
              type="button"
              className="ade-icon-btn"
              title={`${t("nav.quickSearch")} (Ctrl+K)`}
              tabIndex={sidebarCollapsed ? 0 : -1}
              onClick={onOpenQuickSearch}
            >
              <Search size={15} />
            </button>
          )}
        </div>

        <nav className="ade-rail-icons" data-testid="sidebar-collapsed-rail">
          {railNavEntries.map((entry) => renderCollapsedRailEntry(entry))}
        </nav>

        <div className="ade-sidebar-bottom collapsed">
          {showSidebarUpdatePill && updateStatus && (
            <button
              type="button"
              className={`ade-icon-btn ade-sidebar-update-icon ${updateStatus.status === "ready" ? "is-ready" : ""}`}
              data-testid="sidebar-collapsed-update-btn"
              title={
                updateStatus.status === "ready"
                  ? t("update.sidebarReady", { v: updateStatus.latest_version || "" })
                  : updateStatus.status === "downloading" || updateStatus.status === "verifying"
                    ? t("update.sidebarDownloading", { pct: Math.round(updateStatus.progress_pct || 0) })
                    : t("update.sidebarAvailable", { v: updateStatus.latest_version || "" })
              }
              tabIndex={sidebarCollapsed ? 0 : -1}
              onClick={() => setUpdateModalOpen(true)}
            >
              {updateStatus.status === "downloading" || updateStatus.status === "verifying" ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <ArrowDownToLine size={14} />
              )}
              <span className="ade-sidebar-update-dot" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="ade-icon-btn"
            style={{ color: privacyEnabled ? "var(--emerald)" : "var(--text-muted)" }}
            title={privacyEnabled ? t("nav.privacyOn") : t("nav.privacyOff")}
            disabled={togglingPrivacy}
            role="switch"
            aria-checked={privacyEnabled}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => void handleTogglePrivacy()}
          >
            {privacyEnabled ? <ShieldCheck size={15} /> : <ShieldOff size={15} />}
          </button>
          <button
            type="button"
            className={`ade-icon-btn ${activeTab === "settings" || settingsModalOpen ? "active" : ""}`}
            title={t("nav.settingsAndLogs")}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setActiveTab("settings")}
          >
            <Settings size={15} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title={pick("使用指南与快捷键速查 (Ctrl+/ 或 ?)", "Guide & Keyboard Shortcuts (Ctrl+/ or ?)")}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={() => setGuideOpen(true, "all")}
          >
            <HelpCircle size={15} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title={theme === "dark" ? t("nav.switchLight") : t("nav.switchDark")}
            tabIndex={sidebarCollapsed ? 0 : -1}
            onClick={onToggleTheme}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </div>

      {/* Expanded Full Sidebar Layer */}
      <div className="ade-sidebar-expanded-layer" aria-hidden={sidebarCollapsed} inert={sidebarCollapsed}>
        {/* 1. Roomy Codex-style Brand Header (actions live in WindowTitlebar when frameless) */}
        <BrandHeaderCluster
          variant="expanded"
          showActions={!framelessTitlebar}
          onOpenQuickSearch={onOpenQuickSearch}
        />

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
            <span>{t("nav.newChat")}</span>
            <Plus size={13} className="ade-new-thread-plus" aria-hidden="true" />
          </button>
        </div>

        {/* 3. Primary Navigation */}
        <nav
          ref={sidebarNavRef}
          className={`ade-nav-section ${sidebarMode === "focus" ? "is-focus-mode" : ""}`}
          aria-label={pick("主导航", "Primary Navigation")}
          data-testid="sidebar-primary-nav"
          data-sidebar-mode={sidebarMode}
        >
          {topNavEntries.map((entry) => renderExpandedNavEntry(entry))}

          <SmoothCollapse
            open={sidebarMode === "focus" || moreNavEntries.length > 0}
            durationMs={210}
            keepMounted
            className="ade-nav-more-toggle-collapse"
          >
            <div className={`ade-nav-more-row ${moreNavEntries.length === 0 ? "is-empty" : ""}`}>
              {moreNavEntries.length > 0 ? (
                <>
                  <button
                    type="button"
                    className={`ade-nav-item ade-nav-more-toggle ${focusMoreOpen ? "is-open" : ""} ${
                      activeMoreLabel ? "is-active-child" : ""
                    }`}
                    aria-expanded={focusMoreOpen}
                    data-testid="sidebar-more-toggle"
                    onClick={() => setFocusMoreOpen((v) => !v)}
                  >
                    <LayoutGrid size={14} />
                    <span className="ade-nav-more-label">{t("nav.moreWorkbench")}</span>
                    {!focusMoreOpen && activeMoreLabel && (
                      <span className="ade-nav-more-active-pill" title={activeMoreLabel}>
                        {activeMoreLabel}
                      </span>
                    )}
                    {!focusMoreOpen && !activeMoreLabel && locksCount > 0 && (
                      <span
                        className="ade-nav-pill mono"
                        title={pick(`${locksCount} 项活跃资源锁`, `${locksCount} active resource locks`)}
                      >
                        {locksCount}
                      </span>
                    )}
                    <ChevronDown size={13} className={`ade-nav-more-chevron ${focusMoreOpen ? "is-open" : ""}`} />
                  </button>
                  <button
                    ref={customizeBtnRef}
                    type="button"
                    className={`ade-nav-more-cust-btn ${customizeOpen ? "active" : ""}`}
                    data-testid="sidebar-customize-btn"
                    aria-haspopup="dialog"
                    aria-expanded={customizeOpen}
                    title={t("nav.customizeSidebar")}
                    aria-label={t("nav.customizeSidebar")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setNavCtxMenu(null);
                      setTreeOptionsOpen(false);
                      setPinPickerOpen(false);
                      setCustomizeOpen((v) => !v);
                    }}
                  >
                    <SlidersHorizontal size={12.5} />
                  </button>
                </>
              ) : (
                <button
                  ref={customizeBtnRef}
                  type="button"
                  className={`ade-nav-item ade-nav-more-toggle ade-nav-more-empty-btn ${customizeOpen ? "active" : ""}`}
                  data-testid="sidebar-customize-btn"
                  aria-haspopup="dialog"
                  aria-expanded={customizeOpen}
                  title={t("nav.customizeSidebar")}
                  aria-label={t("nav.customizeSidebar")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setNavCtxMenu(null);
                    setTreeOptionsOpen(false);
                    setPinPickerOpen(false);
                    setCustomizeOpen((v) => !v);
                  }}
                >
                  <SlidersHorizontal size={13} />
                  <span className="ade-nav-more-label">{t("nav.customizeSidebar")}</span>
                </button>
              )}
            </div>
          </SmoothCollapse>

          <SmoothCollapse
            open={moreNavEntries.length > 0 && focusMoreOpen}
            durationMs={220}
            keepMounted
            className="ade-nav-more-collapse"
          >
            <div className="ade-nav-more-list" data-testid="sidebar-more-list">
              {moreNavEntries.map((entry) => renderExpandedNavEntry(entry))}
            </div>
          </SmoothCollapse>
        </nav>

        {/* 4. Scrollable Middle Area: Projects/Threads + Pinned Micro-Cards */}
        <div className="ade-tree-section">
          <div ref={treeScrollRef} className="ade-tree-scroll" onScroll={dismissThreadHover}>
            {/* Part A: Projects & Daily Threads */}
            <div className="ade-section-head">
              <div className="ade-section-head-left">
                <span>{t("nav.projectsAndChats")}</span>
                {threadActivity.running > 0 ? (
                  <span
                    className="ade-section-live-pill is-running"
                    title={pick(`${threadActivity.running} 个会话运行中`, `${threadActivity.running} chats running`)}
                  >
                    <Loader2 size={9} className="spin" />
                    <span>{threadActivity.running} {t("nav.statusRunning")}</span>
                  </span>
                ) : threadActivity.warn > 0 ? (
                  <span
                    className="ade-section-live-pill is-warn"
                    title={pick(`${threadActivity.warn} 个会话等待确认`, `${threadActivity.warn} chats waiting approval`)}
                  >
                    <span>{threadActivity.warn} {t("nav.statusWaitingPerm")}</span>
                  </span>
                ) : null}
              </div>
              <div className="ade-section-head-actions">
                <button
                  type="button"
                  className="ade-mini-action"
                  data-testid="sidebar-add-project-btn"
                  title={t("settings.addProjectTip")}
                  aria-label={t("settings.addProjectTip")}
                  onClick={() => {
                    dismissThreadHover();
                    handleAddProject();
                  }}
                >
                  <FolderPlus size={13} />
                </button>
                <button
                  ref={treeOptionsBtnRef}
                  type="button"
                  className={`ade-mini-action ${treeOptionsOpen ? "active" : ""}`}
                  data-testid="sidebar-tree-options-btn"
                  aria-haspopup="menu"
                  aria-expanded={treeOptionsOpen}
                  title={pick("视图与折叠选项", "View & collapse options")}
                  aria-label={pick("视图与折叠选项", "View & collapse options")}
                  onClick={() => {
                    dismissThreadHover();
                    setCustomizeOpen(false);
                    setPinPickerOpen(false);
                    setNavCtxMenu(null);
                    setTreeOptionsOpen((v) => !v);
                  }}
                >
                  <SlidersHorizontal size={12.5} />
                </button>
              </div>
            </div>

            <div className="ade-tree-projects-stage" data-testid="sidebar-projects-tree">
            {treePrefs.onlyArchived ? (
              <div className="ade-recent-thread-list" data-testid="sidebar-archived-only-list">
                <div className="ade-tree-archived-banner">
                  <span>{pick(`仅显示已归档（${sortedArchivedThreads.length}）`, `Archived only (${sortedArchivedThreads.length})`)}</span>
                  <button
                    type="button"
                    className="ade-tree-archived-exit"
                    onClick={() => updateTreePrefs({ onlyArchived: false })}
                  >
                    {pick("返回全部", "Show all")}
                  </button>
                </div>
                {sortedArchivedThreads.length === 0 ? (
                  <div className="ade-tree-filter-empty">{pick("暂无已归档会话", "No archived chats")}</div>
                ) : (
                  sortedArchivedThreads.map((t) => renderThreadRow(t, true, { showProjectTag: true }))
                )}
              </div>
            ) : treeView === "recent" ? (
              (() => {
                const cap = recentExpanded ? recentSortedThreads.length : RECENT_VISIBLE_THREAD_CAP;
                const visibleRecent = recentSortedThreads.slice(0, cap);
                const hiddenRecentCount = Math.max(0, recentSortedThreads.length - visibleRecent.length);
                return (
                  <div className="ade-recent-thread-list" data-testid="sidebar-recent-threads">
                    {visibleRecent.length === 0 ? (
                      <div className="ade-tree-filter-empty">{t("nav.noChatsYet")}</div>
                    ) : (
                      <>
                        {visibleRecent.map((t) => renderThreadRow(t, false, { showProjectTag: true }))}
                        {hiddenRecentCount > 0 && (
                          <button
                            type="button"
                            className="ade-thread-more-btn"
                            data-testid="sidebar-recent-more-btn"
                            onClick={() => setRecentExpanded(true)}
                          >
                            {pick(`展开其余 ${hiddenRecentCount} 条`, `Show ${hiddenRecentCount} more`)}
                          </button>
                        )}
                        {recentExpanded && recentSortedThreads.length > RECENT_VISIBLE_THREAD_CAP && (
                          <button
                            type="button"
                            className="ade-thread-more-btn"
                            onClick={() => setRecentExpanded(false)}
                          >
                            {pick("收起", "Show less")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                );
              })()
            ) : (
              (() => {
                let hiddenEmptyCount = 0;
                const renderedProjects = projects.map((proj) => {
                  const pThreads = sortedByProject.get(proj.id) || [];
                  if (treePrefs.hideEmptyProjects && pThreads.length === 0) {
                    hiddenEmptyCount += 1;
                    return null;
                  }
                  const isCollapsed = Boolean(effectiveCollapsedByProject.get(proj.id));
                  const isProjSelected = selectedProjectId === proj.id && activeTab === "threads";
                  const projHasRunning = pThreads.some((t) => getThreadStatus(t).key === "running");
                  const projHasWarn = !projHasRunning && pThreads.some((t) => getThreadStatus(t).key === "warn");
                  const isListExpanded = Boolean(expandedProjectLists[proj.id]);
                  const sliced = sliceVisibleProjectThreads(pThreads, {
                    expanded: isListExpanded,
                    activeThreadId,
                    isUrgent: isThreadUrgent,
                    cap: treePrefs.projectCap,
                  });
                  return (
                    <div key={proj.id} className="ade-project-group">
                      <div
                        className={`ade-project-row ${isProjSelected ? "selected" : ""} ${
                          projectMenuState?.project.id === proj.id ? "menu-open" : ""
                        } ${renamingProjectId === proj.id ? "is-renaming" : ""}`}
                        onContextMenu={(e) => {
                          if (renamingProjectId === proj.id) return;
                          e.preventDefault();
                          e.stopPropagation();
                          setMenuState(null);
                          setProjectMenuState({
                            project: proj,
                            x: Math.min(e.clientX, window.innerWidth - 208),
                            y: Math.min(e.clientY, window.innerHeight - 220),
                          });
                        }}
                      >
                        {renamingProjectId === proj.id ? (
                          <div className="ade-project-rename-wrap">
                            <FolderGit2 size={13} className="ade-project-ico" />
                            <input
                              className="ade-thread-rename-input"
                              autoFocus
                              value={projectRenameDraft}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setProjectRenameDraft(e.target.value)}
                              onBlur={() => void handleCommitProjectRename(proj.id, proj.name)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void handleCommitProjectRename(proj.id, proj.name);
                                if (e.key === "Escape") setRenamingProjectId(null);
                              }}
                            />
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="ade-project-toggle"
                            aria-expanded={!isCollapsed}
                            onClick={() =>
                              updateCollapsedProjects((prev) => ({
                                ...prev,
                                [proj.id]: !isCollapsed,
                              }))
                            }
                          >
                            <ChevronDown
                              size={12}
                              className={`ade-proj-chevron ${isCollapsed ? "is-collapsed" : ""}`}
                            />
                            <FolderGit2 size={13} className="ade-project-ico" />
                            <span className="ade-project-name" title={proj.path}>
                              {proj.name}
                            </span>
                            {isCollapsed && (projHasRunning || projHasWarn) && (
                              <span
                                className="ade-project-collapsed-meta"
                                data-testid={`sidebar-project-live-${proj.id}`}
                                title={
                                  projHasRunning
                                    ? "该项目下有正在运行的会话"
                                    : "该项目下有等待授权的会话"
                                }
                              >
                                <span className="ade-project-live-ico">
                                  {projHasRunning ? (
                                    <Loader2 size={11} className="ade-thread-spinner spin" />
                                  ) : (
                                    <span
                                      className="dot warn"
                                      style={{ width: 6, height: 6 }}
                                    />
                                  )}
                                </span>
                              </span>
                            )}
                          </button>
                        )}
                        <div className="ade-project-row-actions">
                          <button
                            type="button"
                            className="ade-project-add ade-project-cfg"
                            data-testid={`sidebar-project-settings-${proj.id}`}
                            title={pick(`管理「${proj.name}」的插件、技能与 MCP 配置`, `Manage plugins, skills & MCP for "${proj.name}"`)}
                            aria-label={pick(`项目设置：${proj.name}`, `Project Settings: ${proj.name}`)}
                            onClick={() => openProjectInSettings(proj.id)}
                          >
                            <Settings size={11.5} />
                          </button>
                          <button
                            type="button"
                            className="ade-project-add"
                            title={pick(`在 ${proj.name} 中新建会话`, `New chat in ${proj.name}`)}
                            onClick={() => {
                              setActiveTab("threads");
                              startNewThreadDraft(proj.id);
                            }}
                          >
                            <Plus size={12} />
                          </button>
                        </div>
                      </div>

                      <SmoothCollapse open={!isCollapsed} keepMounted durationMs={150} className="ade-proj-collapse">
                        <div className="ade-thread-list">
                          {pThreads.length === 0 ? (
                            <div className="ade-thread-empty">{t("nav.noChatsYet")}</div>
                          ) : (
                            <>
                              {sliced.visible.map((t) => renderThreadRow(t, false))}
                              {sliced.hiddenCount > 0 && (
                                <button
                                  type="button"
                                  className="ade-thread-more-btn"
                                  data-testid={`sidebar-project-more-${proj.id}`}
                                  onClick={() =>
                                    setExpandedProjectLists((prev) => ({ ...prev, [proj.id]: true }))
                                  }
                                >
                                  {pick(`展开其余 ${sliced.hiddenCount} 条`, `Show ${sliced.hiddenCount} more`)}
                                </button>
                              )}
                              {isListExpanded && treePrefs.projectCap > 0 && pThreads.length > treePrefs.projectCap && (
                                <button
                                  type="button"
                                  className="ade-thread-more-btn"
                                  data-testid={`sidebar-project-more-${proj.id}`}
                                  onClick={() =>
                                    setExpandedProjectLists((prev) => ({ ...prev, [proj.id]: false }))
                                  }
                                >
                                  {pick("收起", "Show less")}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </SmoothCollapse>
                    </div>
                  );
                });

                return (
                  <>
                    {renderedProjects}
                    {projects.length > 0 && hiddenEmptyCount === projects.length && (
                      <div className="ade-tree-filter-empty">
                        <span>{pick(`已隐藏 ${hiddenEmptyCount} 个空项目`, `${hiddenEmptyCount} empty projects hidden`)}</span>
                        {" · "}
                        <button
                          type="button"
                          className="ade-tree-archived-exit"
                          onClick={() => updateTreePrefs({ hideEmptyProjects: false })}
                        >
                          {pick("显示", "Show")}
                        </button>
                      </div>
                    )}
                    {projects.length === 0 && (
                      <button
                        type="button"
                        className="ade-tree-empty-add-btn"
                        onClick={handleAddProject}
                      >
                        <FolderPlus size={13} />
                        <span>{t("settings.addProjectTip")}</span>
                      </button>
                    )}
                    {groupedThreads.ungrouped.length > 0 && (
                      <div className="ade-project-group">
                        <div className={`ade-project-row ${selectedProjectId === NO_PROJECT_ID && activeTab === "threads" ? "selected" : ""}`}>
                          <div className="ade-project-toggle" style={{ cursor: "default" }}>
                            <FolderX size={12.5} className="ade-project-ico" />
                            <span className="ade-project-name">{t("nav.noProjectChats")}</span>
                          </div>
                          <div className="ade-project-row-actions">
                            <button
                              type="button"
                              className="ade-project-add"
                              title={t("nav.newChat")}
                              onClick={() => {
                                setActiveTab("threads");
                                startNewThreadDraft(NO_PROJECT_ID);
                              }}
                            >
                              <Plus size={12} />
                            </button>
                          </div>
                        </div>
                        <div className="ade-thread-list">
                          {groupedThreads.ungrouped.map((t) => renderThreadRow(t, false))}
                        </div>
                      </div>
                    )}
                  </>
                );
              })()
            )}

            {!treePrefs.onlyArchived && groupedThreads.archived.length > 0 && (
              <div className="ade-project-group">
                <div className="ade-project-row">
                  <button
                    type="button"
                    className="ade-project-toggle"
                    aria-expanded={!archivedCollapsed}
                    onClick={() => setArchivedCollapsed((v) => !v)}
                  >
                    <ChevronDown
                      size={12}
                      className={`ade-proj-chevron ${archivedCollapsed ? "is-collapsed" : ""}`}
                    />
                    <Archive size={12} className="ade-project-ico" />
                    <span className="ade-project-name">{t("nav.archived")}</span>
                  </button>
                  <span className="ade-nav-count mono" style={{ marginRight: 6 }}>
                    {groupedThreads.archived.length}
                  </span>
                </div>
                <SmoothCollapse open={!archivedCollapsed} keepMounted durationMs={150} className="ade-proj-collapse">
                  <div className="ade-thread-list">
                    {groupedThreads.archived.map((t) => renderThreadRow(t, true))}
                  </div>
                </SmoothCollapse>
              </div>
            )}
            </div>

            {/* Part B: Pinned Workflows & Bots (Calm Single-Row List) */}
            {showPinnedSection && (bots.length > 0 || workflows.length > 0) && (
              <div className="ade-pin-section" data-testid="sidebar-pinned-section">
                <div className="ade-section-head ade-pin-head">
                  <button
                    type="button"
                    className="ade-pin-head-toggle"
                    aria-expanded={!pinnedSectionCollapsed}
                    onClick={() => setPinnedSectionCollapsed((v) => !v)}
                  >
                    <ChevronDown
                      size={11}
                      className={`ade-proj-chevron ${pinnedSectionCollapsed ? "is-collapsed" : ""}`}
                    />
                    <span>{t("nav.pinned")}</span>
                  </button>
                  <div className="ade-pin-head-actions">
                    <button
                      ref={pinPickerBtnRef}
                      type="button"
                      className={`ade-mini-action ${pinPickerOpen ? "active" : ""}`}
                      data-testid="sidebar-pin-picker-btn"
                      aria-haspopup="dialog"
                      aria-expanded={pinPickerOpen}
                      title={pick("自定义置顶的工作流 / 自动化", "Customize pinned workflows & automations")}
                      onClick={() => {
                        dismissThreadHover();
                        setCustomizeOpen(false);
                        setTreeOptionsOpen(false);
                        setNavCtxMenu(null);
                        setPinPickerOpen((v) => !v);
                      }}
                    >
                      <SlidersHorizontal size={12.5} />
                    </button>
                  </div>
                </div>

                <SmoothCollapse open={!pinnedSectionCollapsed} keepMounted durationMs={150} className="ade-proj-collapse">
                  <div className="ade-pin-list">
                    {pinnedItems.length === 0 ? (
                      <div className="ade-thread-empty">{pick("点击右上角按钮添加置顶项", "Click the top-right icon to pin items")}</div>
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
                              title={pick(
                                `${bot.name}（点击定位到该哨兵卡片，右侧开关可快速启停）`,
                                `${bot.name} (click to open automation card; toggle switch to enable/pause)`
                              )}
                            >
                              <span className={`ade-pin-row-ico ${enabled ? "is-on" : ""}`}>
                                {getBotIcon(bot)}
                              </span>
                              <span className="ade-pin-row-name">{bot.name}</span>
                              {count > 0 ? (
                                <span className="ade-pin-row-meta mono">{pick(`${count}次`, `${count}×`)}</span>
                              ) : !enabled ? (
                                <span className="ade-pin-row-meta">{pick("已暂停", "Paused")}</span>
                              ) : null}
                              <button
                                type="button"
                                role="switch"
                                aria-checked={enabled}
                                aria-label={`${enabled ? pick("暂停", "Pause") : pick("启用", "Enable")} ${bot.name}`}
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
                              {wfCount > 0
                                ? pick(`${wfCount}次`, `${wfCount}×`)
                                : pick(`${wf.steps?.length || 0}步`, `${wf.steps?.length || 0}s`)}
                            </span>
                            <button
                              type="button"
                              className="ade-pin-play-btn"
                              title={pick(`运行「${wf.name}」`, `Run "${wf.name}"`)}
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
                </SmoothCollapse>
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
                    <span>{t("common.rename")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    disabled={generatingTitleId === menuState.thread.session_id}
                    onClick={() => {
                      const target = menuState.thread;
                      setMenuState(null);
                      setGeneratingTitleId(target.session_id);
                      showToast(pick("正在让 AI 概括任务标题…", "Generating title with AI…"), "info");
                      void generateThreadTitle(target.session_id)
                        .then((next) => {
                          if (next) {
                            showToast(pick(`已生成标题：${next}`, `Generated title: ${next}`), "ok");
                          } else {
                            showToast(pick("AI 未能生成有效标题，请重试", "Could not generate title, please retry"), "error");
                          }
                        })
                        .finally(() => {
                          setGeneratingTitleId((cur) => (cur === target.session_id ? null : cur));
                        });
                    }}
                  >
                    <Sparkles size={13} />
                    <span>{generatingTitleId === menuState.thread.session_id ? pick("正在生成…", "Generating…") : t("nav.aiRename")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const pinned = togglePinThread(menuState.thread.session_id);
                      setMenuState(null);
                      showToast(pinned ? pick("已置顶会话", "Chat pinned") : pick("已取消置顶", "Chat unpinned"), "info");
                    }}
                  >
                    {groupedThreads.pinnedSet.has(menuState.thread.session_id) ? <PinOff size={13} /> : <Pin size={13} />}
                    <span>{groupedThreads.pinnedSet.has(menuState.thread.session_id) ? t("nav.unpin") : t("nav.pin")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => void handleCopyThread(menuState.thread)}
                  >
                    <Copy size={13} />
                    <span>{pick("复制对话记录", "Copy Transcript")}</span>
                  </button>
                  <div className="ade-thread-menu-sep" />
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const id = menuState.thread.session_id;
                      setMenuState(null);
                      handleToggleArchiveWithUndo(id);
                    }}
                  >
                    {groupedThreads.archivedSet.has(menuState.thread.session_id) ? (
                      <ArchiveRestore size={13} />
                    ) : (
                      <Archive size={13} />
                    )}
                    <span>{groupedThreads.archivedSet.has(menuState.thread.session_id) ? t("nav.unarchive") : t("nav.archive")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item danger"
                    title={pick("删除会话（支持 5 秒内撤回）", "Delete chat (undoable within 5s)")}
                    onClick={() => {
                      const id = menuState.thread.session_id;
                      setMenuState(null);
                      handleSoftDeleteThread(id);
                    }}
                  >
                    <Trash2 size={13} />
                    <span>{t("common.delete")}</span>
                  </button>
                </div>,
                document.body
              )}

            {projectMenuState &&
              createPortal(
                <div
                  ref={projectMenuRef}
                  className="ade-thread-menu"
                  data-testid="sidebar-project-context-menu"
                  style={{ left: projectMenuState.x, top: projectMenuState.y }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const pid = projectMenuState.project.id;
                      setProjectMenuState(null);
                      setActiveTab("threads");
                      startNewThreadDraft(pid);
                    }}
                  >
                    <Plus size={13} />
                    <span>{t("nav.newChat")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const pid = projectMenuState.project.id;
                      setProjectMenuState(null);
                      openProjectInSettings(pid);
                    }}
                  >
                    <Settings size={13} />
                    <span>{t("nav.projectSettings")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const target = projectMenuState.project;
                      setProjectMenuState(null);
                      setProjectRenameDraft(target.name || "");
                      setRenamingProjectId(target.id);
                    }}
                  >
                    <Pencil size={13} />
                    <span>{t("common.rename")}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-thread-menu-item"
                    onClick={() => {
                      const path = projectMenuState.project.path;
                      setProjectMenuState(null);
                      void api
                        .revealLocalPath(path)
                        .catch((err: any) => showToast(err?.message || pick("无法打开目录", "Unable to open folder"), "error"));
                    }}
                  >
                    <FolderOpen size={13} />
                    <span>{t("nav.openFolder")}</span>
                  </button>
                  <div className="ade-thread-menu-sep" />
                  <button
                    type="button"
                    className="ade-thread-menu-item danger"
                    title={pick("仅从工作台移出，不删除本地磁盘文件", "Removes from workbench only; local files stay intact")}
                    onClick={() => {
                      const target = projectMenuState.project;
                      setProjectMenuState(null);
                      void deleteProject(target.id).then((ok) => {
                        if (ok) {
                          showToast(pick(`已将项目「${target.name}」移出工作台`, `Removed "${target.name}" from workspace`), "ok");
                        } else {
                          showToast(pick("移出项目失败", "Failed to remove project"), "error");
                        }
                      });
                    }}
                  >
                    <Trash2 size={13} />
                    <span>{t("nav.removeProject")}</span>
                  </button>
                </div>,
                document.body
              )}
          </div>
        </div>

        {/* 5. Compact System Footer: Clean Row + Utility Bar */}
        <div className="ade-sidebar-bottom">
          {showSidebarUpdatePill && updateStatus && (
            <button
              type="button"
              className={`ade-sidebar-update-pill ${updateStatus.status === "ready" ? "is-ready" : ""}`}
              data-testid="sidebar-update-pill"
              onClick={() => setUpdateModalOpen(true)}
            >
              <span className="ade-sidebar-update-pill-ico" aria-hidden="true">
                {updateStatus.status === "downloading" || updateStatus.status === "verifying" ? (
                  <Loader2 size={12.5} className="spin" />
                ) : (
                  <ArrowDownToLine size={12.5} />
                )}
              </span>
              <span className="ade-sidebar-update-pill-text">
                {updateStatus.status === "ready"
                  ? t("update.sidebarReady", { v: updateStatus.latest_version || "" })
                  : updateStatus.status === "downloading" || updateStatus.status === "verifying"
                    ? t("update.sidebarDownloading", { pct: Math.round(updateStatus.progress_pct || 0) })
                    : t("update.sidebarAvailable", { v: updateStatus.latest_version || "" })}
              </span>
              <span className="ade-sidebar-update-dot" aria-hidden="true" />
            </button>
          )}
          <div className={`ade-sys-grid ${!showFooterMemoryChip ? "is-single" : ""}`}>
            <div
              className={`ade-sys-memory-slot ${!showFooterMemoryChip ? "is-hidden" : ""}`}
              aria-hidden={!showFooterMemoryChip}
            >
              <button
                type="button"
                className={`ade-sys-chip ${activeTab === "memory" ? "active" : ""}`}
                data-testid="sidebar-footer-memory"
                tabIndex={!showFooterMemoryChip ? -1 : 0}
                onClick={() => setActiveTab("memory")}
                onContextMenu={(e) => {
                  if (memoryNavEntry) openNavContextMenu(e, memoryNavEntry);
                }}
              >
                <Brain size={13.5} />
                <span>{t("nav.memory")}</span>
              </button>
            </div>
            <button
              type="button"
              className={`ade-sys-chip ${activeTab === "settings" || settingsModalOpen ? "active" : ""}`}
              onClick={() => setActiveTab("settings")}
              title={locksCount > 0 ? pick(`设置与日志（当前有 ${locksCount} 项活跃资源锁）`, `Settings & Logs (${locksCount} active locks)`) : t("nav.settingsAndLogs")}
            >
              <Settings size={13.5} />
              <span>{t("nav.settingsAndLogs")}</span>
              {locksCount > 0 && <span className="ade-sys-badge mono">{locksCount}</span>}
            </button>
          </div>

          <div className="ade-footer-bar">
            <div className="ade-privacy-group">
              <button
                type="button"
                className={`btn btn-xs btn-ghost wf-morph-btn ade-privacy-morph ${
                  togglingPrivacy ? "is-loading" : privacyEnabled ? "is-on" : "is-off"
                }`}
                data-testid="sidebar-privacy-toggle-btn"
                disabled={togglingPrivacy}
                role="switch"
                aria-checked={privacyEnabled}
                title={privacyEnabled ? t("nav.privacyOn") : t("nav.privacyOff")}
                onClick={() => void handleTogglePrivacy()}
              >
                <span
                  className={`wf-morph-slot ${
                    !togglingPrivacy && privacyEnabled ? "is-active" : "is-hidden-above"
                  }`}
                  aria-hidden={togglingPrivacy || !privacyEnabled}
                >
                  <ShieldCheck size={13} className="ade-privacy-on-ico" />
                  <span>{t("nav.privacyShortOn")}</span>
                </span>
                <span
                  className={`wf-morph-slot ${
                    togglingPrivacy ? "is-active" : privacyEnabled ? "is-hidden-below" : "is-hidden-above"
                  }`}
                  aria-hidden={!togglingPrivacy}
                >
                  <Loader2 size={12} className="spin" />
                  <span>{pick("切换中…", "Toggling…")}</span>
                </span>
                <span
                  className={`wf-morph-slot ${
                    !togglingPrivacy && !privacyEnabled ? "is-active" : "is-hidden-below"
                  }`}
                  aria-hidden={togglingPrivacy || privacyEnabled}
                >
                  <ShieldOff size={13} />
                  <span>{t("nav.privacyShortOff")}</span>
                </span>
              </button>
              <button
                type="button"
                className={`ade-privacy-log-btn ${privacyAuditTotal > 0 ? "has-hits" : ""}`}
                data-testid="sidebar-privacy-log-btn"
                title={
                  privacyAuditTotal > 0
                    ? pick(`已保护 ${privacyAuditTotal} 次（点击查看拦截与脱敏记录）`, `${privacyAuditTotal} redactions recorded (click to view audit log)`)
                    : pick("查看隐私拦截与脱敏记录", "View privacy redaction audit log")
                }
                aria-label={pick("查看隐私拦截与脱敏记录", "View privacy redaction audit log")}
                onClick={openPrivacyLogs}
              >
                <History size={12} />
                {privacyAuditTotal > 0 && (
                  <span className="mono">{privacyAuditTotal > 99 ? "99+" : privacyAuditTotal}</span>
                )}
              </button>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
              {showSidebarPerfHud && (
                <button
                  type="button"
                  className="ade-icon-btn sm"
                  data-testid="sidebar-perf-hud-btn"
                  title={
                    overviewError
                      ? pick(`连接异常：${overviewError}（点击重试）`, `Connection error: ${overviewError} (click to retry)`)
                      : pick(
                          `${health24h.statusLabel} · 最近 24h ${health24h.total24h} 次运行（点击打开性能调试面板）`,
                          `24h runs: ${health24h.total24h} · ${sseConnected ? "Live stream connected" : "Reconnecting"} (open Performance HUD)`
                        )
                  }
                  onClick={() => {
                    if (overviewError) {
                      void refreshOverview();
                      return;
                    }
                    openWindow({
                      id: "perf-hud",
                      kind: "perf",
                      title: pick("性能调试面板 (Ctrl+Shift+P)", "Performance Monitor (Ctrl+Shift+P)"),
                      runId: "",
                      w: 680,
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
                className={`ade-icon-btn sm ${sidebarMode === "focus" ? "is-mode-focus" : ""}`}
                data-testid="sidebar-mode-quick-toggle"
                title={t("nav.toggleFocusMode")}
                aria-label={t("nav.toggleFocusMode")}
                onClick={handleToggleSidebarMode}
              >
                {sidebarMode === "focus" ? <LayoutGrid size={13.5} /> : <Focus size={13.5} />}
              </button>
              <button
                type="button"
                className="ade-icon-btn sm"
                title={pick("使用指南与快捷键速查 (Ctrl+/ 或 ?)", "Guide & Shortcuts (Ctrl+/ or ?)")}
                onClick={() => setGuideOpen(true, "all")}
              >
                <HelpCircle size={14} />
              </button>
              <button
                type="button"
                className="ade-icon-btn sm"
                title={theme === "dark" ? t("nav.switchLight") : t("nav.switchDark")}
                onClick={onToggleTheme}
              >
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Top-Layer Customize Workbenches Popover (Scheme 1: Pill + Eye) */}
      {customizeOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={customizePopRef}
            {...({ popover: "manual" } as Record<string, string>)}
            role="dialog"
            aria-label={t("nav.customizeSidebar")}
            data-testid="sidebar-customize-popover"
            className="ade-sidebar-cust-popover"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ade-cust-head">
              <h3 className="ade-cust-title">{t("nav.customizeSidebar")}</h3>
              <button
                type="button"
                className={`ade-cust-reset-btn ${hasCustomSidebarOverrides ? "has-changes" : ""}`}
                data-testid="sidebar-customize-reset-btn"
                disabled={!hasCustomSidebarOverrides}
                onClick={handleResetSidebarCustomization}
              >
                {t("nav.customizeReset")}
              </button>
            </div>

            <div className="ade-cust-scroll">
              <div className="ade-cust-list">
                {sidebarNavEntries
                  .filter((e) => e.kind === "builtin")
                  .map((entry) => {
                    const tab = entry.builtinId!;
                    const cur = entry.configuredPlacement;
                    const isHidden = cur === "hidden";
                    const pillLabel =
                      cur === "top"
                        ? t("nav.placeTopPill")
                        : cur === "more"
                          ? t("nav.placeMorePill")
                          : t("nav.placeHiddenPill");
                    const pillTitle =
                      cur === "top"
                        ? t("nav.placeMore")
                        : cur === "more"
                          ? t("nav.placeTop")
                          : t("nav.customizeShowTip");
                    return (
                      <div
                        key={entry.itemId}
                        className={`ade-cust-row ${isHidden ? "is-hidden" : ""}`}
                        data-testid={`sidebar-cust-row-${tab}`}
                      >
                        <div className="ade-cust-row-main">
                          <span className="ade-cust-row-ico" aria-hidden="true">
                            {renderBuiltinIcon(tab, 13)}
                          </span>
                          <div className="ade-cust-row-text">
                            <div className="ade-cust-row-name-line">
                              <span className="ade-cust-row-name" title={entry.label}>
                                {entry.label}
                              </span>
                            </div>
                            {tab === "inbox" && cur !== "top" && (
                              <span className="ade-cust-row-sub" title={t("nav.customizeInboxL2Hint")}>
                                {t("nav.customizeInboxL2Hint")}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="ade-cust-row-controls">
                          <button
                            type="button"
                            className={`ade-cust-pill is-${cur}`}
                            data-testid={`sidebar-cust-pill-${tab}`}
                            title={pillTitle}
                            aria-label={`${entry.label}: ${pillLabel}`}
                            onClick={() => {
                              if (isHidden) {
                                handleRestoreItemVisible(entry.itemId);
                              } else {
                                handleSetItemPlacement(entry.itemId, cur === "top" ? "more" : "top");
                              }
                            }}
                          >
                            {pillLabel}
                          </button>
                          <button
                            type="button"
                            className={`ade-cust-eye-btn ${isHidden ? "is-hidden" : ""}`}
                            data-testid={`sidebar-cust-eye-${tab}`}
                            aria-pressed={isHidden}
                            title={isHidden ? t("nav.customizeShowTip") : t("nav.customizeHideTip")}
                            aria-label={`${entry.label}: ${isHidden ? t("nav.customizeShowTip") : t("nav.customizeHideTip")}`}
                            onClick={() => {
                              if (isHidden) {
                                handleRestoreItemVisible(entry.itemId);
                              } else {
                                handleSetItemPlacement(entry.itemId, "hidden");
                              }
                            }}
                          >
                            {isHidden ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>

              {workbenchPlugins.length > 0 && (
                <>
                  <div className="ade-cust-sep" />
                  <div className="ade-cust-list">
                    <div className="ade-cust-group-label">{t("nav.customizePlugins")}</div>
                    {sidebarNavEntries
                      .filter((e) => e.kind === "plugin" && e.pluginId && e.plugin)
                      .map((entry) => {
                        const pid = entry.pluginId!;
                        const cur = entry.configuredPlacement;
                        const isHidden = cur === "hidden";
                        const pillLabel =
                          cur === "top"
                            ? t("nav.placeTopPill")
                            : cur === "more"
                              ? t("nav.placeMorePill")
                              : t("nav.placeHiddenPill");
                        const pillTitle =
                          cur === "top"
                            ? t("nav.placeMore")
                            : cur === "more"
                              ? t("nav.placeTop")
                              : t("nav.customizeShowTip");
                        return (
                          <div
                            key={entry.itemId}
                            className={`ade-cust-row ${isHidden ? "is-hidden" : ""}`}
                            data-testid={`sidebar-cust-row-plugin-${pid}`}
                          >
                            <div className="ade-cust-row-main">
                              <span className="ade-cust-row-ico" aria-hidden="true">
                                {renderPluginIcon(
                                  entry.plugin!.ui?.nav_icon || entry.plugin!.ui?.header_icon,
                                  pid,
                                  13
                                )}
                              </span>
                              <div className="ade-cust-row-text">
                                <div className="ade-cust-row-name-line">
                                  <span className="ade-cust-row-name" title={entry.label}>
                                    {entry.label}
                                  </span>
                                  <span className="ade-cust-plugin-tag">{t("nav.customizePluginTag")}</span>
                                </div>
                              </div>
                            </div>
                            <div className="ade-cust-row-controls">
                              <button
                                type="button"
                                className={`ade-cust-pill is-${cur}`}
                                data-testid={`sidebar-cust-pill-plugin-${pid}`}
                                title={pillTitle}
                                aria-label={`${entry.label}: ${pillLabel}`}
                                onClick={() => {
                                  if (isHidden) {
                                    handleRestoreItemVisible(entry.itemId);
                                  } else {
                                    handleSetItemPlacement(entry.itemId, cur === "top" ? "more" : "top");
                                  }
                                }}
                              >
                                {pillLabel}
                              </button>
                              <button
                                type="button"
                                className={`ade-cust-eye-btn ${isHidden ? "is-hidden" : ""}`}
                                data-testid={`sidebar-cust-eye-plugin-${pid}`}
                                aria-pressed={isHidden}
                                title={isHidden ? t("nav.customizeShowTip") : t("nav.customizeHideTip")}
                                aria-label={`${entry.label}: ${isHidden ? t("nav.customizeShowTip") : t("nav.customizeHideTip")}`}
                                onClick={() => {
                                  if (isHidden) {
                                    handleRestoreItemVisible(entry.itemId);
                                  } else {
                                    handleSetItemPlacement(entry.itemId, "hidden");
                                  }
                                }}
                              >
                                {isHidden ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </>
              )}
            </div>

            <div className="ade-cust-sep" />

            <div
              className="ade-cust-switch-row"
              onClick={handleToggleShowPinnedSection}
            >
              <span className="ade-cust-row-name">{t("nav.customizeShowPinned")}</span>
              <button
                type="button"
                role="switch"
                aria-checked={showPinnedSection}
                aria-label={t("nav.customizeShowPinned")}
                data-testid="sidebar-toggle-pinned-section"
                className={`ade-mini-switch ${showPinnedSection ? "on" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleShowPinnedSection();
                }}
              >
                <span className="ade-mini-switch-thumb" />
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* Top-Layer Quick Right-Click Context Menu for Sidebar Nav Items */}
      {navCtxMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={navCtxMenuRef}
            {...({ popover: "manual" } as Record<string, string>)}
            role="menu"
            aria-label={navCtxMenu.label}
            data-testid="sidebar-nav-context-menu"
            className="ade-nav-ctx-menu"
            style={{ left: navCtxMenu.x, top: navCtxMenu.y }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitemradio"
              aria-checked={navCtxMenu.configuredPlacement === "top"}
              className="ade-thread-menu-item"
              data-testid="sidebar-ctx-place-top"
              onClick={() => {
                handleSetItemPlacement(navCtxMenu.itemId, "top");
                setNavCtxMenu(null);
              }}
            >
              <Pin size={13} />
              <span>{t("nav.placeTop")}</span>
              {navCtxMenu.configuredPlacement === "top" && (
                <Check size={12.5} className="ade-nav-ctx-check" />
              )}
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={navCtxMenu.configuredPlacement === "more"}
              className="ade-thread-menu-item"
              data-testid="sidebar-ctx-place-more"
              onClick={() => {
                handleSetItemPlacement(navCtxMenu.itemId, "more");
                setNavCtxMenu(null);
              }}
            >
              <LayoutGrid size={13} />
              <span>{t("nav.placeMore")}</span>
              {navCtxMenu.configuredPlacement === "more" && (
                <Check size={12.5} className="ade-nav-ctx-check" />
              )}
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={navCtxMenu.configuredPlacement === "hidden"}
              className="ade-thread-menu-item"
              data-testid="sidebar-ctx-place-hidden"
              onClick={() => {
                handleSetItemPlacement(navCtxMenu.itemId, "hidden");
                setNavCtxMenu(null);
              }}
            >
              <EyeOff size={13} />
              <span>{t("nav.placeHidden")}</span>
              {navCtxMenu.configuredPlacement === "hidden" && (
                <Check size={12.5} className="ade-nav-ctx-check" />
              )}
            </button>
            <div className="ade-thread-menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="ade-thread-menu-item"
              data-testid="sidebar-ctx-open-customize"
              onClick={() => {
                setNavCtxMenu(null);
                setCustomizeOpen(true);
              }}
            >
              <SlidersHorizontal size={13} />
              <span>{t("nav.openCustomizeSidebar")}</span>
            </button>
          </div>,
          document.body
        )}
      {treeOptionsOpen &&
        createPortal(
          <div
            ref={treeOptionsPopRef}
            popover="manual"
            data-testid="sidebar-tree-options-popover"
            aria-label={pick("视图与排序选项", "View & sort options")}
            className="ade-tree-options-host"
            onMouseEnter={cancelSubmenuClose}
            onMouseLeave={scheduleSubmenuClose}
          >
            <div ref={treeOptionsCardRef} className="ade-tree-options-card" role="menu">
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={activeSubmenu === "group"}
                className={`ade-tree-opt-row ${activeSubmenu === "group" ? "is-open" : ""}`}
                data-testid="sidebar-tree-row-group"
                onMouseEnter={(e) => openSubmenuForRow("group", e.currentTarget)}
                onClick={(e) => openSubmenuForRow("group", e.currentTarget)}
              >
                <span>{pick("分组方式", "Group by")}</span>
                <span className="ade-tree-opt-val">
                  <span>{treePrefs.view === "projects" ? pick("项目", "Project") : pick("最近", "Recent")}</span>
                  <ChevronRight size={13} className="ade-tree-opt-chev" />
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={activeSubmenu === "sort"}
                className={`ade-tree-opt-row ${activeSubmenu === "sort" ? "is-open" : ""}`}
                data-testid="sidebar-tree-row-sort"
                onMouseEnter={(e) => openSubmenuForRow("sort", e.currentTarget)}
                onClick={(e) => openSubmenuForRow("sort", e.currentTarget)}
              >
                <span>{pick("排序方式", "Sort by")}</span>
                <span className="ade-tree-opt-val">
                  <span>
                    {treePrefs.sort === "title"
                      ? pick("标题", "Title")
                      : treePrefs.sort === "created"
                        ? pick("创建时间", "Created")
                        : pick("最近更新", "Updated")}
                  </span>
                  <ChevronRight size={13} className="ade-tree-opt-chev" />
                </span>
              </button>

              {treePrefs.view === "projects" && projects.length >= 2 && (
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={activeSubmenu === "collapse"}
                  className={`ade-tree-opt-row ${activeSubmenu === "collapse" ? "is-open" : ""}`}
                  data-testid="sidebar-tree-row-collapse"
                  onMouseEnter={(e) => openSubmenuForRow("collapse", e.currentTarget)}
                  onClick={(e) => openSubmenuForRow("collapse", e.currentTarget)}
                >
                  <span>{pick("项目折叠", "Collapse")}</span>
                  <span className="ade-tree-opt-val">
                    <span>{collapseModeLabel}</span>
                    <ChevronRight size={13} className="ade-tree-opt-chev" />
                  </span>
                </button>
              )}

              <button
                type="button"
                role="switch"
                aria-checked={treePrefs.onlyArchived}
                className="ade-tree-opt-row"
                data-testid="sidebar-tree-toggle-archived"
                onMouseEnter={scheduleSubmenuClose}
                onClick={() => {
                  dismissThreadHover();
                  updateTreePrefs({ onlyArchived: !treePrefs.onlyArchived });
                }}
              >
                <span>{pick("仅限已归档", "Archived only")}</span>
                <span className={`ade-tree-switch ${treePrefs.onlyArchived ? "is-on" : ""}`} aria-hidden="true">
                  <span className="ade-tree-switch-thumb" />
                </span>
              </button>

              <div className="ade-tree-opt-divider" />

              <button
                type="button"
                aria-expanded={advancedOpen}
                className="ade-tree-opt-row"
                data-testid="sidebar-tree-advanced-toggle"
                onMouseEnter={scheduleSubmenuClose}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <span>{pick("高级", "Advanced")}</span>
                <ChevronDown size={13} className={`ade-tree-opt-chev ${advancedOpen ? "is-open" : ""}`} />
              </button>

              <SmoothCollapse open={advancedOpen} durationMs={160}>
                <div className="ade-tree-adv-body">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={treePrefs.hideEmptyProjects}
                    className="ade-tree-opt-row"
                    data-testid="sidebar-tree-toggle-hide-empty"
                    onClick={() => updateTreePrefs({ hideEmptyProjects: !treePrefs.hideEmptyProjects })}
                  >
                    <span>{pick("隐藏空项目", "Hide empty")}</span>
                    <span className={`ade-tree-switch ${treePrefs.hideEmptyProjects ? "is-on" : ""}`} aria-hidden="true">
                      <span className="ade-tree-switch-thumb" />
                    </span>
                  </button>
                  <div className="ade-tree-cap-row">
                    <span>{pick("单项目条数", "Per project")}</span>
                    <div className="ade-tree-cap-seg" role="radiogroup" aria-label={pick("单项目显示条数", "Threads per project")}>
                      {([4, 8, 0] as SidebarProjectCap[]).map((capVal) => (
                        <button
                          key={capVal}
                          type="button"
                          role="radio"
                          aria-checked={treePrefs.projectCap === capVal}
                          data-testid={`sidebar-tree-cap-${capVal}`}
                          className={`ade-tree-cap-btn ${treePrefs.projectCap === capVal ? "is-active" : ""}`}
                          onClick={() => updateTreePrefs({ projectCap: capVal })}
                        >
                          {capVal === 0 ? pick("全部", "All") : capVal}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </SmoothCollapse>

              {activeSubmenu && (
                <div
                  role="menu"
                  data-testid={`sidebar-tree-submenu-${activeSubmenu}`}
                  className={`ade-tree-submenu-card ${submenuFlipLeft ? "is-flip-left" : ""}`}
                  style={{ top: submenuTop }}
                  onMouseEnter={cancelSubmenuClose}
                  onMouseLeave={scheduleSubmenuClose}
                >
                  {activeSubmenu === "group" && (
                    <>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={treePrefs.view === "projects"}
                        className={`ade-tree-opt-item ${treePrefs.view === "projects" ? "is-active" : ""}`}
                        data-testid="sidebar-tree-opt-projects"
                        onClick={() => {
                          dismissThreadHover();
                          setTreeViewMode("projects");
                          setActiveSubmenu(null);
                          setTreeOptionsOpen(false);
                        }}
                      >
                        <FolderGit2 size={13} />
                        <span>{pick("按项目分组", "By project")}</span>
                        {treePrefs.view === "projects" && <Check size={12.5} className="ade-tree-opt-check" />}
                      </button>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={treePrefs.view === "recent"}
                        className={`ade-tree-opt-item ${treePrefs.view === "recent" ? "is-active" : ""}`}
                        data-testid="sidebar-tree-opt-recent"
                        onClick={() => {
                          dismissThreadHover();
                          setTreeViewMode("recent");
                          setActiveSubmenu(null);
                          setTreeOptionsOpen(false);
                        }}
                      >
                        <Clock size={13} />
                        <span>{pick("最近活跃", "Recent chats")}</span>
                        {treePrefs.view === "recent" && <Check size={12.5} className="ade-tree-opt-check" />}
                      </button>
                    </>
                  )}

                  {activeSubmenu === "sort" && (
                    <>
                      {(
                        [
                          { id: "updated", label: pick("最近更新", "Last updated") },
                          { id: "title", label: pick("按标题 A-Z", "Title A-Z") },
                          { id: "created", label: pick("按创建时间", "Created time") },
                        ] as Array<{ id: SidebarSortOrder; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={treePrefs.sort === opt.id}
                          className={`ade-tree-opt-item ${treePrefs.sort === opt.id ? "is-active" : ""}`}
                          data-testid={`sidebar-tree-opt-sort-${opt.id}`}
                          onClick={() => {
                            dismissThreadHover();
                            updateTreePrefs({ sort: opt.id });
                            setActiveSubmenu(null);
                            setTreeOptionsOpen(false);
                          }}
                        >
                          <span>{opt.label}</span>
                          {treePrefs.sort === opt.id && <Check size={12.5} className="ade-tree-opt-check" />}
                        </button>
                      ))}
                    </>
                  )}

                  {activeSubmenu === "collapse" && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="ade-tree-opt-item"
                        data-testid="sidebar-tree-opt-smart-reset"
                        onClick={() => {
                          dismissThreadHover();
                          handleResetSmartCollapse();
                          setActiveSubmenu(null);
                          setTreeOptionsOpen(false);
                        }}
                      >
                        <Focus size={13} />
                        <span>{pick("智能折叠", "Smart collapse")}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="ade-tree-opt-item"
                        data-testid="sidebar-tree-opt-expand-all"
                        onClick={() => {
                          dismissThreadHover();
                          handleSetAllProjectsCollapsed(false);
                          setActiveSubmenu(null);
                          setTreeOptionsOpen(false);
                        }}
                      >
                        <ChevronsUpDown size={13} />
                        <span>{pick("展开全部项目", "Expand all")}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="ade-tree-opt-item"
                        data-testid="sidebar-tree-opt-collapse-all"
                        onClick={() => {
                          dismissThreadHover();
                          handleSetAllProjectsCollapsed(true);
                          setActiveSubmenu(null);
                          setTreeOptionsOpen(false);
                        }}
                      >
                        <ChevronsDownUp size={13} />
                        <span>{pick("折叠全部项目", "Collapse all")}</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
      {pinPickerOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={pinPickerPopRef}
            {...({ popover: "manual" } as Record<string, string>)}
            role="dialog"
            aria-label={pick("选择置顶项", "Customize pinned items")}
            data-testid="sidebar-pin-picker-popover"
            className="ade-pin-picker ade-pin-picker-popover"
            onClick={(e) => e.stopPropagation()}
          >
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
          </div>,
          document.body
        )}
      <ThreadHoverCard
        open={Boolean(
          hoverPreview &&
            !menuState &&
            !renamingId &&
            !customizeOpen &&
            !treeOptionsOpen &&
            !pinPickerOpen
        )}
        placement="right"
        anchorRect={hoverPreview?.rect ?? null}
        data={hoverPreview?.data ?? null}
      />
    </aside>
  );
};
