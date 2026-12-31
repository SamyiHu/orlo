import { create } from "zustand";
import type {
  PluginDockAction,
  PluginHeaderAction,
  PluginInfo,
  SplitPluginBadge,
} from "../types";

export interface BubblePos {
  fx: number;
  fy: number;
}

export interface PersistedWindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
  zoom?: number;
  viewMode?: "native" | "web";
}

export interface SerialDecodePref {
  format: "auto" | "text" | "hex";
  follow: boolean;
}

interface PersistedPluginPrefs {
  dockVisible: Record<string, boolean>;
  headerVisible: Record<string, boolean>;
  bubbleEnabled: Record<string, boolean>;
  bubblePos: Record<string, BubblePos>;
  windowRects: Record<string, PersistedWindowRect>;
  pinnedInThread: Record<string, string[]>;
  serialDecode: SerialDecodePref;
}

const STORAGE_KEY = "wf_plugin_ui_prefs_v1";

function loadPrefs(): PersistedPluginPrefs {
  const empty: PersistedPluginPrefs = {
    dockVisible: {},
    headerVisible: {},
    bubbleEnabled: {},
    bubblePos: {},
    windowRects: {},
    pinnedInThread: {},
    serialDecode: { format: "auto", follow: true },
  };
  if (typeof window === "undefined") return empty;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return empty;
    const p = JSON.parse(raw);
    return {
      dockVisible: p?.dockVisible && typeof p.dockVisible === "object" ? p.dockVisible : {},
      headerVisible: p?.headerVisible && typeof p.headerVisible === "object" ? p.headerVisible : {},
      bubbleEnabled: p?.bubbleEnabled && typeof p.bubbleEnabled === "object" ? p.bubbleEnabled : {},
      bubblePos: p?.bubblePos && typeof p.bubblePos === "object" ? p.bubblePos : {},
      windowRects: p?.windowRects && typeof p.windowRects === "object" ? p.windowRects : {},
      pinnedInThread: p?.pinnedInThread && typeof p.pinnedInThread === "object" ? p.pinnedInThread : {},
      serialDecode: {
        format:
          p?.serialDecode?.format === "text" || p?.serialDecode?.format === "hex"
            ? p.serialDecode.format
            : "auto",
        follow: p?.serialDecode?.follow !== false,
      },
    };
  } catch {
    return empty;
  }
}

function savePrefs(state: PersistedPluginPrefs) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota / private mode
  }
}

const INITIAL = loadPrefs();

export function isLocalHttpUrl(url?: string | null): boolean {
  if (!url) return false;
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith("http://127.0.0.1") ||
    trimmed.startsWith("http://localhost") ||
    trimmed.startsWith("http://[::1]")
  );
}

export function isPluginUiCapable(p: PluginInfo): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime") return false;
  if (p.ui?.surface && p.ui.surface.length > 0) return true;
  return Boolean(p.web_url && isLocalHttpUrl(p.web_url));
}

export function isPluginWorkbenchCapable(p: PluginInfo): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return false;
  if (p.ui?.surface?.includes("workbench")) return true;
  return p.ui?.workbench_enabled === true;
}

export function resolveWorkbenchVisible(p: PluginInfo): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return false;
  if (!p.enabled) return false;
  if (typeof p.ui?.workbench_enabled === "boolean") return p.ui.workbench_enabled;
  return isPluginWorkbenchCapable(p);
}

export function isPluginHeaderCapable(p: PluginInfo): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return false;
  if (p.ui?.surface?.includes("header")) return true;
  return p.ui?.header_enabled === true;
}

export function resolveHeaderVisible(
  p: PluginInfo,
  overrides: Record<string, boolean>
): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return false;
  if (!p.enabled) return false;
  if (!isPluginHeaderCapable(p)) return false;
  if (typeof overrides[id] === "boolean") return overrides[id];
  if (typeof p.ui?.header_enabled === "boolean") return p.ui.header_enabled;
  return Boolean(p.ui?.surface?.includes("header"));
}

export function isPluginSplitPaneCapable(p: PluginInfo): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return false;
  if (p.ui?.surface?.includes("split_pane")) return true;
  return p.ui?.split_pane_enabled === true;
}

