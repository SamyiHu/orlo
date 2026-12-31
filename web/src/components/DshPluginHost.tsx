import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as ReactJsxRuntime from "react/jsx-runtime";
import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import {
  api,
  appendAuthToken,
  getAuthToken,
  resolveApiUrl,
  resolveDshScopedUrl,
  waitForBackendReady,
} from "../api/client";
import { useGraphStore, type StudioTab } from "../stores/graphStore";
import { usePluginUiStore } from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { clearNativeSurfaceRect, registerNativeSurfaceRect } from "../utils/overlayOcclusion";
import type {
  ComposerContextChipInput,
  EmbeddedWebviewConsoleEntry,
  EmbeddedWebviewNetworkEntry,
  EmbeddedWebviewPickedElement,
  EmbeddedWebviewScreenshotResult,
  EmbeddedWebviewSnapshot,
  EmbeddedWebviewState,
  NativeHostFitResult,
  NativeWindowDockStatus,
  ProjectInfo,
  SplitPluginBadge,
} from "../types";

export interface SplitPaneRuntimeBridge {
  surface?: "split_pane" | "floating";
  surfaceRectKey?: string;
  layoutMode: "split" | "full";
  aiTurning: boolean;
  overlayOccluded: boolean;
  dragging?: boolean;
  closing?: boolean;
  onToggleLayout: () => void;
  onClose: () => void;
  onRequestMinWidth?: (minLogicalPx: number) => boolean;
  onDockToSplit?: () => void;
}

interface NativeDockRectInput {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

interface RegisteredSlot {
  meta: Record<string, any>;
  Component: React.ComponentType<any>;
}

interface LoadedDshPlugin {
  id: string;
  slots: RegisteredSlot[];
  dispose: () => void;
}

interface SplitPaneRuntimeSlotEntry {
  ownerToken: symbol | null;
  runtime: SplitPaneRuntimeBridge | null;
  listeners: Set<() => void>;
}

const splitPaneRuntimeRegistry = new Map<string, SplitPaneRuntimeSlotEntry>();

function getOrCreateSplitRuntimeEntry(pluginId: string): SplitPaneRuntimeSlotEntry {
  let entry = splitPaneRuntimeRegistry.get(pluginId);
  if (!entry) {
    entry = { ownerToken: null, runtime: null, listeners: new Set() };
    splitPaneRuntimeRegistry.set(pluginId, entry);
  }
  return entry;
}

function notifySplitRuntimeListeners(pluginId: string): void {
  const entry = splitPaneRuntimeRegistry.get(pluginId);
  if (!entry) return;
  for (const fn of Array.from(entry.listeners)) {
    try {
      fn();
    } catch {
      // ignore plugin listener errors
    }
  }
}

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getTauriInvoke(): TauriInvokeFn | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    __TAURI__?: { core?: { invoke?: TauriInvokeFn } };
    __TAURI_INTERNALS__?: { invoke?: TauriInvokeFn };
  };
  if (typeof w.__TAURI__?.core?.invoke === "function") {
    return w.__TAURI__.core.invoke;
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === "function") {
    return w.__TAURI_INTERNALS__.invoke;
  }
  return null;
}

function unsupportedDockStatus(pluginId: string): NativeWindowDockStatus {
  return {
    plugin_id: pluginId,
    supported: false,
    installed: false,
    exe_found: false,
    cli_found: false,
    running: false,
    docked: false,
    visible: false,
    locked: false,
    hwnd: null,
    dock_mode: "inside",
    clamped: false,
    min_width: null,
    min_height: null,
  };
}

function unsupportedEmbeddedWebviewState(): EmbeddedWebviewState {
  return {
    supported: false,
    active_space: "default",
    spaces: ["default"],
    active_tab_id: null,
    tabs: [],
    visible: false,
    locked: false,
    picker_active: false,
    console_error_count: 0,
  };
}

type TauriEventListenFn = <T = unknown>(
  event: string,
  handler: (event: { payload: T }) => void
) => Promise<() => void>;

function getTauriEventListen(): TauriEventListenFn | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    __TAURI__?: { event?: { listen?: TauriEventListenFn } };
  };
  if (typeof w.__TAURI__?.event?.listen === "function") {
    return w.__TAURI__.event.listen;
  }
  return null;
}

function resolveViewportDims(
  rect?: { viewportWidth?: number; viewportHeight?: number } | null
): { viewportWidth: number | null; viewportHeight: number | null } {
  const fallbackW = typeof window !== "undefined" ? window.innerWidth : 0;
  const fallbackH = typeof window !== "undefined" ? window.innerHeight : 0;
  const vw =
    typeof rect?.viewportWidth === "number" &&
    Number.isFinite(rect.viewportWidth) &&
    rect.viewportWidth > 0
      ? rect.viewportWidth
      : fallbackW > 0
        ? fallbackW
        : null;
  const vh =
    typeof rect?.viewportHeight === "number" &&
    Number.isFinite(rect.viewportHeight) &&
    rect.viewportHeight > 0
      ? rect.viewportHeight
      : fallbackH > 0
        ? fallbackH
        : null;
  return { viewportWidth: vw, viewportHeight: vh };
}

const moduleCache = new Map<string, Promise<LoadedDshPlugin>>();

export function invalidateDshPluginCache(pluginId?: string): void {
  const prefix = pluginId ? `${pluginId}::` : null;
  for (const [key, promise] of Array.from(moduleCache.entries())) {
    if (!prefix || key.startsWith(prefix)) {
      moduleCache.delete(key);
      void promise.then((entry) => entry.dispose()).catch(() => {});
    }
  }
}

function interpolateLocale(template: string, params?: Record<string, any>): string {
  if (!params || typeof template !== "string") return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) =>
    params[k] !== undefined && params[k] !== null ? String(params[k]) : `{${k}}`
  );
}

