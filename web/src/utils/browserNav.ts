import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { findEmbeddedBrowserPlugin, usePluginUiStore } from "../stores/pluginUiStore";
import { useWindowStore } from "../stores/windowStore";

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getTauriInvoke(): TauriInvokeFn | null {
  if (typeof window === "undefined") return null;
  const tauri = (window as unknown as { __TAURI__?: { core?: { invoke?: TauriInvokeFn } } }).__TAURI__;
  return typeof tauri?.core?.invoke === "function" ? tauri.core.invoke.bind(tauri.core) : null;
}

/**
 * Opens an http(s) URL in the system default external browser (Tauri `open_external_url` on Desktop,
 * or `window.open(..., "_blank", "noopener,noreferrer")` in Web mode).
 */
export async function openUrlInExternalBrowser(url: string): Promise<void> {
  const clean = (url || "").trim();
  const showToast = useRunStore.getState().showToast;
  if (!/^https?:\/\//i.test(clean)) {
    showToast("仅支持在外部浏览器打开 http:// 或 https:// 网址", "error");
    return;
  }
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      await invoke<boolean>("open_external_url", { url: clean });
      showToast("已在外部浏览器打开", "ok");
      return;
    } catch (err: any) {
      showToast(err?.message || "拉起外部浏览器失败", "error");
      return;
    }
  }
  const opened = window.open(clean, "_blank", "noopener,noreferrer");
  if (!opened) {
    showToast("浏览器拦截了新标签页弹窗，请允许弹窗或手动复制链接", "info");
  }
}

/**
 * Opens an http(s) URL directly inside the built-in browser (协同浏览器 / 内置 WebView2).
 * - If the built-in browser is currently open as a floating console window, reuses & focuses it.
 * - Otherwise opens the built-in browser in the right split pane on `threads` (switching to `threads`
 *   if needed on Desktop).
 * - In headless Web preview mode (no desktop WebView2), falls back gracefully to a new browser tab.
 */
export async function openUrlInBuiltinBrowser(url: string): Promise<void> {
  const clean = (url || "").trim();
  const runState = useRunStore.getState();
  if (!/^https?:\/\//i.test(clean)) {
    runState.showToast("仅支持打开 http:// 或 https:// 网址", "error");
    return;
  }

  const invoke = getTauriInvoke();
  const plugins = runState.overview?.plugins || [];
  const browserPlugin =
    findEmbeddedBrowserPlugin(plugins) ||
    plugins.find((p) => Boolean(p.enabled) && Boolean(p.has_embedded_webview)) ||
    null;
  const pid = browserPlugin?.tool_id || browserPlugin?.id || "";

  if (invoke && pid) {
    const winId = `plugin-console-${pid}`;
    const winStore = useWindowStore.getState();
    const existingWin = winStore.windows.find((w) => w.id === winId);

    // 1. If the user already has the built-in browser popped out as a floating window, reuse & focus it
    if (existingWin && !existingWin.minimized) {
      winStore.focusWindow(winId);
      try {
        await invoke("embedded_webview_open_tab", {
          pluginId: pid,
          url: clean,
          activate: true,
        });
        return;
      } catch {
        // Fall through to split pane open
      }
    }

    // 2. Otherwise reveal in the right split pane (switch to threads workspace if viewing another tab)
    const graphState = useGraphStore.getState();
    if (graphState.activeTab !== "threads") {
      graphState.setActiveTab("threads");
    }
    usePluginUiStore.getState().openPluginSplitPane(pid, {
      engine: "embedded",
      source: "user_link",
      url: clean,
      ts: Date.now(),
    });
    return;
  }

  // Headless Web mode (no native Tauri WebView2 available): open in new browser tab
  const opened = window.open(clean, "_blank", "noopener,noreferrer");
  if (!opened) {
    runState.showToast("浏览器拦截了新标签页弹窗，请允许弹窗或复制链接", "info");
  }
}