export function resolveSplitPaneEnabled(p: PluginInfo): boolean {
  const id = p.tool_id || p.id || "";
  if (!id || id === "orlo-runtime" || p.builtin) return false;
  if (!p.enabled) return false;
  if (typeof p.ui?.split_pane_enabled === "boolean") return p.ui.split_pane_enabled;
  return Boolean(p.ui?.surface?.includes("split_pane"));
}

export function resolvePluginHeaderAction(p: PluginInfo): PluginHeaderAction {
  const declared = p.ui?.header_action;
  if (
    declared === "split_pane" ||
    declared === "floating" ||
    declared === "popover" ||
    declared === "workbench"
  ) {
    return declared;
  }
  if (resolveSplitPaneEnabled(p) || isPluginSplitPaneCapable(p)) return "split_pane";
  if (resolveWorkbenchVisible(p) || isPluginWorkbenchCapable(p)) return "workbench";
  if (p.ui?.surface?.includes("dock")) return "popover";
  return "floating";
}

export function resolvePluginDockAction(p: PluginInfo): PluginDockAction {
  const declared = p.ui?.dock_action;
  if (
    declared === "popover" ||
    declared === "split_pane" ||
    declared === "floating" ||
    declared === "workbench"
  ) {
    return declared;
  }
  return "popover";
}

export function resolveLocalizedPluginTitle(
  p: PluginInfo,
  kind: "dock" | "header" | "split",
  isEn: boolean
): string {
  const id = p.tool_id || p.id || "";
  if (isEn) {
    if (id === "computer-use") return kind === "dock" ? "Desktop" : "Computer Use";
    if (id === "ego-browser") return "Browser";
    if (id === "serialkit") return "SerialKit";
    if (id === "dsh-visio") return "Visio";
    if (id === "local-media") return "Local Media";
  }
  if (kind === "dock") {
    const explicit = (p.ui?.dock_label || "").trim();
    if (explicit) return explicit;
    if (id === "serialkit") return "串口";
    if (id === "dsh-visio") return "Visio";
    if (id === "local-media") return "本地媒体";
    const lbl = (p.label || id).trim();
    return lbl.length > 10 ? `${lbl.slice(0, 10)}…` : lbl;
  }
  if (kind === "split") {
    return (
      (p.ui?.split_pane_title || "").trim() ||
      (p.ui?.header_label || "").trim() ||
      (p.ui?.nav_label || "").trim() ||
      (p.label || "").trim() ||
      id
    );
  }
  return (
    (p.ui?.header_label || "").trim() ||
    (p.ui?.split_pane_title || "").trim() ||
    (p.label || "").trim() ||
    id
  );
}

export function resolvePluginShortLabel(p: PluginInfo, isEn = false): string {
  return resolveLocalizedPluginTitle(p, "dock", isEn);
}

export interface SplitWidthClampInput {
  requestedPx: number;
  currentPx?: number | null;
  workspaceWidth: number;
  drawerWidth?: number;
  minChatPx?: number;
  maxPct?: number;
  maxCapPx?: number;
}

export interface SplitWidthClampResult {
  widthPx: number;
  maxAllowedPx: number;
  satisfied: boolean;
  changed: boolean;
}

/**
 * Computes a safe right-hand split-pane pixel width for `splitPane.requestMinWidth(px)`
 * or `ui.split_pane_default_width`, preserving a readable chat column (`minChatPx`) and
 * never exceeding `maxPct` of the available workspace width or `maxCapPx`.
 */
export function computeRequestedSplitWidth(
  input: SplitWidthClampInput
): SplitWidthClampResult {
  const drawerW = Math.max(0, Number.isFinite(input.drawerWidth) ? Number(input.drawerWidth) : 0);
  const availW = Math.max(280, Math.floor(input.workspaceWidth - drawerW));
  const minChatPx = input.minChatPx ?? 300;
  const maxPct = input.maxPct ?? 0.76;
  const maxCapPx = input.maxCapPx ?? 1200;

  const byChatFloor = Math.max(280, availW - minChatPx);
  const byPctCap = Math.max(280, Math.floor(availW * maxPct));
  const maxAllowedPx = Math.min(maxCapPx, byChatFloor, byPctCap);

  const curPx =
    typeof input.currentPx === "number" && Number.isFinite(input.currentPx) && input.currentPx > 0
      ? Math.round(input.currentPx)
      : 0;
  const reqPx = Math.max(280, Math.ceil(input.requestedPx));
  const desiredPx = Math.max(curPx, reqPx);
  const widthPx = Math.min(maxAllowedPx, desiredPx);

  return {
    widthPx,
    maxAllowedPx,
    satisfied: widthPx >= reqPx,
    changed: widthPx > curPx,
  };
}

