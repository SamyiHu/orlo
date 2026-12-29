import { create } from "zustand";
import type { StudioTab } from "./graphStore";

export interface NavHistoryEntry {
  tab: StudioTab;
  threadId: string | null;
  workflowId?: string | null;
}

export interface TitlebarRightPanelState {
  visible: boolean;
  active: boolean;
  badgeCount: number;
  tooltip: string;
}

const MAX_NAV_HISTORY = 50;

export function isSameNavEntry(a: NavHistoryEntry | undefined, b: NavHistoryEntry | undefined): boolean {
  if (!a || !b) return false;
  if (a.tab !== b.tab) return false;
  if (a.tab === "threads") {
    return (a.threadId || null) === (b.threadId || null);
  }
  if (a.tab === "studio") {
    return (a.workflowId || null) === (b.workflowId || null);
  }
  return true;
}

interface NavHistoryState {
  entries: NavHistoryEntry[];
  index: number;
  restoring: boolean;
  rightPanel: TitlebarRightPanelState;

  record: (entry: NavHistoryEntry) => void;
  stepBack: () => NavHistoryEntry | null;
  stepForward: () => NavHistoryEntry | null;
  finishRestore: () => void;
  setRightPanel: (next: Partial<TitlebarRightPanelState>) => void;
  reset: () => void;
}

const DEFAULT_RIGHT_PANEL: TitlebarRightPanelState = {
  visible: true,
  active: false,
  badgeCount: 0,
  tooltip: "",
};

export const useNavHistoryStore = create<NavHistoryState>((set, get) => ({
  entries: [{ tab: "threads", threadId: null, workflowId: null }],
  index: 0,
  restoring: false,
  rightPanel: { ...DEFAULT_RIGHT_PANEL },

  record: (entry) => {
    const state = get();
    if (state.restoring) return;
    const normalized: NavHistoryEntry = {
      tab: entry.tab,
      threadId: entry.tab === "threads" ? entry.threadId || null : null,
      workflowId: entry.tab === "studio" ? entry.workflowId || null : null,
    };
    const current = state.entries[state.index];
    if (isSameNavEntry(current, normalized)) return;

    const sliced = state.entries.slice(0, state.index + 1);
    sliced.push(normalized);
    const trimmed =
      sliced.length > MAX_NAV_HISTORY
        ? sliced.slice(sliced.length - MAX_NAV_HISTORY)
        : sliced;
    set({
      entries: trimmed,
      index: trimmed.length - 1,
    });
  },

  stepBack: () => {
    const state = get();
    if (state.index <= 0) return null;
    const nextIdx = state.index - 1;
    const target = state.entries[nextIdx];
    set({ index: nextIdx, restoring: true });
    return target;
  },

  stepForward: () => {
    const state = get();
    if (state.index >= state.entries.length - 1) return null;
    const nextIdx = state.index + 1;
    const target = state.entries[nextIdx];
    set({ index: nextIdx, restoring: true });
    return target;
  },

  finishRestore: () => {
    if (get().restoring) {
      set({ restoring: false });
    }
  },

  setRightPanel: (next) => {
    set((s) => {
      const merged = { ...s.rightPanel, ...next };
      if (
        merged.visible === s.rightPanel.visible &&
        merged.active === s.rightPanel.active &&
        merged.badgeCount === s.rightPanel.badgeCount &&
        merged.tooltip === s.rightPanel.tooltip
      ) {
        return s;
      }
      return { rightPanel: merged };
    });
  },

  reset: () => {
    set({
      entries: [{ tab: "threads", threadId: null, workflowId: null }],
      index: 0,
      restoring: false,
      rightPanel: { ...DEFAULT_RIGHT_PANEL },
    });
  },
}));