function getActiveWorkspacePath(): string {
  const wb = useWorkbenchStore.getState();
  const proj = wb.projects.find((p) => p.id === wb.selectedProjectId) || wb.projects[0];
  return proj?.path || "";
}

function createScopedFetch(pluginId: string, routePrefix: string): typeof window.fetch {
  const buildAuthedFetchArgs = (
    targetUrl: string,
    input: RequestInfo | URL,
    init?: RequestInit
  ): [RequestInfo, RequestInit | undefined] => {
    const finalUrl = resolveApiUrl(targetUrl);
    const mergedHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => mergedHeaders.set(k, v));
    }
    const tok = getAuthToken();
    const hadAuthHeader = mergedHeaders.has("Authorization");
    if (tok && !hadAuthHeader) {
      mergedHeaders.set("Authorization", `Bearer ${tok}`);
    }
    if (input instanceof Request) {
      const cloned = new Request(input, init);
      const req = new Request(finalUrl, {
        method: cloned.method,
        headers: mergedHeaders,
        body: cloned.method !== "GET" && cloned.method !== "HEAD" ? cloned.body : undefined,
        mode: cloned.mode,
        credentials: cloned.credentials,
        cache: cloned.cache,
        redirect: cloned.redirect,
        referrer: cloned.referrer,
        referrerPolicy: cloned.referrerPolicy,
        integrity: cloned.integrity,
        keepalive: cloned.keepalive,
        signal: cloned.signal,
      });
      return [req, undefined];
    }
    return [finalUrl, { ...init, headers: mergedHeaders }];
  };

  return (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const target = resolveDshScopedUrl(
      rawUrl,
      window.location.origin,
      pluginId,
      routePrefix,
      getActiveWorkspacePath()
    );
    if (target) {
      const [reqInput, reqInit] = buildAuthedFetchArgs(target, input, init);
      return window.fetch(reqInput, reqInit);
    }
    return window.fetch(input, init);
  };
}

function createScopedWindow(onModuleLoad: (mod: any) => void): Window {
  const moduleLoader = {
    load(mod: any) {
      onModuleLoad(mod);
    },
  };
  return new Proxy(window, {
    get(target, prop) {
      if (prop === "__ModuleLoader__") return moduleLoader;
      if (prop === "window" || prop === "self" || prop === "globalThis") return target;
      const val = Reflect.get(target, prop);
      if (typeof val === "function") {
        try {
          return val.bind(target);
        } catch {
          return val;
        }
      }
      return val;
    },
    set(target, prop, value) {
      if (prop === "__ModuleLoader__") return true;
      return Reflect.set(target, prop, value);
    },
  });
}

// Strictly monotonic across plugin mounts, reloads, and split-pane switches so a newly
// mounted host never emits a lower `seq` than the previous host's last applied bounds.
let globalEmbeddedBoundsSyncSeq = 0;