export interface InitialPluginSplitWidthInput {
  defaultWidthPx: number;
  savedSplitWidthPx?: number | null;
  workspaceWidth: number;
  drawerWidth?: number;
  minChatPx?: number;
  maxPct?: number;
  maxCapPx?: number;
}

/**
 * Resolves the initial pixel width when opening a plugin split pane that declares
 * `ui.split_pane_default_width`:
 * - When no saved width exists, uses `defaultWidthPx` clamped to `maxAllowedPx` (so narrow
 *   workspaces strictly keep `chatW >= minChatPx`).
 * - When a saved width exists, widens up to `cappedDefault` if narrower, and clamps to
 *   `maxAllowedPx` so opening a plugin never squeezes chat below `minChatPx`.
 */
export function resolveInitialPluginSplitWidth(
  input: InitialPluginSplitWidthInput
): number {
  const res = computeRequestedSplitWidth({
    requestedPx: input.defaultWidthPx,
    currentPx: input.savedSplitWidthPx ?? null,
    workspaceWidth: input.workspaceWidth,
    drawerWidth: input.drawerWidth,
    minChatPx: input.minChatPx ?? 320,
    maxPct: input.maxPct ?? 0.76,
    maxCapPx: input.maxCapPx ?? 1200,
  });
  return res.widthPx;
}

export function resolveDockVisible(
  p: PluginInfo,
  overrides: Record<string, boolean>
): boolean {
  const id = p.tool_id || p.id || "";
  if (!p.enabled) return false;
  if (typeof overrides[id] === "boolean") return overrides[id];
  if (typeof p.ui?.dock_enabled === "boolean") return p.ui.dock_enabled;
  if (Array.isArray(p.ui?.surface) && p.ui.surface.length > 0) {
    return p.ui.surface.includes("dock");
  }
  return isPluginUiCapable(p);
}

export function resolveBubbleEnabled(
  p: PluginInfo,
  overrides: Record<string, boolean>
): boolean {
  const id = p.tool_id || p.id || "";
  if (!p.enabled) return false;
  if (typeof overrides[id] === "boolean") return overrides[id];
  return p.ui?.bubble_enabled === true;
}

interface PluginUiState extends PersistedPluginPrefs {
  /** Which dock plugin popover is currently expanded above the composer (null = none). */
  openDockPopoverId: string | null;
  /** Runtime live summary text pushed by native dock plugins (e.g. serialkit COM5 · 115200). */
  liveDockSummaries: Record<
    string,
    { connected: boolean; label: string; rate?: number; online: boolean }
  >;
  /** Runtime sidebar badge text/number pushed by workbench plugins via ctx.get("workbench").setNavBadge(). */
  workbenchBadges: Record<string, string | number | null>;
  /** Currently active right-hand split-pane plugin ID (null = none). */
  activeSplitPluginId: string | null;
  /** Optional launch parameters passed when opening a plugin split pane. */
  splitPluginLaunchParams: Record<string, unknown> | null;
  /** Tracks the most recent user-initiated split-pane dismissal (non-persisted). */
  lastUserDismissedSplit: { pluginId: string; at: number } | null;
  /** Runtime status pill pushed by split-pane plugins via ctx.get("splitPane").setHeaderBadge(). */
  splitPluginBadges: Record<string, SplitPluginBadge | null>;

