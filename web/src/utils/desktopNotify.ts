/**
 * Cross-surface native desktop notification + click-to-approval routing + theme persistence bridge.
 * Uses Tauri v2 commands when running inside Orlo desktop shell,
 * and falls back gracefully to the Web Notifications API in browsers.
 */

import { api } from "../api/client";
import { loadUiPrefs, type NotifyEventPrefs } from "./uiPrefs";

export type InboxFilterTarget =
  | "all"
  | "waiting_human"
  | "pending_board_decision"
  | "pending_permission"
  | "pending_proposal"
  | "bot_failed";

export type DesktopNotifyTarget =
  | {
      kind: "thread_permission";
      sessionId: string;
      requestId?: string;
      runId?: string | null;
      parentSessionId?: string | null;
    }
  | {
      kind: "inbox";
      filter?: InboxFilterTarget;
      runId?: string | null;
    }
  | {
      kind: "thread";
      sessionId: string;
    };

export interface NotificationNavigationContext {
  activeThreadId: string | null;
  activeSubSessionId: string | null;
  threads: Array<{ session_id: string }>;
  delegations: Array<{ sub_session_id?: string | null; parent_session_id?: string | null }>;
  closeSettingsModal: () => void;
  setActiveTab: (tab: "threads" | "inbox") => void;
  selectThread: (sessionId: string) => void;
  openSubSession: (parentId: string | null, subSessionId: string) => void;
  closeSubSession: () => void;
  selectRun: (runId: string) => Promise<unknown> | void;
  openInboxFilter: (filter: InboxFilterTarget) => void;
  focusPermissionDock: (detail: { sessionId: string; requestId?: string }) => void;
}

type NotificationNavigationHandler = (target: DesktopNotifyTarget | null) => void;

const DESKTOP_NOTIFY_KEY = "orlo_desktop_notify_enabled";
const DEFAULT_DEDUPE_TTL_MS = 180_000;
const MAX_DEDUPE_ENTRIES = 256;

const recentNotifyKeys = new Map<string, number>();
let navHandler: NotificationNavigationHandler | null = null;
let pendingNavState: { hasPending: boolean; target: DesktopNotifyTarget | null } = {
  hasPending: false,
  target: null,
};

function getTauriInvoke(): ((cmd: string, args?: Record<string, unknown>) => Promise<any>) | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  if (w.__TAURI__?.core?.invoke) return w.__TAURI__.core.invoke;
  if (w.__TAURI_INTERNALS__?.invoke) return w.__TAURI_INTERNALS__.invoke;
  return null;
}

export function isDesktopNotifyEnabled(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(DESKTOP_NOTIFY_KEY) !== "0";
}

export function setDesktopNotifyEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(DESKTOP_NOTIFY_KEY, enabled ? "1" : "0");
}

function pruneDedupeKeys(now: number, ttlMs: number): void {
  for (const [key, ts] of recentNotifyKeys.entries()) {
    if (now - ts >= ttlMs) {
      recentNotifyKeys.delete(key);
    }
  }
  while (recentNotifyKeys.size > MAX_DEDUPE_ENTRIES) {
    const firstKey = recentNotifyKeys.keys().next().value;
    if (firstKey === undefined) break;
    recentNotifyKeys.delete(firstKey);
  }
}

export function shouldSuppressDuplicateNotify(
  dedupeKey?: string,
  now = Date.now(),
  ttlMs = DEFAULT_DEDUPE_TTL_MS
): boolean {
  if (!dedupeKey) return false;
  pruneDedupeKeys(now, ttlMs);
  const prev = recentNotifyKeys.get(dedupeKey);
  if (prev !== undefined && now - prev < ttlMs) {
    return true;
  }
  recentNotifyKeys.set(dedupeKey, now);
  return false;
}

export function resetDesktopNotifyDedupeForTest(): void {
  recentNotifyKeys.clear();
  navHandler = null;
  pendingNavState = { hasPending: false, target: null };
}

export async function focusDesktopMainWindow(): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      await invoke("focus_main_window");
    } catch {
      // ignore outside desktop shell
    }
  }
  if (typeof window !== "undefined") {
    try {
      window.focus();
    } catch {
      // ignore
    }
  }
}

