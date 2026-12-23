import { create } from "zustand";
import type { PluginInfo } from "../types";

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

export function resolveDockVisible(
  p: PluginInfo,
  overrides: Record<string, boolean>
): boolean {
  const id = p.tool_id || p.id || "";
  if (typeof overrides[id] === "boolean") return overrides[id];
  if (!p.enabled) return false;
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
  if (typeof overrides[id] === "boolean") return overrides[id];
  if (!p.enabled) return false;
  return p.ui?.bubble_enabled === true;
}

export function matchPluginForToolName(
  toolName: string,
  plugins: PluginInfo[]
): PluginInfo | null {
  const low = (toolName || "").toLowerCase();
  if (!low) return null;
  for (const p of plugins) {
    if (!isPluginUiCapable(p)) continue;
    const prefixes = p.ui?.tool_prefixes || [];
    for (const pre of prefixes) {
      if (pre && low.includes(pre.toLowerCase())) return p;
    }
    const id = (p.tool_id || p.id || "").toLowerCase();
    if (id === "serialkit" && (low.includes("uart_") || low.includes("serialkit"))) {
      return p;
    }
  }
  return null;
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

  setOpenDockPopoverId: (id: string | null) => void;
  setDockVisible: (pluginId: string, visible: boolean) => void;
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
}

function persistSnapshot(s: PluginUiState) {
  savePrefs({
    dockVisible: s.dockVisible,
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

  setOpenDockPopoverId: (openDockPopoverId) => set({ openDockPopoverId }),

  setDockVisible: (pluginId, visible) => {
    set((s) => {
      const next = { ...s, dockVisible: { ...s.dockVisible, [pluginId]: visible } };
      persistSnapshot(next);
      return { dockVisible: next.dockVisible };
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
}));