async function loadDshPlugin(pluginId: string, routePrefix: string): Promise<LoadedDshPlugin> {
  await waitForBackendReady();
  const url = appendAuthToken(`/api/plugins/${encodeURIComponent(pluginId)}/client.js`);
  const headers: Record<string, string> = {};
  const tok = getAuthToken();
  if (tok) {
    headers.Authorization = `Bearer ${tok}`;
  }
  const resp = await window.fetch(url, { headers, cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`加载插件前端模块失败 (HTTP ${resp.status})`);
  }
  const source = await resp.text();

  let captured: { id?: string; factory?: (req: (name: string) => any) => any } | null = null;
  const scopedWindow = createScopedWindow((mod) => {
    captured = mod;
  });
  const scopedFetch = createScopedFetch(pluginId, routePrefix);

  const evaluator = new Function("window", "fetch", `${source}\n//# sourceURL=dsh-plugin-${pluginId}.js`);
  evaluator(scopedWindow, scopedFetch);

  const loadedMod = captured as { id?: string; factory?: (req: (name: string) => any) => any } | null;
  if (!loadedMod || typeof loadedMod.factory !== "function") {
    throw new Error(`插件「${pluginId}」未通过 __ModuleLoader__.load 注册有效工厂`);
  }

  const pluginExport = loadedMod.factory((depName: string) => {
    if (depName === "react") return React;
    if (depName === "react-dom") return ReactDOM;
    if (depName === "react-dom/client") return ReactDOMClient;
    if (depName === "react/jsx-runtime") return ReactJsxRuntime;
    if (depName === "react/jsx-dev-runtime") {
      return {
        ...ReactJsxRuntime,
        jsxDEV: (ReactJsxRuntime as any).jsxDEV ?? ReactJsxRuntime.jsx,
      };
    }
    throw new Error(`宿主未提供模块依赖: ${depName}`);
  });

  if (!pluginExport || typeof pluginExport.apply !== "function") {
    throw new Error(`插件「${pluginId}」未导出 apply(ctx)`);
  }

  const cleanups: Array<() => void> = [];
  const dicts: Record<string, Record<string, Record<string, string>>> = {};
  const registeredSlots: RegisteredSlot[] = [];

  const localeService = {
    getLocale: () => ({ id: "zh", locale: "zh" }),
    register(ns: string, map: Record<string, Record<string, string>>) {
      dicts[ns] = { ...(dicts[ns] || {}), ...map };
      return () => {
        delete dicts[ns];
      };
    },
    bind(ns: string) {
      return (key: string, params?: Record<string, any>) => {
        const table = dicts[ns]?.zh || dicts[ns]?.en || {};
        const fallback = dicts[ns]?.en?.[key] ?? key;
        const raw = table[key] ?? fallback;
        return interpolateLocale(raw, params);
      };
    },
  };

  const slotsService = {
    inject(_name: string, fn: () => (() => void) | void) {
      const stop = fn();
      if (typeof stop === "function") cleanups.push(stop);
      return stop || (() => {});
    },
    register(meta: Record<string, any>, Component: React.ComponentType<any>) {
      const entry: RegisteredSlot = { meta, Component };
      registeredSlots.push(entry);
      return () => {
        const idx = registeredSlots.indexOf(entry);
        if (idx >= 0) registeredSlots.splice(idx, 1);
      };
    },
  };

  const uiWorkspaceService = {
    pickDirectory: () =>
      new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (val: string | null) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const unsub = useRunStore.subscribe((state, prev) => {
          if (prev.fsPicker && !state.fsPicker) {
            unsub();
            window.setTimeout(() => finish(null), 0);
          }
        });
        useRunStore.getState().openFsPicker({
          title: "选择图纸文件夹",
          initialPath: getActiveWorkspacePath() || undefined,
          mode: "dir",
          onPick: (picked) => {
            unsub();
            finish(picked);
          },
        });
      }),
    pickFile: (opts?: {
      title?: string;
      accept?: string[];
      initialPath?: string;
    }) =>
      new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (val: string | null) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const unsub = useRunStore.subscribe((state, prev) => {
          if (prev.fsPicker && !state.fsPicker) {
            unsub();
            window.setTimeout(() => finish(null), 0);
          }
        });
        useRunStore.getState().openFsPicker({
          title: opts?.title || "选择本地文件",
          initialPath: opts?.initialPath || getActiveWorkspacePath() || undefined,
          mode: "file",
          accept: Array.isArray(opts?.accept) && opts.accept.length > 0 ? opts.accept : undefined,
          onPick: (picked) => {
            unsub();
            finish(picked);
          },
        });
      }),
    readTextFile: async (
      filePath: string
    ): Promise<{
      ok: boolean;
      path?: string;
      name?: string;
      content?: string;
      is_binary?: boolean;
      is_truncated?: boolean;
      error?: string;
    }> => {
      const cleanPath = String(filePath || "").trim();
      if (!cleanPath) return { ok: false, error: "文件路径为空" };
      const slashNorm = cleanPath.replace(/\\/g, "/");
      const lastSlash = slashNorm.lastIndexOf("/");
      const parentDir = lastSlash > 0 ? slashNorm.slice(0, lastSlash) : getActiveWorkspacePath();
      const qs = new URLSearchParams({ path: cleanPath });
      if (parentDir) qs.set("cwd", parentDir);
      const url = resolveApiUrl(`/api/fs/preview?${qs.toString()}`);
      const headers: Record<string, string> = {};
      const tok = getAuthToken();
      if (tok) headers["Authorization"] = `Bearer ${tok}`;
      try {
        const resp = await window.fetch(url, { headers });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data?.ok === false) {
          return {
            ok: false,
            error: String(data?.message || data?.error || `HTTP ${resp.status}`),
          };
        }
        return {
          ok: true,
          path: data.path,
          name: data.name,
          content: typeof data.content === "string" ? data.content : "",
          is_binary: Boolean(data.is_binary),
          is_truncated: Boolean(data.is_truncated),
        };
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) };
      }
    },
  };

  const activeSubs = new Set<() => void>();
  cleanups.push(() => {
    for (const stop of Array.from(activeSubs)) {
      try {
        stop();
      } catch {
        // ignore subscription cleanup errors
      }
    }
    activeSubs.clear();
  });

  const workbenchService = {
    getSnapshot: () => {
      const wb = useWorkbenchStore.getState();
      const rs = useRunStore.getState();
      return {
        theme:
          typeof document !== "undefined"
            ? document.documentElement.getAttribute("data-theme") || "dark"
            : "dark",
        style:
          typeof document !== "undefined"
            ? document.documentElement.getAttribute("data-style") || "apple"
            : "apple",
        selectedProjectId: wb.selectedProjectId,
        projects: wb.projects,
        activeThreadId: wb.activeThreadId,
        threads: wb.threads,
        workflows: rs.overview?.workflows || [],
        runs: rs.runs,
        bots: rs.bots,
        acpProviders: rs.overview?.acp_providers || [],
      };
    },
    subscribe: (listener: () => void) => {
      const safeNotify = () => {
        try {
          listener();
        } catch {
          // ignore plugin listener exceptions
        }
      };
      const unsubWb = useWorkbenchStore.subscribe(safeNotify);
      const unsubRun = useRunStore.subscribe(safeNotify);
      let observer: MutationObserver | null = null;
      if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
        observer = new MutationObserver(safeNotify);
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-style"],
        });
      }
      const stop = () => {
        if (!activeSubs.has(stop)) return;
        activeSubs.delete(stop);
        unsubWb();
        unsubRun();
        if (observer) observer.disconnect();
      };
      activeSubs.add(stop);
      return stop;
    },
    selectProject: (projectId: string) => {
      useWorkbenchStore.getState().setSelectedProjectId(projectId);
    },
    pickAndAddProject: () =>
      new Promise<ProjectInfo | null>((resolve) => {
        let settled = false;
        let pickedCalled = false;
        const finish = (val: ProjectInfo | null) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const unsub = useRunStore.subscribe((state, prev) => {
          if (prev.fsPicker && !state.fsPicker) {
            unsub();
            window.setTimeout(() => {
              if (!pickedCalled) finish(null);
            }, 0);
          }
        });
        useRunStore.getState().openFsPicker({
          title: "选择项目目录",
          initialPath: getActiveWorkspacePath() || undefined,
          mode: "dir",
          onPick: (picked) => {
            pickedCalled = true;
            unsub();
            void useWorkbenchStore
              .getState()
              .addProject({ path: picked })
              .then((created) => finish(created))
              .catch(() => finish(null));
          },
        });
      }),
    openThread: (sessionId: string) => {
      useWorkbenchStore.getState().selectThread(sessionId);
      useGraphStore.getState().setActiveTab("threads");
    },
    startNewThread: (opts?: {
      projectId?: string;
      useWorktree?: boolean;
      providerId?: string;
    }) => {
      const wb = useWorkbenchStore.getState();
      if (opts?.providerId) {
        wb.setPreferredProviderId(opts.providerId);
      }
      if (typeof opts?.useWorktree === "boolean") {
        wb.setUseWorktreeForNew(opts.useWorktree);
      }
      wb.startNewThreadDraft(opts?.projectId);
      useGraphStore.getState().setActiveTab("threads");
    },
    openWorkflowInStudio: (workflowId: string, mode: "build" | "run" = "build") => {
      const gs = useGraphStore.getState();
      void gs.loadGraph(workflowId);
      gs.setMode(mode);
      gs.setActiveTab("studio");
    },
    openLaunchWorkflowModal: (workflowId: string) => {
      useRunStore.getState().openLaunchModal(workflowId);
    },
    navigateToTab: (tab: StudioTab) => {
      useGraphStore.getState().setActiveTab(tab);
    },
    setNavBadge: (badge: string | number | null) => {
      usePluginUiStore.getState().setWorkbenchBadge(pluginId, badge);
    },
    showToast: (text: string, tone?: "info" | "ok" | "error") => {
      useRunStore.getState().showToast(text, tone);
    },
    appendComposerContext: (
      chip: ComposerContextChipInput,
      opts?: { toast?: string }
    ): string => {
      const id = useWorkbenchStore.getState().enqueueComposerChip(chip);
      if (opts?.toast) {
        // Only claim the chip landed in the composer when a composer is actually mounted
        // to drain it; otherwise it stays queued until the chat workbench is opened.
        if (useWorkbenchStore.getState().composerConsumerCount > 0) {
          useRunStore.getState().showToast(opts.toast, "ok");
        } else {
          useRunStore
            .getState()
            .showToast("引用已暂存：打开对话工作台后将自动加入输入框", "info");
        }
      }
      return id;
    },
    api: {
      listWorktrees: api.listWorktrees,
      createWorktree: api.createWorktree,
      listProjectDiffFiles: api.listProjectDiffFiles,
      listProjectFiles: api.listProjectFiles,
      runQuickAction: api.runQuickAction,
    },
  };

  const splitPaneService = {
    isActive: () => usePluginUiStore.getState().activeSplitPluginId === pluginId,
    open: (params?: Record<string, unknown> | null) => {
      usePluginUiStore.getState().openPluginSplitPane(pluginId, params ?? null);
    },
    close: () => {
      const rt = splitPaneRuntimeRegistry.get(pluginId)?.runtime;
      if (rt && usePluginUiStore.getState().activeSplitPluginId === pluginId) {
        rt.onClose();
      } else if (usePluginUiStore.getState().activeSplitPluginId === pluginId) {
        usePluginUiStore.getState().closePluginSplitPane();
      }
    },
    toggle: (params?: Record<string, unknown> | null) => {
      if (usePluginUiStore.getState().activeSplitPluginId === pluginId) {
        splitPaneService.close();
      } else {
        splitPaneService.open(params);
      }
    },
    getLaunchParams: () => {
      const s = usePluginUiStore.getState();
      return s.activeSplitPluginId === pluginId ? s.splitPluginLaunchParams : null;
    },
    getLayoutMode: (): "split" | "full" =>
      splitPaneRuntimeRegistry.get(pluginId)?.runtime?.layoutMode ?? "split",
    setLayoutMode: (mode: "split" | "full") => {
      const rt = splitPaneRuntimeRegistry.get(pluginId)?.runtime;
      if (rt && rt.layoutMode !== mode) {
        rt.onToggleLayout();
      }
    },
    requestMinWidth: (minLogicalPx: number): boolean => {
      const req = Number(minLogicalPx);
      if (!Number.isFinite(req) || req <= 0) return false;
      const rt = splitPaneRuntimeRegistry.get(pluginId)?.runtime;
      if (!rt) return false;
      if (rt.layoutMode === "full") return true;
      return typeof rt.onRequestMinWidth === "function"
        ? Boolean(rt.onRequestMinWidth(req))
        : false;
    },
    getHostState: () => {
      const rt = splitPaneRuntimeRegistry.get(pluginId)?.runtime;
      return {
        surface: (rt?.surface ?? "split_pane") as "split_pane" | "floating",
        surfaceRectKey: rt?.surfaceRectKey ?? "",
        aiTurning: Boolean(rt?.aiTurning),
        overlayOccluded: Boolean(rt?.overlayOccluded),
        dragging: Boolean(rt?.dragging),
        layoutMode: (rt?.layoutMode ?? "split") as "split" | "full",
        closing: Boolean(rt?.closing),
      };
    },
    subscribe: (listener: () => void) => {
      const safeNotify = () => {
        try {
          listener();
        } catch {
          // ignore plugin listener exceptions
        }
      };
      const unsubStore = usePluginUiStore.subscribe((state, prev) => {
        if (
          state.activeSplitPluginId !== prev.activeSplitPluginId ||
          state.splitPluginLaunchParams !== prev.splitPluginLaunchParams ||
          state.splitPluginBadges[pluginId] !== prev.splitPluginBadges[pluginId]
        ) {
          safeNotify();
        }
      });
      const entry = getOrCreateSplitRuntimeEntry(pluginId);
      entry.listeners.add(safeNotify);
      const stop = () => {
        if (!activeSubs.has(stop)) return;
        activeSubs.delete(stop);
        unsubStore();
        entry.listeners.delete(safeNotify);
      };
      activeSubs.add(stop);
      return stop;
    },
    setHeaderBadge: (badge: SplitPluginBadge | null) => {
      usePluginUiStore.getState().setSplitPluginBadge(pluginId, badge);
    },
  };

  const nativeWindowDockService = {
    isSupported: () => Boolean(getTauriInvoke()),
    probe: async (): Promise<NativeWindowDockStatus> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedDockStatus(pluginId);
      return invoke<NativeWindowDockStatus>("native_window_dock_probe", { pluginId });
    },
    attach: async (
      rect: NativeDockRectInput,
      opts?: { launchIfNeeded?: boolean; locked?: boolean }
    ): Promise<NativeWindowDockStatus> => {
      registerNativeSurfaceRect(pluginId, rect);
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedDockStatus(pluginId);
      const { viewportWidth, viewportHeight } = resolveViewportDims(rect);
      return invoke<NativeWindowDockStatus>("native_window_dock_attach", {
        pluginId,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        viewportWidth,
        viewportHeight,
        launchIfNeeded: opts?.launchIfNeeded !== false,
        locked: Boolean(opts?.locked),
      });
    },
    sync: async (
      rect: NativeDockRectInput | null,
      visible: boolean
    ): Promise<NativeWindowDockStatus> => {
      if (rect) registerNativeSurfaceRect(pluginId, rect);
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedDockStatus(pluginId);
      const { viewportWidth, viewportHeight } = resolveViewportDims(rect);
      return invoke<NativeWindowDockStatus>("native_window_dock_sync", {
        pluginId,
        x: rect ? rect.x : null,
        y: rect ? rect.y : null,
        width: rect ? rect.width : null,
        height: rect ? rect.height : null,
        viewportWidth,
        viewportHeight,
        visible: Boolean(visible),
      });
    },
    setLocked: async (locked: boolean): Promise<NativeWindowDockStatus> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedDockStatus(pluginId);
      return invoke<NativeWindowDockStatus>("native_window_dock_set_locked", {
        pluginId,
        locked: Boolean(locked),
      });
    },
    detach: async (
      restoreFocusOrOpts?: boolean | { restoreFocus?: boolean; hideTarget?: boolean },
      hideTargetArg?: boolean
    ): Promise<NativeWindowDockStatus> => {
      clearNativeSurfaceRect(pluginId);
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedDockStatus(pluginId);
      const restoreFocus =
        typeof restoreFocusOrOpts === "object" && restoreFocusOrOpts !== null
          ? Boolean(restoreFocusOrOpts.restoreFocus)
          : Boolean(restoreFocusOrOpts);
      const hideTarget =
        typeof restoreFocusOrOpts === "object" && restoreFocusOrOpts !== null
          ? Boolean(restoreFocusOrOpts.hideTarget)
          : Boolean(hideTargetArg);
      return invoke<NativeWindowDockStatus>("native_window_dock_detach", {
        pluginId,
        restoreFocus,
        hideTarget,
      });
    },
    ensureHostFit: async (
      extraWidthLogical: number,
      viewportWidth?: number
    ): Promise<NativeHostFitResult> => {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          expanded: false,
          added_width_logical: 0,
          work_area_capped: false,
        };
      }
      const extra =
        typeof extraWidthLogical === "number" && Number.isFinite(extraWidthLogical)
          ? Math.max(0, Math.ceil(extraWidthLogical))
          : 0;
      const vw =
        typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0
          ? Math.round(viewportWidth)
          : typeof window !== "undefined" && window.innerWidth > 0
            ? Math.round(window.innerWidth)
            : null;
      return invoke<NativeHostFitResult>("native_window_dock_ensure_host_fit", {
        pluginId,
        extraWidthLogical: extra,
        viewportWidth: vw,
      });
    },
  };

  let boundsInFlight = false;
  let pendingBoundsCall: {
    rect: NativeDockRectInput | null;
    visible: boolean;
    seq: number;
    resolvers: Array<{
      resolve: (v: EmbeddedWebviewState) => void;
      reject: (e: unknown) => void;
    }>;
  } | null = null;

  const embeddedWebviewService = {
    isSupported: () => Boolean(getTauriInvoke()),
    openExternalUrl: async (url: string): Promise<{ ok: boolean; error?: string }> => {
      const clean = String(url || "").trim();
      if (!/^https?:\/\//i.test(clean)) {
        return { ok: false, error: "仅支持打开 http:// 或 https:// 网址" };
      }
      const invoke = getTauriInvoke();
      if (invoke) {
        try {
          await invoke<boolean>("open_external_url", { url: clean });
          return { ok: true };
        } catch (err: any) {
          return { ok: false, error: err?.message || String(err) };
        }
      }
      if (typeof window !== "undefined") {
        const opened = window.open(clean, "_blank", "noopener,noreferrer");
        return opened ? { ok: true } : { ok: false, error: "浏览器拦截了新标签页弹窗" };
      }
      return { ok: false, error: "当前环境不支持打开外部浏览器" };
    },
    status: async (): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_status", { pluginId });
    },
    openTab: async (opts?: {
      space?: string;
      url?: string;
      rect?: NativeDockRectInput | null;
      activate?: boolean;
    }): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      const rect = opts?.rect ?? null;
      const { viewportWidth, viewportHeight } = resolveViewportDims(rect);
      return invoke<EmbeddedWebviewState>("embedded_webview_open_tab", {
        pluginId,
        space: opts?.space ?? null,
        url: opts?.url ?? null,
        x: rect ? rect.x : null,
        y: rect ? rect.y : null,
        width: rect ? rect.width : null,
        height: rect ? rect.height : null,
        viewportWidth: rect ? viewportWidth : null,
        viewportHeight: rect ? viewportHeight : null,
        activate: opts?.activate !== false,
      });
    },
    switchTab: async (tabId: string): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_switch_tab", {
        pluginId,
        tabId,
      });
    },
    closeTab: async (tabId: string): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_close_tab", {
        pluginId,
        tabId,
      });
    },
    switchSpace: async (
      space: string,
      opts?: { url?: string; rect?: NativeDockRectInput | null }
    ): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      const rect = opts?.rect ?? null;
      const { viewportWidth, viewportHeight } = resolveViewportDims(rect);
      return invoke<EmbeddedWebviewState>("embedded_webview_switch_space", {
        pluginId,
        space,
        url: opts?.url ?? null,
        x: rect ? rect.x : null,
        y: rect ? rect.y : null,
        width: rect ? rect.width : null,
        height: rect ? rect.height : null,
        viewportWidth: rect ? viewportWidth : null,
        viewportHeight: rect ? viewportHeight : null,
      });
    },
    navigate: async (url: string, tabId?: string | null): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_navigate", {
        pluginId,
        tabId: tabId ?? null,
        url,
      });
    },
    history: async (
      direction: "back" | "forward" | "reload",
      tabId?: string | null
    ): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_history", {
        pluginId,
        tabId: tabId ?? null,
        direction,
      });
    },
    syncBounds: (
      rect: NativeDockRectInput | null,
      visible: boolean
    ): Promise<EmbeddedWebviewState> => {
      if (rect) registerNativeSurfaceRect(pluginId, rect);
      const invoke = getTauriInvoke();
      if (!invoke) return Promise.resolve(unsupportedEmbeddedWebviewState());

      const dispatch = (
        r: NativeDockRectInput | null,
        vis: boolean,
        seq: number
      ): Promise<EmbeddedWebviewState> => {
        const { viewportWidth, viewportHeight } = resolveViewportDims(r);
        return invoke<EmbeddedWebviewState>("embedded_webview_sync_bounds", {
          pluginId,
          x: r ? r.x : null,
          y: r ? r.y : null,
          width: r ? r.width : null,
          height: r ? r.height : null,
          viewportWidth,
          viewportHeight,
          visible: Boolean(vis),
          seq,
        });
      };

      const flush = () => {
        const job = pendingBoundsCall;
        if (!job) {
          boundsInFlight = false;
          return;
        }
        pendingBoundsCall = null;
        boundsInFlight = true;
        dispatch(job.rect, job.visible, job.seq)
          .then((res) => {
            for (const p of job.resolvers) p.resolve(res);
          })
          .catch((err) => {
            for (const p of job.resolvers) p.reject(err);
          })
          .finally(() => {
            if (pendingBoundsCall) {
              flush();
            } else {
              boundsInFlight = false;
            }
          });
      };

      globalEmbeddedBoundsSyncSeq += 1;
      const mySeq = globalEmbeddedBoundsSyncSeq;
      return new Promise<EmbeddedWebviewState>((resolve, reject) => {
        if (!boundsInFlight) {
          boundsInFlight = true;
          dispatch(rect, visible, mySeq)
            .then((res) => resolve(res))
            .catch((err) => reject(err))
            .finally(() => {
              if (pendingBoundsCall) {
                flush();
              } else {
                boundsInFlight = false;
              }
            });
          return;
        }
        if (pendingBoundsCall) {
          pendingBoundsCall.rect = rect;
          pendingBoundsCall.visible = visible;
          pendingBoundsCall.seq = mySeq;
          pendingBoundsCall.resolvers.push({ resolve, reject });
        } else {
          pendingBoundsCall = {
            rect,
            visible,
            seq: mySeq,
            resolvers: [{ resolve, reject }],
          };
        }
      });
    },
    setLocked: async (locked: boolean): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_set_locked", {
        pluginId,
        locked: Boolean(locked),
      });
    },
    hideAll: async (): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_hide_all", { pluginId });
    },
    snapshot: async (opts?: {
      tabId?: string | null;
      maxChars?: number;
      maxElements?: number;
      viewportOnly?: boolean;
      includeFrames?: boolean;
    }): Promise<EmbeddedWebviewSnapshot> => {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return { supported: false, tab_id: null, url: "", title: "", text: "", elements: [] };
      }
      return invoke<EmbeddedWebviewSnapshot>("embedded_webview_snapshot", {
        pluginId,
        tabId: opts?.tabId ?? null,
        maxChars: opts?.maxChars ?? null,
        maxElements: opts?.maxElements ?? null,
        viewportOnly: opts?.viewportOnly ?? null,
        includeFrames: opts?.includeFrames ?? null,
      });
    },
    act: async (req: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          supported: false,
          error: "Built-in embedded browser requires Orlo Desktop",
        };
      }
      const r = req || {};
      return invoke<Record<string, unknown>>("embedded_webview_act", {
        pluginId,
        tabId: (r.tabId ?? r.tab_id ?? null) as string | null,
        action: (r.action ?? null) as string | null,
        targetRef: (r.targetRef ?? r.target_ref ?? null) as string | null,
        selector: (r.selector ?? null) as string | null,
        text: (r.text ?? null) as string | null,
        key: (r.key ?? null) as string | null,
        x: (r.x ?? null) as number | null,
        y: (r.y ?? null) as number | null,
        deltaY: (r.deltaY ?? r.delta_y ?? null) as number | null,
        timeoutMs: (r.timeoutMs ?? r.timeout_ms ?? null) as number | null,
        idleMs: (r.idleMs ?? r.idle_ms ?? null) as number | null,
        actions: (r.actions ?? null) as unknown,
        snapshotAfter: (r.snapshotAfter ?? r.snapshot_after ?? null) as boolean | null,
        delayMs: (r.delayMs ?? r.delay_ms ?? null) as number | null,
      });
    },
    eval: async (
      script: string,
      tabId?: string | null
    ): Promise<Record<string, unknown>> => {
      const invoke = getTauriInvoke();
      if (!invoke) return { ok: false, supported: false, value: null };
      return invoke<Record<string, unknown>>("embedded_webview_eval", {
        pluginId,
        tabId: tabId ?? null,
        script,
      });
    },
    console: async (opts?: {
      tabId?: string | null;
      clear?: boolean;
    }): Promise<{
      supported?: boolean;
      entries: EmbeddedWebviewConsoleEntry[];
      error_count?: number;
    }> => {
      const invoke = getTauriInvoke();
      if (!invoke) return { supported: false, entries: [], error_count: 0 };
      return invoke("embedded_webview_console", {
        pluginId,
        tabId: opts?.tabId ?? null,
        clear: Boolean(opts?.clear),
      });
    },
    network: async (opts?: {
      tabId?: string | null;
      clear?: boolean;
    }): Promise<{
      supported?: boolean;
      entries: EmbeddedWebviewNetworkEntry[];
      count?: number;
    }> => {
      const invoke = getTauriInvoke();
      if (!invoke) return { supported: false, entries: [], count: 0 };
      return invoke("embedded_webview_network", {
        pluginId,
        tabId: opts?.tabId ?? null,
        clear: Boolean(opts?.clear),
      });
    },
    setViewport: async (opts?: {
      tabId?: string | null;
      mode?: "auto" | "fixed";
      width?: number | null;
      height?: number | null;
      deviceScaleFactor?: number | null;
      mobile?: boolean | null;
      autoFit?: boolean | null;
      reset?: boolean;
    }): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_set_viewport", {
        pluginId,
        tabId: opts?.tabId ?? null,
        mode: opts?.mode ?? null,
        width: opts?.width ?? null,
        height: opts?.height ?? null,
        deviceScaleFactor: opts?.deviceScaleFactor ?? null,
        mobile: opts?.mobile ?? null,
        autoFit: opts?.autoFit ?? null,
        reset: opts?.reset ?? null,
      });
    },
    screenshot: async (
      tabIdOrOpts?:
        | string
        | null
        | {
            tabId?: string | null;
            width?: number | null;
            height?: number | null;
            deviceScaleFactor?: number | null;
            mobile?: boolean | null;
            fullPage?: boolean | null;
          }
    ): Promise<EmbeddedWebviewScreenshotResult> => {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          supported: false,
          error: "Built-in embedded browser requires Orlo Desktop",
        };
      }
      const opts =
        typeof tabIdOrOpts === "string" || tabIdOrOpts == null
          ? { tabId: tabIdOrOpts ?? null }
          : tabIdOrOpts;
      return invoke<EmbeddedWebviewScreenshotResult>("embedded_webview_screenshot", {
        pluginId,
        tabId: opts.tabId ?? null,
        width: opts.width ?? null,
        height: opts.height ?? null,
        deviceScaleFactor: opts.deviceScaleFactor ?? null,
        mobile: opts.mobile ?? null,
        fullPage: opts.fullPage ?? null,
      });
    },
    setPicker: async (
      active: boolean,
      tabId?: string | null
    ): Promise<EmbeddedWebviewState> => {
      const invoke = getTauriInvoke();
      if (!invoke) return unsupportedEmbeddedWebviewState();
      return invoke<EmbeddedWebviewState>("embedded_webview_picker", {
        pluginId,
        tabId: tabId ?? null,
        active: Boolean(active),
      });
    },
    pollPicked: async (
      tabId?: string | null
    ): Promise<{ picked: EmbeddedWebviewPickedElement | null }> => {
      const invoke = getTauriInvoke();
      if (!invoke) return { picked: null };
      return invoke<{ picked: EmbeddedWebviewPickedElement | null }>(
        "embedded_webview_poll_picked",
        {
          pluginId,
          tabId: tabId ?? null,
        }
      );
    },
    openDevtools: async (tabId?: string | null): Promise<Record<string, unknown>> => {
      const invoke = getTauriInvoke();
      if (!invoke) return { ok: false, supported: false };
      return invoke<Record<string, unknown>>("embedded_webview_devtools", {
        pluginId,
        tabId: tabId ?? null,
      });
    },
    subscribe: (listener: (payload: unknown) => void) => {
      const listen = getTauriEventListen();
      if (!listen) return () => {};
      let disposed = false;
      let unlisten: (() => void) | null = null;
      void listen("wf:embedded-webview-event", (ev) => {
        if (disposed) return;
        try {
          listener(ev?.payload);
        } catch {
          // ignore plugin listener errors
        }
      })
        .then((fn) => {
          if (disposed) {
            try {
              fn();
            } catch {
              // ignore
            }
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
      const stop = () => {
        if (disposed) return;
        disposed = true;
        activeSubs.delete(stop);
        if (unlisten) {
          const fn = unlisten;
          unlisten = null;
          try {
            fn();
          } catch {
            // ignore
          }
        }
      };
      activeSubs.add(stop);
      return stop;
    },
  };

  const ctx = {
    locale: localeService,
    slots: slotsService,
    effect(fn: () => (() => void) | void) {
      const stop = fn();
      if (typeof stop === "function") cleanups.push(stop);
    },
    get(serviceName: string) {
      if (serviceName === "uiWorkspace") return uiWorkspaceService;
      if (serviceName === "workbench") return workbenchService;
      if (serviceName === "splitPane") return splitPaneService;
      if (serviceName === "nativeWindowDock") return nativeWindowDockService;
      if (serviceName === "embeddedWebview") return embeddedWebviewService;
      if (serviceName === "locale") return localeService;
      if (serviceName === "slots") return slotsService;
      return null;
    },
  };

  pluginExport.apply(ctx);

  if (registeredSlots.length === 0) {
    throw new Error(`插件「${pluginId}」未注册任何面板槽`);
  }

  return {
    id: loadedMod.id || pluginId,
    slots: registeredSlots,
    dispose: () => {
      for (const stop of cleanups.splice(0)) {
        try {
          stop();
        } catch {
          // ignore cleanup errors
        }
      }
    },
  };
}

class DshErrorBoundary extends React.Component<
  { pluginId: string; children: React.ReactNode; onRetry: () => void },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="ade-dsh-host-state is-error">
          <AlertCircle size={18} />
          <div>插件「{this.props.pluginId}」渲染异常：{this.state.error.message}</div>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => {
              this.setState({ error: null });
              this.props.onRetry();
            }}
          >
            <RefreshCw size={11} />
            <span>重新加载</span>
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export const DshPluginHost: React.FC<{
  pluginId: string;
  routePrefix?: string;
  slotName?: string;
  fallbackToMain?: boolean;
  splitPaneRuntime?: SplitPaneRuntimeBridge;
  fallback?: React.ReactNode;
}> = ({
  pluginId,
  routePrefix,
  slotName = "main",
  fallbackToMain = true,
  splitPaneRuntime,
  fallback,
}) => {
  const effectivePrefix = routePrefix || pluginId;
  const [loaded, setLoaded] = useState<LoadedDshPlugin | null>(null);
  const [error, setError] = useState("");
  const [reloadSeq, setReloadSeq] = useState(0);
  const mountedRef = useRef(true);
  const runtimeOwnerTokenRef = useRef<symbol>(Symbol("split-runtime"));

  useLayoutEffect(() => {
    if (!splitPaneRuntime) return;
    const entry = getOrCreateSplitRuntimeEntry(pluginId);
    const token = runtimeOwnerTokenRef.current;
    entry.ownerToken = token;
    entry.runtime = splitPaneRuntime;
    notifySplitRuntimeListeners(pluginId);
  }, [
    pluginId,
    splitPaneRuntime?.surface,
    splitPaneRuntime?.surfaceRectKey,
    splitPaneRuntime?.layoutMode,
    splitPaneRuntime?.aiTurning,
    splitPaneRuntime?.overlayOccluded,
    splitPaneRuntime?.dragging,
    splitPaneRuntime?.closing,
    splitPaneRuntime?.onToggleLayout,
    splitPaneRuntime?.onClose,
    splitPaneRuntime?.onRequestMinWidth,
    splitPaneRuntime?.onDockToSplit,
  ]);

  useEffect(() => {
    if (!splitPaneRuntime) return;
    const token = runtimeOwnerTokenRef.current;
    return () => {
      const entry = splitPaneRuntimeRegistry.get(pluginId);
      if (entry && entry.ownerToken === token) {
        entry.ownerToken = null;
        entry.runtime = null;
        clearNativeSurfaceRect(pluginId);
        notifySplitRuntimeListeners(pluginId);
      }
    };
  }, [pluginId, Boolean(splitPaneRuntime)]);

  useEffect(() => {
    mountedRef.current = true;
    setError("");
    const cacheKey = `${pluginId}::${effectivePrefix}`;
    let promise = moduleCache.get(cacheKey);
    if (!promise) {
      promise = loadDshPlugin(pluginId, effectivePrefix);
      moduleCache.set(cacheKey, promise);
    }
    promise
      .then((entry) => {
        if (mountedRef.current) setLoaded(entry);
      })
      .catch((err: any) => {
        moduleCache.delete(cacheKey);
        if (mountedRef.current) {
          setError(err?.message || "加载插件前端模块失败");
        }
      });
    return () => {
      mountedRef.current = false;
    };
  }, [pluginId, effectivePrefix, reloadSeq]);

  const handleReload = () => {
    const cacheKey = `${pluginId}::${effectivePrefix}`;
    const prev = moduleCache.get(cacheKey);
    if (prev) {
      void prev.then((m) => m.dispose()).catch(() => {});
      moduleCache.delete(cacheKey);
    }
    setLoaded(null);
    setReloadSeq((n) => n + 1);
  };

  if (error) {
    if (fallback) return <>{fallback}</>;
    return (
      <div className="ade-dsh-host-state is-error">
        <AlertCircle size={18} />
        <div>{error}</div>
        <button type="button" className="btn btn-xs btn-secondary" onClick={handleReload}>
          <RefreshCw size={11} />
          <span>重试加载</span>
        </button>
      </div>
    );
  }

  if (!loaded) {
    return (
      <div className="ade-dsh-host-state">
        <Loader2 size={16} className="spin" />
        <span>正在加载插件面板 ({pluginId})…</span>
      </div>
    );
  }

  const targetSlot =
    loaded.slots.find((s) => s.meta?.name === slotName) ||
    (fallbackToMain && slotName !== "main"
      ? loaded.slots.find((s) => s.meta?.name === "main")
      : undefined) ||
    (slotName === "main" ? loaded.slots[0] : undefined);

  if (!targetSlot) {
    return (
      <div className="ade-dsh-host-state is-error">
        <AlertCircle size={18} />
        <div>
          插件「{pluginId}」未注册 {slotName} 面板槽
        </div>
        <button type="button" className="btn btn-xs btn-secondary" onClick={handleReload}>
          <RefreshCw size={11} />
          <span>重试加载</span>
        </button>
      </div>
    );
  }

  const SlotComponent = targetSlot.Component;
  const injectedProps =
    typeof targetSlot.meta?.inject === "function"
      ? targetSlot.meta.inject() || {}
      : {};

  return (
    <div className="ade-dsh-host-surface" data-dsh-plugin={pluginId} data-dsh-slot={slotName}>
      <DshErrorBoundary pluginId={pluginId} onRetry={handleReload}>
        <SlotComponent {...injectedProps} />
      </DshErrorBoundary>
    </div>
  );
};
