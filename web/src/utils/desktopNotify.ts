/**
 * Cross-surface native desktop notification + theme persistence bridge.
 * Uses Tauri v2 commands when running inside Orlo desktop shell,
 * and falls back gracefully to the Web Notifications API in browsers.
 */

function getTauriInvoke(): ((cmd: string, args?: Record<string, unknown>) => Promise<any>) | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  if (w.__TAURI__?.core?.invoke) return w.__TAURI__.core.invoke;
  if (w.__TAURI_INTERNALS__?.invoke) return w.__TAURI_INTERNALS__.invoke;
  return null;
}

import { api } from "../api/client";
import { loadUiPrefs, type NotifyEventPrefs } from "./uiPrefs";

const DESKTOP_NOTIFY_KEY = "wf_desktop_notify_enabled";

export function isDesktopNotifyEnabled(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(DESKTOP_NOTIFY_KEY) !== "0";
}

export function setDesktopNotifyEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(DESKTOP_NOTIFY_KEY, enabled ? "1" : "0");
}

export async function notifyDesktop(
  title: string,
  body: string,
  opts?: { force?: boolean; eventKind?: keyof NotifyEventPrefs }
): Promise<boolean> {
  if (!opts?.force) {
    if (!isDesktopNotifyEnabled()) return false;
    const prefs = loadUiPrefs();
    if (opts?.eventKind && prefs.notifyEvents[opts.eventKind] === false) {
      return false;
    }
    if (prefs.notifyOnlyWhenHidden && typeof document !== "undefined") {
      if (!document.hidden && document.hasFocus()) {
        return false;
      }
    }
  }
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      const ok = await invoke("send_desktop_notification", { title, body });
      if (ok) return true;
    } catch {
      // fall through to Web Notification API
    }
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    try {
      if (Notification.permission === "granted") {
        new Notification(title, { body });
        return true;
      }
      if (Notification.permission !== "denied") {
        const perm = await Notification.requestPermission();
        if (perm === "granted") {
          new Notification(title, { body });
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function persistDesktopTheme(theme: "light" | "dark"): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("save_theme_pref", { theme });
  } catch {
    // ignore outside desktop shell
  }
}

export async function pickNativeDirectory(initialDir?: string, title?: string): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      const res = await invoke("pick_directory", {
        initialDir: initialDir || null,
        title: title || null,
      });
      return typeof res === "string" && res.trim() ? res.trim() : null;
    } catch {
      // fall through to local server native picker
    }
  }
  const isAutomated = typeof navigator !== "undefined" && Boolean((navigator as any).webdriver);
  if (isAutomated) return null;
  try {
    const res = await api.pickFs({
      mode: "dir",
      initial_path: initialDir || undefined,
      title: title || "选择文件夹",
    });
    if (res.supported && res.path) return res.path;
  } catch {
    // ignore if backend unavailable
  }
  return null;
}

export async function notifyDesktopAppReady(): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke("app_ready");
  } catch {
    // ignore outside desktop shell
  }
}
