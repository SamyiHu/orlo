import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { WindowTitlebar, useFramelessTitlebar } from "./components/WindowTitlebar";
import {
  AlertTriangle,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Play,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  SlidersHorizontal,
  Square,
  Workflow,
} from "lucide-react";
import { AppSidebar } from "./components/AppSidebar";
import { DailyWorkbench } from "./components/DailyWorkbench";
import { LeftRail } from "./components/LeftRail";
import { RightDock } from "./components/RightDock";
import { StudioSubSessionStage } from "./components/StudioSubSessionStage";
import { WorkflowSwitcher } from "./components/WorkflowSwitcher";
import { FloatingWindowHost } from "./components/FloatingWindowHost";
import { ImageLightbox } from "./components/ImageLightbox";
import { PluginFloatingOrbs } from "./components/PluginFloatingOrbs";
import { LaunchRunModal } from "./components/LaunchRunModal";
import { CreateProjectModal } from "./components/CreateProjectModal";
import { FsPickerModal } from "./components/FsPickerModal";
import { SkillImportModal } from "./components/SkillImportModal";
import { QuickGuideModal } from "./components/QuickGuideModal";
import { SectionGuideFloat } from "./components/SectionGuideFloat";
import { QuickSearchModal } from "./components/QuickSearchModal";
import { UpdateModal } from "./components/UpdateModal";
import { FileRefContextMenuHost } from "./components/FileRefContextMenuHost";
import { ToastHost } from "./components/ToastHost";
import { api, isMobileInboxPath } from "./api/client";
import { resolveLocale, syncBackendLocale, useI18n } from "./i18n";
import {
  notifyDesktopAppReady,
  persistDesktopTheme,
  registerNotificationNavigationHandler,
  resolveNotificationNavigation,
} from "./utils/desktopNotify";
import { hasBlockingOverlay, isEditableOrTerminalTarget } from "./utils/keyboard";
import {
  formatComboDisplay,
  getEffectiveShortcut,
  isRecordingShortcut,
  matchesShortcut,
} from "./utils/shortcuts";
import { perfMonitor } from "./utils/perfMonitor";
import { installAutoHideScrollbars } from "./utils/autoHideScrollbars";
import {
  applyActiveThemeFromBackend,
  applyUiPrefsToDom,
  loadUiPrefs,
  resolveAutoUiScale,
  saveUiPrefs,
  withInstantThemeSwitch,
} from "./utils/uiPrefs";
import { extractPluginIdFromTab, isPluginWorkbenchTab, useGraphStore } from "./stores/graphStore";
import { useNavHistoryStore, type NavHistoryEntry } from "./stores/navHistoryStore";
import {
  applyEmbeddedBrowserHostEvent,
  type EmbeddedBrowserHostEventPayload,
  usePluginUiStore,
} from "./stores/pluginUiStore";
import { useRunStore } from "./stores/runStore";
import { useUpdateStore } from "./stores/updateStore";
import { useWorkbenchStore } from "./stores/workbenchStore";
import { useWindowStore } from "./stores/windowStore";

const StudioCanvas = lazy(() => import("./components/StudioCanvas").then((m) => ({ default: m.StudioCanvas })));
const ProgramsView = lazy(() => import("./components/ProgramsView").then((m) => ({ default: m.ProgramsView })));
const HistoryView = lazy(() => import("./components/HistoryView").then((m) => ({ default: m.HistoryView })));
const PluginsView = lazy(() => import("./components/SecondaryViews").then((m) => ({ default: m.PluginsView })));
const MemoryView = lazy(() => import("./components/MemoryView").then((m) => ({ default: m.MemoryView })));
const SettingsView = lazy(() => import("./components/SettingsView").then((m) => ({ default: m.SettingsView })));
const ProjectSettingsView = lazy(() =>
  import("./components/ProjectSettingsView").then((m) => ({ default: m.ProjectSettingsView }))
);
const BotsView = lazy(() => import("./components/WorkbenchViews").then((m) => ({ default: m.BotsView })));
const InboxView = lazy(() => import("./components/WorkbenchViews").then((m) => ({ default: m.InboxView })));
const PluginWorkbenchView = lazy(() =>
  import("./components/PluginWorkbenchView").then((m) => ({ default: m.PluginWorkbenchView }))
);
const MobileInboxView = lazy(() =>
  import("./components/MobileInboxView").then((m) => ({ default: m.MobileInboxView }))
);

const ViewFallback: React.FC = () => {
  const { t } = useI18n();
  return (
    <div className="wf-page" style={{ alignItems: "center", justifyContent: "center", minHeight: 240 }}>
      <span className="wf-muted">{t("common.loading")}</span>
    </div>
  );
};