  setOpenDockPopoverId: (id: string | null) => void;
  setDockVisible: (pluginId: string, visible: boolean) => void;
  setHeaderVisible: (pluginId: string, visible: boolean) => void;
  setBubbleEnabled: (pluginId: string, enabled: boolean) => void;
  setBubblePos: (pluginId: string, pos: BubblePos) => void;
  saveWindowRect: (pluginId: string, patch: Partial<PersistedWindowRect>) => void;
  pinWidgetInThread: (threadKey: string, pluginId: string) => void;
  unpinWidgetInThread: (threadKey: string, pluginId: string) => void;
  togglePinInThread: (threadKey: string, pluginId: string) => boolean;
  setSerialDecode: (patch: Partial<SerialDecodePref>) => void;
  setLiveDockSummary: (
    pluginId: string,
    summary: { connected: boolean; label: string; rate?: number; online: boolean }
  ) => void;
  setWorkbenchBadge: (pluginId: string, badge: string | number | null) => void;
  openPluginSplitPane: (pluginId: string, params?: Record<string, unknown> | null) => void;
  closePluginSplitPane: (byUser?: boolean) => void;
  wasPluginSplitDismissedRecently: (pluginId: string, windowMs?: number) => boolean;
  togglePluginSplitPane: (pluginId: string, params?: Record<string, unknown> | null) => void;
  setSplitPluginBadge: (pluginId: string, badge: SplitPluginBadge | null) => void;
}

function persistSnapshot(s: PluginUiState) {
  savePrefs({
    dockVisible: s.dockVisible,
    headerVisible: s.headerVisible,
    bubbleEnabled: s.bubbleEnabled,
    bubblePos: s.bubblePos,
    windowRects: s.windowRects,
    pinnedInThread: s.pinnedInThread,
    serialDecode: s.serialDecode,
  });
}

