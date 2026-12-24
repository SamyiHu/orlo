import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { WindowTitlebar } from "./components/WindowTitlebar";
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
import { ToastHost } from "./components/ToastHost";
import { api } from "./api/client";
import { resolveLocale, syncBackendLocale, useI18n } from "./i18n";
import { notifyDesktopAppReady, persistDesktopTheme } from "./utils/desktopNotify";
import { hasBlockingOverlay, isEditableOrTerminalTarget } from "./utils/keyboard";
import {
  formatComboDisplay,
  getEffectiveShortcut,
  isRecordingShortcut,
  matchesShortcut,
} from "./utils/shortcuts";
import { perfMonitor } from "./utils/perfMonitor";
import {
  applyActiveThemeFromBackend,
  applyUiPrefsToDom,
  loadUiPrefs,
  resolveAutoUiScale,
  saveUiPrefs,
  withInstantThemeSwitch,
} from "./utils/uiPrefs";
import { extractPluginIdFromTab, isPluginWorkbenchTab, useGraphStore } from "./stores/graphStore";
import { useRunStore } from "./stores/runStore";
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

const ViewFallback: React.FC = () => {
  const { t } = useI18n();
  return (
    <div className="wf-page" style={{ alignItems: "center", justifyContent: "center", minHeight: 240 }}>
      <span className="wf-muted">{t("common.loading")}</span>
    </div>
  );
};

const DesktopApp: React.FC = () => {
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
  const settingsModalOpen = useGraphStore((s) => s.settingsModalOpen);
  const closeSettingsModal = useGraphStore((s) => s.closeSettingsModal);
  const mode = useGraphStore((s) => s.mode);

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
      window.removeEventListener("wf:theme_updated", onThemeUpdated);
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
          ws.openWindow({
            id: "perf-hud",
            kind: "perf",
            title: comboText ? `性能调试面板 (${comboText})` : "性能调试面板",
            runId: "",
            w: 620,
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

    return () => {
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
      <WindowTitlebar />
      <div className="ade-shell">
        <AppSidebar
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onOpenQuickSearch={() => setQuickSearchOpen(true)}
        />

      <div className="ade-content-host">
        {activeTab === "threads" && <DailyWorkbench />}

        <Suspense fallback={<ViewFallback />}>
          {activeTab === "studio" && (
            <div className="ade-studio-stage" data-studio-tier={studioTier}>
              <div className="ade-studio-subbar">
                <div className="ade-studio-subbar-left">
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    style={(mode === "build" ? paletteOpen : runRailOpen) ? { background: "var(--bg-elevated)", color: "var(--text)" } : undefined}
                    title={(mode === "build" ? paletteOpen : runRailOpen) ? (mode === "build" ? "收起节点库" : "收起运行记录") : (mode === "build" ? "展开节点组件库" : "展开运行记录")}
                    onClick={handleToggleLeftRail}
                  >
                    {(mode === "build" ? paletteOpen : runRailOpen) ? <PanelLeftClose size={13} /> : (mode === "build" ? <Plus size={13} /> : <PanelLeftOpen size={13} />)}
                    <span>{mode === "build" ? "节点库" : "记录"}</span>
                  </button>
                  <WorkflowSwitcher />
                  <div className="seg-control">
                    <button
                      type="button"
                      className={`seg-btn ${mode === "build" ? "active" : ""}`}
                      onClick={() => setMode("build")}
                    >
                      <Workflow size={13} />
                      <span>编排</span>
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${mode === "run" ? "active" : ""}`}
                      onClick={() => setMode("run")}
                    >
                      <Play size={13} />
                      <span>监控</span>
                    </button>
                  </div>
                </div>

                <div className="ade-studio-subbar-right">
                  {isDirty && <span className="badge badge-amber">未保存</span>}
                  {mode === "build" && activeGraph?.editable && studioErrCount > 0 && (
                    <span className="badge badge-danger" title={`${studioErrCount} 项静态校验错误`}>
                      <AlertTriangle size={11} />
                      <span>{studioErrCount} 错</span>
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
                      <span>{saving ? "保存中" : "保存"}</span>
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
                            title: `运行日志 · ${activeRun.run_id}`,
                            runId: activeRun.run_id,
                            w: 560,
                            h: 420,
                          })
                        }
                      >
                        <ScrollText size={12} />
                        <span>日志</span>
                      </button>
                      {activeRun.status === "RUNNING" && (
                        <button
                          type="button"
                          className="btn btn-xs btn-danger"
                          onClick={() => void cancelRun(activeRun.run_id)}
                        >
                          <Square size={11} />
                          <span>中止</span>
                        </button>
                      )}
                    </>
                  )}
                  {activeGraph && (
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={isDirty && activeGraph.editable}
                      title={isDirty && activeGraph.editable ? "请先保存画布再运行" : "配置前置输入并启动运行"}
                      onClick={() => openLaunchModal(activeGraph.id)}
                    >
                      <Play size={12} />
                      <span>运行</span>
                    </button>
                  )}
                  <span className="subbar-sep" />
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    title="重新扫描 workflows/ 目录"
                    onClick={() => void reloadWorkflows()}
                  >
                    <RefreshCw size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    style={rightDockOpen ? { background: "var(--bg-elevated)", color: "var(--text)" } : undefined}
                    title={rightDockOpen ? "收起属性面板" : (mode === "run" ? "展开运行监工与检视" : "展开属性面板")}
                    onClick={handleToggleRightDock}
                  >
                    {rightDockOpen ? <PanelRightClose size={13} /> : <SlidersHorizontal size={13} />}
                    <span>{mode === "run" ? "监工" : "属性"}</span>
                  </button>
                </div>
              </div>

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

      <ToastHost />
      </div>
    </div>
  );
};

export const App: React.FC = () => <DesktopApp />;

export default App;
