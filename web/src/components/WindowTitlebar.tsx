import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Square,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  extractPluginIdFromTab,
  isPluginWorkbenchTab,
  makePluginWorkbenchTab,
  useGraphStore,
} from "../stores/graphStore";
import { useNavHistoryStore } from "../stores/navHistoryStore";
import {
  resolveHeaderVisible,
  resolvePluginHeaderAction,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type { PluginInfo } from "../types";
import { LayoutPrefsPopoverButton } from "./LayoutPrefsPopoverButton";
import { openPluginFloatingWindow } from "./PluginDockBar";
import { renderPluginIcon } from "./PluginMiniWidget";

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  if (typeof w.__TAURI__?.core?.invoke === "function") {
    return (cmd, args = {}) => w.__TAURI__.core.invoke(cmd, args);
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === "function") {
    return (cmd, args = {}) => w.__TAURI_INTERNALS__.invoke(cmd, args);
  }
  return null;
}

function getCurrentTauriWindow(): any | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  try {
    if (typeof w.__TAURI__?.window?.getCurrentWindow === "function") {
      return w.__TAURI__.window.getCurrentWindow();
    }
  } catch {
    // ignore
  }
  return null;
}

function isDesktopUrlHint(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("frameless") === "1" || params.has("token");
}

export function useFramelessTitlebar(): boolean {
  const [frameless, setFrameless] = useState<boolean>(() => isDesktopUrlHint());

  useEffect(() => {
    let alive = true;
    const init = async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.isDecorated === "function") {
        try {
          const decorated = await win.isDecorated();
          if (alive) setFrameless(!decorated);
        } catch {
          if (alive && isDesktopUrlHint()) setFrameless(true);
        }
      } else {
        const fn = getTauriInvoke();
        if (fn) {
          try {
            const decorated = await fn("plugin:window|is_decorated");
            if (alive) setFrameless(!decorated);
          } catch {
            if (alive && isDesktopUrlHint()) setFrameless(true);
          }
        }
      }
    };
    void init();
    return () => {
      alive = false;
    };
  }, []);

  return frameless;
}

interface WindowTitlebarProps {
  frameless: boolean;
  onOpenQuickSearch: () => void;
  onNavigateBack: () => void;
  onNavigateForward: () => void;
}