export const usePluginUiStore = create<PluginUiState>((set, get) => ({
  ...INITIAL,
  openDockPopoverId: null,
  liveDockSummaries: {},
  workbenchBadges: {},
  activeSplitPluginId: null,
  splitPluginLaunchParams: null,
  lastUserDismissedSplit: null,
  splitPluginBadges: {},

  setOpenDockPopoverId: (openDockPopoverId) => set({ openDockPopoverId }),

  setDockVisible: (pluginId, visible) => {
    set((s) => {
      const next = { ...s, dockVisible: { ...s.dockVisible, [pluginId]: visible } };
      persistSnapshot(next);
      return { dockVisible: next.dockVisible };
    });
  },

  setHeaderVisible: (pluginId, visible) => {
    set((s) => {
      const next = { ...s, headerVisible: { ...s.headerVisible, [pluginId]: visible } };
      persistSnapshot(next);
      return { headerVisible: next.headerVisible };
    });
  },

  setBubbleEnabled: (pluginId, enabled) => {
    set((s) => {
      const next = { ...s, bubbleEnabled: { ...s.bubbleEnabled, [pluginId]: enabled } };
      persistSnapshot(next);
      return { bubbleEnabled: next.bubbleEnabled };
    });
  },

  setBubblePos: (pluginId, pos) => {
    const clamped = {
      fx: Math.min(1, Math.max(0, pos.fx)),
      fy: Math.min(1, Math.max(0, pos.fy)),
    };
    set((s) => {
      const next = { ...s, bubblePos: { ...s.bubblePos, [pluginId]: clamped } };
      persistSnapshot(next);
      return { bubblePos: next.bubblePos };
    });
  },

  saveWindowRect: (pluginId, patch) => {
    set((s) => {
      const prev = s.windowRects[pluginId] || { x: 160, y: 90, w: 900, h: 600 };
      const merged: PersistedWindowRect = { ...prev, ...patch };
      const next = { ...s, windowRects: { ...s.windowRects, [pluginId]: merged } };
      persistSnapshot(next);
      return { windowRects: next.windowRects };
    });
  },

  pinWidgetInThread: (threadKey, pluginId) => {
    set((s) => {
      const cur = s.pinnedInThread[threadKey] || [];
      if (cur.includes(pluginId)) return s;
      const nextMap = { ...s.pinnedInThread, [threadKey]: [...cur, pluginId] };
      const next = { ...s, pinnedInThread: nextMap };
      persistSnapshot(next);
      return { pinnedInThread: nextMap };
    });
  },

  unpinWidgetInThread: (threadKey, pluginId) => {
    set((s) => {
      const cur = s.pinnedInThread[threadKey] || [];
      if (!cur.includes(pluginId)) return s;
      const nextList = cur.filter((id) => id !== pluginId);
      const nextMap = { ...s.pinnedInThread, [threadKey]: nextList };
      const next = { ...s, pinnedInThread: nextMap };
      persistSnapshot(next);
      return { pinnedInThread: nextMap };
    });
  },

  togglePinInThread: (threadKey, pluginId) => {
    const cur = get().pinnedInThread[threadKey] || [];
    if (cur.includes(pluginId)) {
      get().unpinWidgetInThread(threadKey, pluginId);
      return false;
    }
    get().pinWidgetInThread(threadKey, pluginId);
    return true;
  },

  setSerialDecode: (patch) => {
    set((s) => {
      const serialDecode = { ...s.serialDecode, ...patch };
      const next = { ...s, serialDecode };
      persistSnapshot(next);
      return { serialDecode };
    });
  },

  setLiveDockSummary: (pluginId, summary) => {
    set((s) => {
      const prev = s.liveDockSummaries[pluginId];
      if (
        prev &&
        prev.connected === summary.connected &&
        prev.label === summary.label &&
        prev.rate === summary.rate &&
        prev.online === summary.online
      ) {
        return s;
      }
      return {
        liveDockSummaries: {
          ...s.liveDockSummaries,
          [pluginId]: summary,
        },
      };
    });
  },

  setWorkbenchBadge: (pluginId, badge) => {
    set((s) => {
      const normalized = badge === "" || badge === undefined ? null : badge;
      if (s.workbenchBadges[pluginId] === normalized) return s;
      return {
        workbenchBadges: {
          ...s.workbenchBadges,
          [pluginId]: normalized,
        },
      };
    });
  },

  openPluginSplitPane: (pluginId, params) => {
    const cleanId = (pluginId || "").trim();
    if (!cleanId) return;
    set({
      activeSplitPluginId: cleanId,
      splitPluginLaunchParams: params ?? null,
      lastUserDismissedSplit: null,
    });
  },

  closePluginSplitPane: (byUser = false) => {
    set((s) => {
      if (s.activeSplitPluginId === null && s.splitPluginLaunchParams === null) return s;
      const nextDismissed =
        byUser && s.activeSplitPluginId
          ? { pluginId: s.activeSplitPluginId, at: Date.now() }
          : s.lastUserDismissedSplit;
      return {
        activeSplitPluginId: null,
        splitPluginLaunchParams: null,
        lastUserDismissedSplit: nextDismissed,
      };
    });
  },

  wasPluginSplitDismissedRecently: (pluginId, windowMs = 15_000) => {
    const d = get().lastUserDismissedSplit;
    if (!d || d.pluginId !== pluginId) return false;
    return Date.now() - d.at < windowMs;
  },

  togglePluginSplitPane: (pluginId, params) => {
    const cleanId = (pluginId || "").trim();
    if (!cleanId) return;
    if (get().activeSplitPluginId === cleanId) {
      get().closePluginSplitPane();
    } else {
      get().openPluginSplitPane(cleanId, params);
    }
  },

  setSplitPluginBadge: (pluginId, badge) => {
    set((s) => {
      const text = badge?.text?.trim() || "";
      const normalized: SplitPluginBadge | null = text
        ? { text, tone: badge?.tone || "muted" }
        : null;
      const prev = s.splitPluginBadges[pluginId] ?? null;
      if (
        (prev === null && normalized === null) ||
        (prev !== null &&
          normalized !== null &&
          prev.text === normalized.text &&
          prev.tone === normalized.tone)
      ) {
        return s;
      }
      return {
        splitPluginBadges: {
          ...s.splitPluginBadges,
          [pluginId]: normalized,
        },
      };
    });
  },
}));

export interface EmbeddedBrowserHostEventPayload {
  kind?: string;
  reveal?: boolean;
  force?: boolean;
  reason?: string;
  tab_id?: string | null;
  url?: string | null;
  plugin_id?: string | null;
  status?: {
    active_tab_id?: string | null;
    tabs?: Array<{ tab_id?: string; url?: string }>;
  } | null;
}