const DesktopApp: React.FC = () => {
  const { pick, t } = useI18n();
  const [paletteOpen, setPaletteOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("wf_studio_left_rail_v2") === "1";
  });
  const [runRailOpen, setRunRailOpen] = useState<boolean>(true);
  const [rightDockOpen, setRightDockOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("wf_studio_right_dock_v2") === "1";
  });
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const frameless = useFramelessTitlebar();
  const [studioTier, setStudioTier] = useState<"wide" | "medium" | "narrow">(() => {
    if (typeof window === "undefined") return "wide";
    if (window.innerWidth >= 1340) return "wide";
    return window.innerWidth >= 1000 ? "medium" : "narrow";
  });
  const [studioBodyEl, setStudioBodyEl] = useState<HTMLElement | null>(null);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);
  const selectedEdgeId = useGraphStore((s) => s.selectedEdgeId);

  useEffect(() => {
    window.localStorage.setItem("wf_studio_left_rail_v2", paletteOpen ? "1" : "0");
  }, [paletteOpen]);

  useEffect(() => {
    window.localStorage.setItem("wf_studio_right_dock_v2", rightDockOpen ? "1" : "0");
  }, [rightDockOpen]);

  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const settingsModalOpen = useGraphStore((s) => s.settingsModalOpen);
  const closeSettingsModal = useGraphStore((s) => s.closeSettingsModal);
  const mode = useGraphStore((s) => s.mode);
  const studioSubSession = useGraphStore((s) => s.studioSubSession);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);

  // Measure live .studio-body width (via callback ref so it attaches cleanly after <Suspense> resolves)
  useEffect(() => {
    if (!studioBodyEl || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const measure = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const w = studioBodyEl.getBoundingClientRect().width;
        if (w <= 0) return;
        const next: "wide" | "medium" | "narrow" =
          w >= 1080 ? "wide" : w >= 760 ? "medium" : "narrow";
        setStudioTier((prev) => (prev === next ? prev : next));
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(studioBodyEl);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [studioBodyEl]);

  // Open right inspector on explicit node/edge selection; enforce mutual exclusion on non-wide tiers
  useEffect(() => {
    if (selectedNodeId || selectedEdgeId) {
      setRightDockOpen(true);
      if (studioTier !== "wide") {
        if (mode === "build") setPaletteOpen(false);
        else setRunRailOpen(false);
      }
    }
  }, [selectedNodeId, selectedEdgeId, studioTier, mode]);

  // If viewport shrinks into medium/narrow while both side drawers are open, auto-collapse the left rail
  useEffect(() => {
    if (studioTier === "wide") return;
    const leftOpen = mode === "build" ? paletteOpen : runRailOpen;
    if (leftOpen && rightDockOpen) {
      if (mode === "build") setPaletteOpen(false);
      else setRunRailOpen(false);
    }
  }, [studioTier, mode, paletteOpen, runRailOpen, rightDockOpen]);

  const handleToggleLeftRail = useCallback(() => {
    if (mode === "build") {
      setPaletteOpen((prev) => {
        const next = !prev;
        if (next && studioTier !== "wide") setRightDockOpen(false);
        return next;
      });
    } else {
      setRunRailOpen((prev) => {
        const next = !prev;
        if (next && studioTier !== "wide") setRightDockOpen(false);
        return next;
      });
    }
  }, [mode, studioTier]);

  const handleToggleRightDock = useCallback(() => {
    setRightDockOpen((prev) => {
      const next = !prev;
      if (next && studioTier !== "wide") {
        if (mode === "build") setPaletteOpen(false);
        else setRunRailOpen(false);
      }
      return next;
    });
  }, [mode, studioTier]);

  const [theme, setTheme] = useState<"dark" | "light">(() => {
    if (typeof window !== "undefined") {
      const urlTheme = new URLSearchParams(window.location.search).get("theme");
      if (urlTheme === "light" || urlTheme === "dark") return urlTheme;
      const saved = window.localStorage.getItem("wf_studio_theme");
      if (saved === "light" || saved === "dark") return saved;
      if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
        return "light";
      }
    }
    return "dark";
  });

  const setMode = useGraphStore((s) => s.setMode);
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const isDirty = useGraphStore((s) => s.isDirty);
  const saving = useGraphStore((s) => s.saving);
  const validation = useGraphStore((s) => s.validation);
  const saveCurrentGraph = useGraphStore((s) => s.saveCurrentGraph);
  const loadGraph = useGraphStore((s) => s.loadGraph);
  const loadSkills = useGraphStore((s) => s.loadSkills);

  // Record global view / thread / workflow navigation history for titlebar Back / Forward
  const activeWorkflowId = activeGraph?.id || null;
  useEffect(() => {
    useNavHistoryStore.getState().record({
      tab: activeTab,
      threadId: activeTab === "threads" ? activeThreadId : null,
      workflowId: activeTab === "studio" ? activeWorkflowId : null,
    });
  }, [activeTab, activeThreadId, activeWorkflowId]);

  const applyNavEntry = useCallback(
    (entry: NavHistoryEntry | null) => {
      if (!entry) return;
      setActiveTab(entry.tab);
      if (entry.tab === "threads") {
        if (entry.threadId) {
          selectThread(entry.threadId);
        } else {
          startNewThreadDraft();
        }
      } else if (entry.tab === "studio" && entry.workflowId) {
        void loadGraph(entry.workflowId);
      }
      requestAnimationFrame(() => {
        useNavHistoryStore.getState().finishRestore();
      });
    },
    [setActiveTab, selectThread, startNewThreadDraft, loadGraph]
  );

  const handleNavigateBack = useCallback(() => {
    applyNavEntry(useNavHistoryStore.getState().stepBack());
  }, [applyNavEntry]);

  const handleNavigateForward = useCallback(() => {
    applyNavEntry(useNavHistoryStore.getState().stepForward());
  }, [applyNavEntry]);

  // Global Alt+Left / Alt+Right and mouse side-button navigation
  useEffect(() => installAutoHideScrollbars(), []);

  useEffect(() => {
    const onNavKey = (e: KeyboardEvent) => {
      if (isRecordingShortcut() || hasBlockingOverlay()) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === "ArrowLeft" && !isEditableOrTerminalTarget(e.target)) {
          if (useNavHistoryStore.getState().index > 0) {
            e.preventDefault();
            handleNavigateBack();
          }
        } else if (e.key === "ArrowRight" && !isEditableOrTerminalTarget(e.target)) {
          const st = useNavHistoryStore.getState();
          if (st.index < st.entries.length - 1) {
            e.preventDefault();
            handleNavigateForward();
          }
        }
      }
    };
    const onMouseUp = (e: MouseEvent) => {
      if (hasBlockingOverlay()) return;
      if (e.button === 3) {
        if (useNavHistoryStore.getState().index > 0) {
          e.preventDefault();
          handleNavigateBack();
        }
      } else if (e.button === 4) {
        const st = useNavHistoryStore.getState();
        if (st.index < st.entries.length - 1) {
          e.preventDefault();
          handleNavigateForward();
        }
      }
    };
    window.addEventListener("keydown", onNavKey);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onNavKey);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [handleNavigateBack, handleNavigateForward]);

  // Sync Studio / secondary-tab right-panel state with global titlebar
  useEffect(() => {
    if (activeTab === "threads") return;
    if (activeTab === "studio") {
      useNavHistoryStore.getState().setRightPanel({
        visible: true,
        active: rightDockOpen,
        badgeCount: 0,
        tooltip: rightDockOpen ? "收起属性检查器" : "展开属性检查器",
      });
      const onToggleRight = () => handleToggleRightDock();
      window.addEventListener("wf:titlebar-toggle-right-panel", onToggleRight);
      return () => window.removeEventListener("wf:titlebar-toggle-right-panel", onToggleRight);
    }
    useNavHistoryStore.getState().setRightPanel({
      visible: false,
      active: false,
      badgeCount: 0,
      tooltip: "",
    });
  }, [activeTab, rightDockOpen, handleToggleRightDock]);

  const activeRun = useRunStore((s) => s.activeRun);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);
  const cancelRun = useRunStore((s) => s.cancelRun);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const refreshRuns = useRunStore((s) => s.refreshRuns);
  const refreshBots = useRunStore((s) => s.refreshBots);
  const reloadWorkflows = useRunStore((s) => s.reloadWorkflows);
  const connectEvents = useRunStore((s) => s.connectEvents);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);

  const studioErrCount = (validation?.issues || []).filter((i) => i.severity === "error").length;
  const runMatchesGraph = Boolean(activeRun && activeGraph && activeRun.workflow_id === activeGraph.id);

  const handleSaveGraph = async () => {
    const res = await saveCurrentGraph();
    if (res.ok) {
      showToast("工作流已校验并保存", "ok");
      void refreshOverview();
    } else {
      showToast(res.error || "保存失败", "error");
    }
  };

  useEffect(() => {
    const onResize = () => {
      const cur = loadUiPrefs();
      if (!cur.uiScale || cur.uiScale <= 0) applyUiPrefsToDom(cur);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isRecordingShortcut()) return;
      const cur = loadUiPrefs();
      const kb = cur.keybindings;
      const resetCombo = getEffectiveShortcut("global.zoomReset", kb);
      const resetHint = resetCombo ? `（${formatComboDisplay(resetCombo, true)} 恢复自动）` : "";
      if (matchesShortcut(e, "global.zoomIn", kb)) {
        e.preventDefault();
        const base = cur.uiScale > 0 ? cur.uiScale : resolveAutoUiScale();
        const next = Math.min(1.4, Math.round((base + 0.05) * 100) / 100);
        saveUiPrefs({ uiScale: next });
        showToast(`界面缩放 ${Math.round(next * 100)}%${resetHint}`, "info");
      } else if (matchesShortcut(e, "global.zoomOut", kb)) {
        e.preventDefault();
        const base = cur.uiScale > 0 ? cur.uiScale : resolveAutoUiScale();
        const next = Math.max(0.85, Math.round((base - 0.05) * 100) / 100);
        saveUiPrefs({ uiScale: next });
        showToast(`界面缩放 ${Math.round(next * 100)}%${resetHint}`, "info");
      } else if (matchesShortcut(e, "global.zoomReset", kb)) {
        e.preventDefault();
        saveUiPrefs({ uiScale: 0 });
        const auto = resolveAutoUiScale();
        showToast(`已恢复自动缩放（${Math.round(auto * 100)}%）`, "info");
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showToast]);

  const refreshWorkbench = useWorkbenchStore((s) => s.refreshAll);
  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const setPreferredPermissionPolicy = useWorkbenchStore((s) => s.setPreferredPermissionPolicy);
  const setUseWorktreeForNew = useWorkbenchStore((s) => s.setUseWorktreeForNew);

  useLayoutEffect(() => {
    withInstantThemeSwitch(() => {
      document.documentElement.setAttribute("data-theme", theme);
      applyUiPrefsToDom(loadUiPrefs());
    });
    window.localStorage.setItem("wf_studio_theme", theme);
    void persistDesktopTheme(theme);
  }, [theme]);

  // R5: Global toggle helper that keeps backend runs/themes.json synced
  const handleToggleTheme = () => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      void api.applyTheme({ mode: next }).catch(() => {});
      return next;
    });
  };

  // R5: Initial theme hydration from backend, live SSE sync, and window.__WORKFLOW_THEME_API__ bridge
  useEffect(() => {
    const urlTheme = new URLSearchParams(window.location.search).get("theme");
    void api
      .listThemes()
      .then((res) => {
        if (!res?.active) return;
        const hasCustom =
          Boolean(res.active.custom_theme_id) ||
          Boolean(res.active.wallpaper?.image_url) ||
          Object.keys(res.active.tokens || {}).length > 0 ||
          Boolean(
            res.active.custom_colors?.dark?.background ||
              res.active.custom_colors?.dark?.accent ||
              res.active.custom_colors?.light?.background ||
              res.active.custom_colors?.light?.accent
          );
        const serverMode = res.active.mode === "light" ? "light" : "dark";
        if (hasCustom || (!urlTheme && (serverMode !== "dark" || res.active.style !== "apple"))) {
          applyActiveThemeFromBackend(res.active, (m) => setTheme(m));
        }
      })
      .catch(() => {});

    const onThemeUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (detail?.active) {
        applyActiveThemeFromBackend(detail.active, (m) => setTheme(m));
      }
    };
    window.addEventListener("wf:theme_updated", onThemeUpdated);

    // Hydrate software update state & subscribe to real-time SSE download progress
    void useUpdateStore.getState().refreshStatus();
    const onAppUpdateState = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (detail && typeof detail === "object" && typeof detail.status === "string") {
        useUpdateStore.getState().applyServerStatus(detail);
      }
    };
    window.addEventListener("wf:app_update_state", onAppUpdateState);

    // Top-level listener for proactive AI embedded browser reveal/hide events
    let disposed = false;
    let unlistenEmbedded: (() => void) | null = null;
    const handleEmbeddedEvent = (raw: unknown) => {
      if (disposed || !raw || typeof raw !== "object") return;
      const payload = raw as EmbeddedBrowserHostEventPayload;
      if (payload.kind !== "ai_reveal" && payload.kind !== "ai_hide") return;
      const runDispatch = (plugins?: Parameters<typeof applyEmbeddedBrowserHostEvent>[1]["plugins"]) => {
        if (disposed) return;
        const gs = useGraphStore.getState();
        const ps = usePluginUiStore.getState();
        applyEmbeddedBrowserHostEvent(payload, {
          plugins,
          activeTab: gs.activeTab,
          setActiveTab: gs.setActiveTab,
          activeSplitPluginId: ps.activeSplitPluginId,
          openPluginSplitPane: ps.openPluginSplitPane,
          closePluginSplitPane: ps.closePluginSplitPane,
          wasDismissedRecently: ps.wasPluginSplitDismissedRecently,
        });
      };
      const curOverview = useRunStore.getState().overview;
      if (curOverview?.plugins) {
        runDispatch(curOverview.plugins);
      } else {
        void useRunStore
          .getState()
          .refreshOverview()
          .then((ov) => {
            if (ov?.plugins) runDispatch(ov.plugins);
          })
          .catch(() => {});
      }
    };
    const onDomEmbeddedEvent = (ev: Event) => {
      handleEmbeddedEvent((ev as CustomEvent)?.detail);
    };
    window.addEventListener("wf:embedded-webview-event", onDomEmbeddedEvent);
    const tauriListen = (window as unknown as {
      __TAURI__?: {
        event?: {
          listen?: (
            name: string,
            cb: (ev: { payload?: unknown }) => void
          ) => Promise<() => void>;
        };
      };
    }).__TAURI__?.event?.listen;
    if (typeof tauriListen === "function") {
      void tauriListen("wf:embedded-webview-event", (ev) => {
        handleEmbeddedEvent(ev?.payload);
      })
        .then((fn) => {
          if (disposed) {
            try {
              fn();
            } catch {
              // ignore
            }
          } else {
            unlistenEmbedded = fn;
          }
        })
        .catch(() => {});
    }

    const bridge = {
      getActive: () => api.getActiveTheme(),
      listThemes: () => api.listThemes(),
      applyTheme: async (patch: Parameters<typeof api.applyTheme>[0]) => {
        const res = await api.applyTheme(patch);
        if (res?.active) applyActiveThemeFromBackend(res.active, (m) => setTheme(m));
        return res;
      },
      saveTheme: async (payload: Parameters<typeof api.saveTheme>[0]) => {
        const res = await api.saveTheme(payload);
        if (res?.active && payload.apply !== false) {
          applyActiveThemeFromBackend(res.active, (m) => setTheme(m));
        }
        return res;
      },
      deleteTheme: async (themeId: string) => {
        const res = await api.deleteTheme(themeId);
        if (res?.active) applyActiveThemeFromBackend(res.active, (m) => setTheme(m));
        return res;
      },
      resetTheme: async () => {
        const res = await api.resetTheme();
        if (res?.active) applyActiveThemeFromBackend(res.active, (m) => setTheme(m));
        return res;
      },
      uploadWallpaper: (file: File) => api.uploadThemeWallpaper(file),
    };
    (window as any).__WORKFLOW_THEME_API__ = bridge;

    return () => {
      disposed = true;
      window.removeEventListener("wf:theme_updated", onThemeUpdated);
      window.removeEventListener("wf:app_update_state", onAppUpdateState);
      window.removeEventListener("wf:embedded-webview-event", onDomEmbeddedEvent);
      if (unlistenEmbedded) {
        try {
          unlistenEmbedded();
        } catch {
          // ignore
        }
        unlistenEmbedded = null;
      }
      if ((window as any).__WORKFLOW_THEME_API__ === bridge) {
        delete (window as any).__WORKFLOW_THEME_API__;
      }
    };
  }, []);

  useEffect(() => {
    perfMonitor.markBoot("app_mount", "React 应用挂载");
    const prefs = loadUiPrefs();
    applyUiPrefsToDom(prefs);
    if (prefs.defaultTab && prefs.defaultTab !== "daily") {
      useGraphStore.getState().setActiveTab(prefs.defaultTab);
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isRecordingShortcut()) return;
      const kb = loadUiPrefs().keybindings;
      if (matchesShortcut(e, "global.perfHud", kb)) {
        e.preventDefault();
        const ws = useWindowStore.getState();
        const existing = ws.windows.find((w) => w.id === "perf-hud");
        if (existing && !existing.minimized) {
          ws.closeWindow("perf-hud");
        } else {
          const comboText = formatComboDisplay(getEffectiveShortcut("global.perfHud", kb), true);
          const isEnNow = resolveLocale(loadUiPrefs().locale) === "en-US";
          ws.openWindow({
            id: "perf-hud",
            kind: "perf",
            title: isEnNow
              ? comboText
                ? `Performance Monitor (${comboText})`
                : "Performance Monitor"
              : comboText
                ? `性能调试面板 (${comboText})`
                : "性能调试面板",
            runId: "",
            w: 680,
            h: 470,
          });
        }
        return;
      }
      if (matchesShortcut(e, "global.quickSearch", kb)) {
        e.preventDefault();
        setQuickSearchOpen((v) => !v);
        return;
      }
      if (matchesShortcut(e, "global.toggleSidebar", kb)) {
        e.preventDefault();
        const wb = useWorkbenchStore.getState();
        wb.setSidebarCollapsed(!wb.sidebarCollapsed);
        return;
      }
      if (matchesShortcut(e, "global.newThread", kb)) {
        if (document.querySelector(".modal-backdrop, .ade-prog-modal-backdrop, .ade-qsearch-backdrop")) return;
        e.preventDefault();
        useGraphStore.getState().setActiveTab("threads");
        useWorkbenchStore.getState().startNewThreadDraft();
        return;
      }
      if (matchesShortcut(e, "global.toggleTerminal", kb)) {
        e.preventDefault();
        const curTab = useGraphStore.getState().activeTab;
        if (curTab !== "threads") {
          useGraphStore.getState().setActiveTab("threads");
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent("wf:toggle-terminal", { detail: { forceOpen: true } }));
          }, 40);
        } else {
          window.dispatchEvent(new CustomEvent("wf:toggle-terminal", { detail: { forceOpen: false } }));
        }
        return;
      }
      if (matchesShortcut(e, "global.shortcutsGuide", kb)) {
        e.preventDefault();
        const wb = useWorkbenchStore.getState();
        if (wb.guideOpen && wb.guideTab === "shortcuts") {
          wb.setGuideOpen(false);
        } else {
          wb.setGuideOpen(true, "shortcuts");
        }
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "?") {
        if (!isEditableOrTerminalTarget(e.target) && !hasBlockingOverlay()) {
          e.preventDefault();
          useWorkbenchStore.getState().setGuideOpen(true, "shortcuts");
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        if (
          useGraphStore.getState().activeTab !== "studio" &&
          !isEditableOrTerminalTarget(e.target) &&
          !hasBlockingOverlay()
        ) {
          const wb = useWorkbenchStore.getState();
          if (wb.hasPendingThreadDelete()) {
            e.preventDefault();
            const restored = wb.undoLastThreadDelete();
            if (restored) {
              useRunStore.getState().showToast(`已撤回删除「${restored.title || "未命名会话"}」`, "ok");
            }
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const disconnect = connectEvents();
    void loadSkills();
    void refreshRuns();
    void refreshBots();
    const wbPromise = refreshWorkbench()
      .then(() => perfMonitor.markBoot("workbench_ready", "会话与项目就绪"))
      .catch(() => {});
    void api.getSettings().then((cfg) => {
      if (cfg?.general) {
        if (cfg.general.default_provider_id) setPreferredProviderId(cfg.general.default_provider_id);
        if (cfg.general.default_permission_policy) setPreferredPermissionPolicy(cfg.general.default_permission_policy);
        setUseWorktreeForNew(Boolean(cfg.general.default_use_worktree));
        const resolved = resolveLocale(prefs.locale);
        if (cfg.general.ui_locale !== resolved) {
          syncBackendLocale(resolved);
        }
      }
    }).catch(() => {});
    void refreshOverview().then((ov) => {
      perfMonitor.markBoot("overview_ready", "全局总览就绪");
      const wfs = ov?.workflows || [];
      if (wfs.length > 0) {
        const preferred =
          wfs.find((w) => w.id === "svd_agentic_pipeline") ||
          wfs.find((w) => w.source_format === "graph_json") ||
          wfs[0];
        void loadGraph(preferred.id);
      }
    }).catch(() => {});

    // Reveal as soon as fast workbench data (~20ms) paints; never block on /api/overview
    let revealed = false;
    const revealUi = () => {
      if (revealed) return;
      revealed = true;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          perfMonitor.markBoot("boot_mask_hidden", "首屏遮罩淡出（可交互）");
          (window as any).__hideBootMask?.();
          void notifyDesktopAppReady();
        });
      });
    };
    const fallbackTimer = window.setTimeout(revealUi, 800);
    void wbPromise.finally(() => {
      window.clearTimeout(fallbackTimer);
      revealUi();
    });

    const unregisterNotifNav = registerNotificationNavigationHandler((target) => {
      const gs = useGraphStore.getState();
      const wb = useWorkbenchStore.getState();
      const rs = useRunStore.getState();
      resolveNotificationNavigation(target, {
        activeThreadId: wb.activeThreadId,
        activeSubSessionId: wb.activeSubSessionId,
        threads: wb.threads,
        delegations: wb.delegations,
        closeSettingsModal: gs.closeSettingsModal,
        setActiveTab: gs.setActiveTab,
        selectThread: wb.selectThread,
        openSubSession: wb.openSubSession,
        closeSubSession: wb.closeSubSession,
        selectRun: rs.selectRun,
        openInboxFilter: (filter) => {
          try {
            window.sessionStorage.setItem("wf_inbox_filter", filter);
          } catch {
            // ignore
          }
          window.dispatchEvent(new CustomEvent("wf:open-inbox-filter", { detail: filter }));
        },
        focusPermissionDock: (detail) => {
          window.dispatchEvent(new CustomEvent("wf:focus-permission-dock", { detail }));
        },
      });
    });

    return () => {
      unregisterNotifNav();
      window.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(fallbackTimer);
      disconnect();
    };
  }, [
    connectEvents,
    loadGraph,
    loadSkills,
    refreshBots,
    refreshOverview,
    refreshRuns,
    refreshWorkbench,
    setPreferredPermissionPolicy,
    setPreferredProviderId,
    setUseWorktreeForNew,
  ]);

  return (
    <div className="ade-app-frame">
      <WindowTitlebar
        frameless={frameless}
        onOpenQuickSearch={() => setQuickSearchOpen(true)}
        onNavigateBack={handleNavigateBack}
        onNavigateForward={handleNavigateForward}
      />
      <div className="ade-shell">
        <AppSidebar
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onOpenQuickSearch={() => setQuickSearchOpen(true)}
          framelessTitlebar={frameless}
        />

      <div className="ade-content-host">
        {activeTab === "threads" && <DailyWorkbench framelessTitlebar={frameless} />}

        <Suspense fallback={<ViewFallback />}>
          {activeTab === "studio" && (
            <div className="ade-studio-stage" data-studio-tier={studioTier}>
              {!(mode === "run" && studioSubSession) && (
              <div className="ade-studio-subbar">
                <div className="ade-studio-subbar-left">
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    style={(mode === "build" ? paletteOpen : runRailOpen) ? { background: "var(--bg-elevated)", color: "var(--text)" } : undefined}
                    title={(mode === "build" ? paletteOpen : runRailOpen)
                      ? (mode === "build" ? pick("收起节点库", "Hide Node Palette") : pick("收起运行记录", "Hide Run List"))
                      : (mode === "build" ? pick("展开节点组件库", "Show Node Palette") : pick("展开运行记录", "Show Run List"))}
                    onClick={handleToggleLeftRail}
                  >
                    {(mode === "build" ? paletteOpen : runRailOpen) ? <PanelLeftClose size={13} /> : (mode === "build" ? <Plus size={13} /> : <PanelLeftOpen size={13} />)}
                    <span>{mode === "build" ? pick("节点库", "Nodes") : pick("记录", "Runs")}</span>
                  </button>
                  <WorkflowSwitcher />
                  <div className="seg-control">
                    <button
                      type="button"
                      className={`seg-btn ${mode === "build" ? "active" : ""}`}
                      onClick={() => setMode("build")}
                    >
                      <Workflow size={13} />
                      <span>{pick("编排", "Build")}</span>
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${mode === "run" ? "active" : ""}`}
                      onClick={() => setMode("run")}
                    >
                      <Play size={13} />
                      <span>{pick("监控", "Monitor")}</span>
                    </button>
                  </div>
                </div>

                <div className="ade-studio-subbar-right">
                  {isDirty && <span className="badge badge-amber">{pick("未保存", "Unsaved")}</span>}
                  {mode === "build" && activeGraph?.editable && studioErrCount > 0 && (
                    <span className="badge badge-danger" title={pick(`${studioErrCount} 项静态校验错误`, `${studioErrCount} validation error(s)`)}>
                      <AlertTriangle size={11} />
                      <span>{pick(`${studioErrCount} 错`, `${studioErrCount} err`)}</span>
                    </span>
                  )}
                  {mode === "build" && activeGraph?.editable && (
                    <button
                      type="button"
                      className={`btn btn-xs ${isDirty ? "btn-tinted" : "btn-secondary"}`}
                      disabled={saving || studioErrCount > 0}
                      onClick={() => void handleSaveGraph()}
                    >
                      <Save size={12} />
                      <span>{saving ? pick("保存中", "Saving…") : t("common.save")}</span>
                    </button>
                  )}
                  {mode === "run" && activeRun && runMatchesGraph && (
                    <>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() =>
                          openWindow({
                            id: `logs:${activeRun.run_id}`,
                            kind: "run_logs",
                            title: `${pick("运行日志", "Run Logs")} · ${activeRun.run_id}`,
                            runId: activeRun.run_id,
                            w: 560,
                            h: 420,
                          })
                        }
                      >
                        <ScrollText size={12} />
                        <span>{pick("日志", "Logs")}</span>
                      </button>
                      {activeRun.status === "RUNNING" && (
                        <button
                          type="button"
                          className="btn btn-xs btn-danger"
                          onClick={() => void cancelRun(activeRun.run_id)}
                        >
                          <Square size={11} />
                          <span>{pick("中止", "Abort")}</span>
                        </button>
                      )}
                    </>
                  )}
                  {activeGraph && (
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={isDirty && activeGraph.editable}
                      title={isDirty && activeGraph.editable ? pick("请先保存画布再运行", "Save the graph before running") : pick("配置前置输入并启动运行", "Configure inputs and start run")}
                      onClick={() => openLaunchModal(activeGraph.id)}
                    >
                      <Play size={12} />
                      <span>{t("common.run")}</span>
                    </button>
                  )}
                  <span className="subbar-sep" />
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    title={pick("重新扫描 workflows/ 目录", "Rescan workflows/ directory")}
                    onClick={() => void reloadWorkflows()}
                  >
                    <RefreshCw size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    style={rightDockOpen ? { background: "var(--bg-elevated)", color: "var(--text)" } : undefined}
                    title={rightDockOpen
                      ? pick("收起检视面板", "Hide Inspector")
                      : (mode === "run" ? pick("展开运行检视面板", "Show Run Inspector") : pick("展开属性面板", "Show Inspector"))}
                    onClick={handleToggleRightDock}
                  >
                    {rightDockOpen ? <PanelRightClose size={13} /> : <SlidersHorizontal size={13} />}
                    <span>{mode === "run" ? pick("检视", "Inspect") : pick("属性", "Inspector")}</span>
                  </button>
                </div>
              </div>
              )}

              {mode === "run" && studioSubSession ? (
                <StudioSubSessionStage />
              ) : (
                <main
                  ref={setStudioBodyEl}
                  className="studio-body"
                  data-studio-tier={studioTier}
                >
                  {(mode === "build" ? paletteOpen : runRailOpen) && (
                    <LeftRail
                      autoCollapseOnAdd={studioTier !== "wide"}
                      onCollapse={() => (mode === "build" ? setPaletteOpen(false) : setRunRailOpen(false))}
                    />
                  )}
                  <StudioCanvas
                    onAutoCollapsePalette={studioTier !== "wide" ? () => setPaletteOpen(false) : undefined}
                  />
                  {rightDockOpen && <RightDock onCollapse={() => setRightDockOpen(false)} />}
                </main>
              )}
            </div>
          )}

          {activeTab === "programs" && <ProgramsView />}
          {activeTab === "history" && <HistoryView />}
          {activeTab === "inbox" && <InboxView />}
          {activeTab === "bots" && <BotsView />}
          {activeTab === "plugins" && <PluginsView />}
          {activeTab === "memory" && <MemoryView />}
          {activeTab === "project-settings" && <ProjectSettingsView />}
          {isPluginWorkbenchTab(activeTab) && (
            <PluginWorkbenchView pluginId={extractPluginIdFromTab(activeTab)!} />
          )}
        </Suspense>
      </div>

      <FloatingWindowHost />
      <ImageLightbox />
      <PluginFloatingOrbs />
      <LaunchRunModal />
      <CreateProjectModal />
      <SkillImportModal />
      <FsPickerModal />
      <SectionGuideFloat />
      <QuickGuideModal />
      <UpdateModal />
      {settingsModalOpen && (
        <Suspense fallback={null}>
          <SettingsView
            theme={theme}
            onToggleTheme={handleToggleTheme}
            onClose={closeSettingsModal}
          />
        </Suspense>
      )}
      <QuickSearchModal
        open={quickSearchOpen}
        onClose={() => setQuickSearchOpen(false)}
        theme={theme}
        onToggleTheme={handleToggleTheme}
      />

      <FileRefContextMenuHost />
      <ToastHost />
      </div>
    </div>
  );
};

const MobileInboxShell: React.FC = () => (
  <>
    <Suspense fallback={<ViewFallback />}>
      <MobileInboxView />
    </Suspense>
    <ToastHost />
  </>
);

export const App: React.FC = () => (isMobileInboxPath() ? <MobileInboxShell /> : <DesktopApp />);

export default App;