export const WindowTitlebar: React.FC<WindowTitlebarProps> = ({
  frameless,
  onOpenQuickSearch,
  onNavigateBack,
  onNavigateForward,
}) => {
  const { t, pick } = useI18n();
  const [maximized, setMaximized] = useState(false);

  const sidebarCollapsed = useWorkbenchStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const threads = useWorkbenchStore((s) => s.threads);
  const projects = useWorkbenchStore((s) => s.projects);

  const activeTab = useGraphStore((s) => s.activeTab);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const activeGraph = useGraphStore((s) => s.activeGraph);

  const overview = useRunStore((s) => s.overview);
  const headerVisible = usePluginUiStore((s) => s.headerVisible);
  const activeSplitPluginId = usePluginUiStore((s) => s.activeSplitPluginId);
  const openPluginSplitPane = usePluginUiStore((s) => s.openPluginSplitPane);
  const openDockPopoverId = usePluginUiStore((s) => s.openDockPopoverId);
  const setOpenDockPopoverId = usePluginUiStore((s) => s.setOpenDockPopoverId);
  const openWindows = useWindowStore((s) => s.windows);
  const focusWindow = useWindowStore((s) => s.focusWindow);

  const navIndex = useNavHistoryStore((s) => s.index);
  const navLen = useNavHistoryStore((s) => s.entries.length);
  const rightPanel = useNavHistoryStore((s) => s.rightPanel);
  const canBack = navIndex > 0;
  const canForward = navIndex < navLen - 1;

  const headerPlugins = useMemo(() => {
    const list = (overview?.plugins || []) as PluginInfo[];
    return list
      .filter((p) => resolveHeaderVisible(p, headerVisible))
      .sort((a, b) => {
        const ao = typeof a.ui?.header_order === "number" ? a.ui.header_order : 100;
        const bo = typeof b.ui?.header_order === "number" ? b.ui.header_order : 100;
        if (ao !== bo) return ao - bo;
        return (a.label || a.tool_id || "").localeCompare(b.label || b.tool_id || "");
      });
  }, [overview?.plugins, headerVisible]);

  // Subtle context hint: intentionally blank on New Chat Home (Codex-style clean canvas)
  const contextCrumb = useMemo(() => {
    if (activeTab === "threads") {
      if (!activeThreadId) return "";
      const thread = threads.find((tr) => tr.session_id === activeThreadId);
      const proj = thread?.project_id
        ? projects.find((p) => p.id === thread.project_id)
        : null;
      return proj?.name || "";
    }
    if (activeTab === "studio") {
      const wfName = activeGraph?.name || activeGraph?.id || "";
      const base = pick("工作流", "Workflows");
      return wfName ? `${base} / ${wfName}` : base;
    }
    if (activeTab === "inbox") return t("nav.inbox");
    if (activeTab === "plugins") return t("nav.plugins");
    if (activeTab === "programs") return t("nav.programs");
    if (activeTab === "history") return t("nav.history");
    if (activeTab === "bots") return t("nav.bots");
    if (activeTab === "memory") return t("nav.memory");
    if (activeTab === "settings") return t("nav.settingsAndLogs");
    if (activeTab === "project-settings") return pick("项目设置", "Project Settings");
    if (isPluginWorkbenchTab(activeTab)) {
      const pid = extractPluginIdFromTab(activeTab);
      const matched = (overview?.plugins || []).find((p) => (p.tool_id || p.id) === pid);
      return matched?.label || pid || "";
    }
    return "";
  }, [activeTab, activeThreadId, threads, projects, activeGraph, overview?.plugins, pick, t]);

  const syncMaximized = useCallback(async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.isMaximized === "function") {
      try {
        const res = await win.isMaximized();
        setMaximized(Boolean(res));
        return;
      } catch {
        // ignore
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      try {
        const res = await fn("plugin:window|is_maximized");
        setMaximized(Boolean(res));
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    if (!frameless) return;
    let alive = true;
    let unlisten: (() => void) | undefined;

    const init = async () => {
      const win = getCurrentTauriWindow();
      if (alive) await syncMaximized();

      if (win && typeof win.onResized === "function") {
        try {
          unlisten = await win.onResized(() => {
            if (alive) void syncMaximized();
          });
        } catch {
          // ignore
        }
      }
    };

    void init();

    const onWinResize = () => {
      if (alive) void syncMaximized();
    };
    window.addEventListener("resize", onWinResize);

    return () => {
      alive = false;
      window.removeEventListener("resize", onWinResize);
      if (typeof unlisten === "function") unlisten();
    };
  }, [frameless, syncMaximized]);

  if (!frameless) return null;

  const handleDrag = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.startDragging === "function") {
      try {
        await win.startDragging();
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      await fn("window_start_dragging").catch(() => undefined);
    }
  };

  const handleMinimize = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.minimize === "function") {
      try {
        await win.minimize();
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      await fn("window_minimize").catch(() => undefined);
    }
  };

  const handleToggleMaximize = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.toggleMaximize === "function") {
      try {
        await win.toggleMaximize();
        setMaximized((prev) => !prev);
        window.setTimeout(() => void syncMaximized(), 60);
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      try {
        const res = await fn("window_toggle_maximize");
        if (typeof res === "boolean") setMaximized(res);
      } catch {
        // ignore
      }
    }
  };

  const handleClose = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.hide === "function") {
      try {
        await win.hide();
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      await fn("window_close").catch(() => undefined);
    }
  };

  const handleDragMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 0 && e.detail === 1) {
      void handleDrag();
    }
  };

  const handlePluginClick = (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid) return;
    const action = resolvePluginHeaderAction(p);
    const win = openWindows.find((w) => w.id === `plugin-console-${pid}`);
    if (action === "split_pane") {
      if (activeTab === "threads") {
        window.dispatchEvent(
          new CustomEvent("wf:titlebar-toggle-plugin-split", { detail: { pluginId: pid } })
        );
      } else {
        setActiveTab("threads");
        openPluginSplitPane(pid);
      }
      return;
    }
    if (action === "floating") {
      if (win) {
        focusWindow(win.id);
      } else {
        openPluginFloatingWindow(p);
      }
      return;
    }
    if (action === "popover") {
      setOpenDockPopoverId(openDockPopoverId === pid ? null : pid);
      return;
    }
    setActiveTab(makePluginWorkbenchTab(pid));
  };

  const hasRightTools =
    activeTab === "threads" || headerPlugins.length > 0 || rightPanel.visible;

  return (
    <div className="ade-titlebar" role="banner">
      {/* Left: Fixed-coordinate Navigation Cluster (never shifts on sidebar collapse) */}
      <div className="ade-titlebar-left" data-testid="titlebar-nav-cluster">
        <button
          type="button"
          className={`ade-titlebar-btn ${sidebarCollapsed ? "is-active" : ""}`}
          data-testid="titlebar-sidebar-toggle"
          title={sidebarCollapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
          aria-label={sidebarCollapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
          aria-pressed={sidebarCollapsed}
          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
        </button>

        <div className="ade-titlebar-history" role="group" aria-label={pick("视图历史", "Navigation History")}>
          <button
            type="button"
            className="ade-titlebar-btn"
            data-testid="titlebar-nav-back"
            disabled={!canBack}
            title={pick("后退 (Alt+←)", "Back (Alt+←)")}
            aria-label={pick("后退", "Back")}
            onClick={onNavigateBack}
          >
            <ChevronLeft size={15} />
          </button>
          <button
            type="button"
            className="ade-titlebar-btn"
            data-testid="titlebar-nav-forward"
            disabled={!canForward}
            title={pick("前进 (Alt+→)", "Forward (Alt+→)")}
            aria-label={pick("前进", "Forward")}
            onClick={onNavigateForward}
          >
            <ChevronRight size={15} />
          </button>
        </div>

        <button
          type="button"
          className="ade-titlebar-btn"
          data-testid="titlebar-quick-search"
          title={`${t("nav.quickSearch")} (Ctrl+K)`}
          aria-label={`${t("nav.quickSearch")} (Ctrl+K)`}
          onClick={onOpenQuickSearch}
        >
          <Search size={13.5} />
        </button>
      </div>

      {/* Center: Draggable Area + Subtle Contextual Crumb */}
      <div
        className="ade-titlebar-drag"
        data-tauri-drag-region
        onMouseDown={handleDragMouseDown}
        onDoubleClick={() => void handleToggleMaximize()}
      >
        {contextCrumb && (
          <span className="ade-titlebar-crumb" title={contextCrumb}>
            {contextCrumb}
          </span>
        )}
      </div>

      {/* Right: Global Workspace Layout Switches */}
      {hasRightTools && (
        <div className="ade-titlebar-right" data-testid="titlebar-workspace-tools">
          {activeTab === "threads" && (
            <LayoutPrefsPopoverButton
              buttonClassName="ade-titlebar-btn"
              testId="chat-width-selector"
            />
          )}

          {headerPlugins.map((p) => {
            const pid = p.tool_id || p.id || "";
            const action = resolvePluginHeaderAction(p);
            const win = openWindows.find((w) => w.id === `plugin-console-${pid}`);
            const isActive =
              action === "split_pane"
                ? activeTab === "threads" && activeSplitPluginId === pid
                : action === "floating"
                  ? Boolean(win && !win.minimized)
                  : action === "popover"
                    ? openDockPopoverId === pid
                    : activeTab === makePluginWorkbenchTab(pid);
            const label =
              (p.ui?.header_label || "").trim() ||
              (p.ui?.split_pane_title || "").trim() ||
              (p.label || "").trim() ||
              pid;
            const iconName = p.ui?.header_icon || p.ui?.nav_icon;
            return (
              <button
                key={pid}
                type="button"
                className={`ade-titlebar-btn ${isActive ? "is-active" : ""}`}
                data-testid={`header-plugin-btn-${pid}`}
                aria-pressed={isActive}
                aria-label={label}
                title={label}
                onClick={() => handlePluginClick(p)}
              >
                {renderPluginIcon(iconName, pid, 14)}
              </button>
            );
          })}

          {rightPanel.visible && (
            <button
              type="button"
              className={`ade-titlebar-btn ade-titlebar-panel-btn ${rightPanel.active ? "is-active" : ""}`}
              data-testid="titlebar-right-panel-toggle"
              aria-pressed={rightPanel.active}
              aria-label={rightPanel.tooltip || pick("切换右侧面板", "Toggle right panel")}
              title={rightPanel.tooltip || pick("切换右侧面板", "Toggle right panel")}
              onClick={() => {
                window.dispatchEvent(new CustomEvent("wf:titlebar-toggle-right-panel"));
              }}
            >
              {rightPanel.active ? (
                <PanelRightClose size={14} strokeWidth={1.85} aria-hidden="true" />
              ) : (
                <PanelRightOpen size={14} strokeWidth={1.85} aria-hidden="true" />
              )}
              {rightPanel.badgeCount > 0 && (
                <span className="ade-titlebar-badge mono" aria-hidden="true">
                  {rightPanel.badgeCount}
                </span>
              )}
            </button>
          )}

          <span className="ade-titlebar-sep" aria-hidden="true" />
        </div>
      )}

      {/* Far Right: Windows Caption Buttons */}
      <div className="ade-titlebar-controls">
        <button
          type="button"
          className="ade-win-btn"
          title={t("win.minimize")}
          aria-label={t("win.minimize")}
          onClick={() => void handleMinimize()}
        >
          <Minus size={13} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="ade-win-btn"
          title={maximized ? t("win.restore") : t("win.maximize")}
          aria-label={maximized ? t("win.restore") : t("win.maximize")}
          onClick={() => void handleToggleMaximize()}
        >
          {maximized ? <Copy size={11} strokeWidth={1.8} /> : <Square size={11} strokeWidth={1.8} />}
        </button>
        <button
          type="button"
          className="ade-win-btn close"
          title={t("win.hideToTray")}
          aria-label={t("common.close")}
          onClick={() => void handleClose()}
        >
          <X size={14} strokeWidth={1.8} />
        </button>
      </div>
    </div>
  );
};