export function matchesPluginUrlPatterns(
  url?: string | null,
  patterns?: string[] | null
): boolean {
  const raw = (url || "").trim();
  if (!raw || !Array.isArray(patterns) || patterns.length === 0) return false;
  let parsed: URL | null = null;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const hostPath = `${host}${parsed.pathname.toLowerCase()}`;
  for (const pat of patterns) {
    const clean = String(pat || "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/+$/, "");
    if (!clean) continue;
    if (clean.includes("/")) {
      if (hostPath === clean || hostPath.startsWith(`${clean}/`) || hostPath.startsWith(`${clean}?`) || hostPath.startsWith(clean)) {
        return true;
      }
    } else if (host === clean || host.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

function resolveEmbeddedEventUrl(
  payload?: EmbeddedBrowserHostEventPayload | null
): string | null {
  const direct = (payload?.url || "").trim();
  if (direct) return direct;
  const tabs = payload?.status?.tabs;
  if (!Array.isArray(tabs) || tabs.length === 0) return null;
  const targetTid = (payload?.tab_id || payload?.status?.active_tab_id || "").trim();
  if (targetTid) {
    const hit = tabs.find((t) => t?.tab_id === targetTid && (t.url || "").trim());
    if (hit?.url) return hit.url.trim();
  }
  return null;
}

export function findEmbeddedBrowserPlugin(
  plugins?: PluginInfo[] | null,
  preferredPluginId?: string | null,
  targetPluginId?: string | null,
  targetUrl?: string | null
): PluginInfo | null {
  if (!Array.isArray(plugins)) return null;
  const eligible = plugins.filter(
    (p) =>
      Boolean(p.enabled) &&
      Boolean(p.has_embedded_webview) &&
      resolveSplitPaneEnabled(p)
  );
  if (eligible.length === 0) return null;
  // 1. Explicit caller-requested plugin_id takes highest priority
  const explicit = (targetPluginId || "").trim();
  if (explicit) {
    const explicitMatch = eligible.find((p) => (p.tool_id || p.id) === explicit);
    if (explicitMatch) return explicitMatch;
  }
  // 2. Declarative `ui.url_patterns` route (zero hardcoded plugin IDs/domains)
  if (targetUrl) {
    const urlMatch = eligible.find((p) =>
      matchesPluginUrlPatterns(targetUrl, p.ui?.url_patterns)
    );
    if (urlMatch) return urlMatch;
  }
  // 3. Keep currently mounted embedded-webview plugin if active
  const pref = (preferredPluginId || "").trim();
  if (pref) {
    const activeMatch = eligible.find((p) => (p.tool_id || p.id) === pref);
    if (activeMatch) return activeMatch;
  }
  // 4. Default generic browser fallback
  return (
    eligible.find((p) => (p.tool_id || p.id) === "ego-browser") ??
    eligible[0]
  );
}

export interface EmbeddedBrowserEventDeps {
  plugins?: PluginInfo[] | null;
  activeTab: string;
  setActiveTab: (tab: "threads") => void;
  activeSplitPluginId: string | null;
  openPluginSplitPane: (pluginId: string, params?: Record<string, unknown> | null) => void;
  closePluginSplitPane: (byUser?: boolean) => void;
  wasDismissedRecently: (pluginId: string) => boolean;
}

export function applyEmbeddedBrowserHostEvent(
  payload: EmbeddedBrowserHostEventPayload | null | undefined,
  deps: EmbeddedBrowserEventDeps
): "revealed" | "hidden" | "ignored" {
  const kind = payload?.kind;
  if (kind !== "ai_reveal" && kind !== "ai_hide") return "ignored";
  const eventUrl = resolveEmbeddedEventUrl(payload);
  const plugin = findEmbeddedBrowserPlugin(
    deps.plugins,
    deps.activeSplitPluginId,
    payload?.plugin_id,
    eventUrl
  );
  if (!plugin) return "ignored";
  const pid = plugin.tool_id || plugin.id || "";
  if (!pid) return "ignored";

  if (kind === "ai_hide") {
    if (deps.activeSplitPluginId === pid) {
      deps.closePluginSplitPane(false);
      return "hidden";
    }
    return "ignored";
  }

  const force = Boolean(payload?.force);
  if (!force && deps.wasDismissedRecently(pid)) return "ignored";
  if (deps.activeTab !== "threads") {
    if (force) {
      deps.setActiveTab("threads");
    } else {
      return "ignored";
    }
  }
  // If a specialized embedded-webview plugin (declaring url_patterns or non-generic) is
  // already mounted in the split pane, keep it active without clobbering its launch params.
  if (deps.activeSplitPluginId === pid && pid !== "ego-browser") {
    return "revealed";
  }
  deps.openPluginSplitPane(pid, {
    engine: "embedded",
    source: "ai",
    reason: payload?.reason || "ai",
    tabId: payload?.tab_id ?? null,
    ts: Date.now(),
  });
  return "revealed";
}