export function registerNotificationNavigationHandler(
  handler: NotificationNavigationHandler
): () => void {
  navHandler = handler;
  if (pendingNavState.hasPending) {
    const queued = pendingNavState.target;
    pendingNavState = { hasPending: false, target: null };
    handler(queued);
  }
  return () => {
    if (navHandler === handler) {
      navHandler = null;
    }
  };
}

export function dispatchNotificationNavigate(target?: DesktopNotifyTarget | null): void {
  const normalized = target ?? null;
  void focusDesktopMainWindow();
  if (navHandler) {
    navHandler(normalized);
  } else {
    pendingNavState = { hasPending: true, target: normalized };
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(new CustomEvent("wf:notification-navigate", { detail: normalized }));
  }
}

export function resolveNotificationNavigation(
  target: DesktopNotifyTarget | null,
  ctx: NotificationNavigationContext
): void {
  ctx.closeSettingsModal();

  if (!target || target.kind === "inbox") {
    const filter: InboxFilterTarget = target?.filter || "all";
    ctx.openInboxFilter(filter);
    if (target?.runId) {
      void ctx.selectRun(target.runId);
    }
    ctx.setActiveTab("inbox");
    return;
  }

  if (target.kind === "thread_permission") {
    const dlg = ctx.delegations.find((d) => d.sub_session_id === target.sessionId);
    const isTopThread = ctx.threads.some((t) => t.session_id === target.sessionId);

    if (dlg || target.parentSessionId) {
      const parentId = dlg?.parent_session_id || target.parentSessionId || ctx.activeThreadId;
      ctx.setActiveTab("threads");
      if (parentId) {
        ctx.selectThread(parentId);
      }
      ctx.openSubSession(parentId || null, target.sessionId);
    } else if (target.runId && !isTopThread) {
      ctx.openInboxFilter("pending_permission");
      ctx.setActiveTab("inbox");
    } else {
      if (ctx.activeSubSessionId) {
        ctx.closeSubSession();
      }
      ctx.setActiveTab("threads");
      ctx.selectThread(target.sessionId);
    }

    ctx.focusPermissionDock({
      sessionId: target.sessionId,
      requestId: target.requestId,
    });
    return;
  }

  if (target.kind === "thread") {
    if (ctx.activeSubSessionId && ctx.activeSubSessionId !== target.sessionId) {
      ctx.closeSubSession();
    }
    ctx.setActiveTab("threads");
    ctx.selectThread(target.sessionId);
  }
}

if (typeof window !== "undefined") {
  (window as any).__onDesktopNotificationClick = (target?: DesktopNotifyTarget | null) => {
    dispatchNotificationNavigate(target ?? null);
  };
}

export async function notifyDesktop(
  title: string,
  body: string,
  opts?: {
    force?: boolean;
    eventKind?: keyof NotifyEventPrefs;
    navigateTo?: DesktopNotifyTarget;
    dedupeKey?: string;
  }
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
    if (shouldSuppressDuplicateNotify(opts?.dedupeKey)) {
      return false;
    }
  }
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      const ok = await invoke("send_desktop_notification", {
        title,
        body,
        navTarget: opts?.navigateTo ?? null,
      });
      if (ok) return true;
    } catch {
      // fall through to Web Notification API
    }
  }
  if (typeof window !== "undefined" && "Notification" in window) {
    const showWebNotification = () => {
      const n = new Notification(title, {
        body,
        ...(opts?.dedupeKey ? { tag: opts.dedupeKey } : {}),
      });
      n.onclick = () => {
        try {
          window.focus();
          n.close();
        } catch {
          // ignore
        }
        dispatchNotificationNavigate(opts?.navigateTo ?? null);
      };
    };
    try {
      if (Notification.permission === "granted") {
        showWebNotification();
        return true;
      }
      if (Notification.permission !== "denied") {
        const perm = await Notification.requestPermission();
        if (perm === "granted") {
          showWebNotification();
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

export async function openExternalUrl(url: string): Promise<boolean> {
  const clean = (url || "").trim();
  if (!clean) return false;
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      await invoke("open_external_url", { url: clean });
      return true;
    } catch {
      // fall through
    }
  }
  if (typeof window !== "undefined") {
    window.open(clean, "_blank", "noopener,noreferrer");
    return true;
  }
  return false;
}

export async function quitDesktopAppForUpdate(): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    await invoke("quit_app");
    return true;
  } catch {
    return false;
  }
}
