import React, { useEffect, useRef, useState } from "react";
import * as ReactDOM from "react-dom";
import * as ReactJsxRuntime from "react/jsx-runtime";
import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { api, appendAuthToken, getAuthToken } from "../api/client";
import { useGraphStore, type StudioTab } from "../stores/graphStore";
import { usePluginUiStore } from "../stores/pluginUiStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type { ProjectInfo } from "../types";

interface RegisteredSlot {
  meta: Record<string, any>;
  Component: React.ComponentType<any>;
}

interface LoadedDshPlugin {
  id: string;
  mainSlot: RegisteredSlot;
  dispose: () => void;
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
  const cleanPrefix = routePrefix.replace(/^\/+|\/+$/g, "");
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let parsed: URL | null = null;
    try {
      parsed = new URL(rawUrl, window.location.origin);
    } catch {
      parsed = null;
    }

    if (parsed && parsed.origin === window.location.origin) {
      const prefixSlash = `/${cleanPrefix}/`;
      const exactPrefix = `/${cleanPrefix}`;
      if (parsed.pathname.startsWith(prefixSlash) || parsed.pathname === exactPrefix) {
        const sub = parsed.pathname.startsWith(prefixSlash)
          ? parsed.pathname.slice(prefixSlash.length)
          : "";
        const params = new URLSearchParams(parsed.search);
        if (sub === "config" && !params.has("workspace")) {
          const ws = getActiveWorkspacePath();
          if (ws) params.set("workspace", ws);
        }
        const qs = params.toString();
        const target = appendAuthToken(
          `/api/plugins/${encodeURIComponent(pluginId)}/dsh/${sub}${qs ? `?${qs}` : ""}`
        );
        const headers = new Headers(init?.headers || {});
        const tok = getAuthToken();
        if (tok && !headers.has("Authorization")) {
          headers.set("Authorization", `Bearer ${tok}`);
        }
        return window.fetch(target, { ...init, headers });
      }
      if (parsed.pathname.startsWith("/api/")) {
        const target = appendAuthToken(`${parsed.pathname}${parsed.search}`);
        const headers = new Headers(init?.headers || {});
        const tok = getAuthToken();
        if (tok && !headers.has("Authorization")) {
          headers.set("Authorization", `Bearer ${tok}`);
        }
        return window.fetch(target, { ...init, headers });
      }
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

async function loadDshPlugin(pluginId: string, routePrefix: string): Promise<LoadedDshPlugin> {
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
    if (depName === "react/jsx-runtime" || depName === "react/jsx-dev-runtime") {
      return ReactJsxRuntime;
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
    api: {
      listWorktrees: api.listWorktrees,
      createWorktree: api.createWorktree,
      listProjectDiffFiles: api.listProjectDiffFiles,
      listProjectFiles: api.listProjectFiles,
      runQuickAction: api.runQuickAction,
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
      if (serviceName === "locale") return localeService;
      if (serviceName === "slots") return slotsService;
      return null;
    },
  };

  pluginExport.apply(ctx);

  const mainSlot = registeredSlots.find((s) => s.meta?.name === "main");
  if (!mainSlot) {
    throw new Error(`插件「${pluginId}」未注册 main 面板槽`);
  }

  return {
    id: loadedMod.id || pluginId,
    mainSlot,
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
  fallback?: React.ReactNode;
}> = ({ pluginId, routePrefix, fallback }) => {
  const effectivePrefix = routePrefix || pluginId;
  const [loaded, setLoaded] = useState<LoadedDshPlugin | null>(null);
  const [error, setError] = useState("");
  const [reloadSeq, setReloadSeq] = useState(0);
  const mountedRef = useRef(true);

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
          setError(err?.message || "加载 DSH 插件失败");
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
        <span>正在加载原生编辑器 ({pluginId})…</span>
      </div>
    );
  }

  const MainComponent = loaded.mainSlot.Component;
  const injectedProps =
    typeof loaded.mainSlot.meta?.inject === "function"
      ? loaded.mainSlot.meta.inject() || {}
      : {};

  return (
    <div className="ade-dsh-host-surface" data-dsh-plugin={pluginId}>
      <DshErrorBoundary pluginId={pluginId} onRetry={handleReload}>
        <MainComponent {...injectedProps} />
      </DshErrorBoundary>
    </div>
  );
};
