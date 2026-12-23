import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { CopilotMessage } from "../types";
import type { ContextChip } from "../components/AgentComposer";

/**
 * Durable Studio Copilot thread state.
 *
 * This state must live outside <CopilotPanel /> because RightDock unmounts that
 * component when the user switches to the NodeInspector tab (or switches
 * Studio/Run mode, main tabs, or reloads the page). Component-local useState
 * loses sessionId + messages in all those cases.
 */
export interface CopilotThreadState {
  providerId: string;
  sessionId: string;
  messages: CopilotMessage[];
  appliedSet: Record<number, boolean>;
  openThoughts: Record<number, boolean>;
  autoApply: boolean;
  draftText: string;
  draftChips: ContextChip[];
}

export const EMPTY_COPILOT_THREAD: CopilotThreadState = {
  providerId: "",
  sessionId: "",
  messages: [],
  appliedSet: {},
  openThoughts: {},
  autoApply: false,
  draftText: "",
  draftChips: [],
};

type ThreadPatch =
  | Partial<CopilotThreadState>
  | ((prev: CopilotThreadState) => Partial<CopilotThreadState>);

interface CopilotStoreState {
  threads: Record<string, CopilotThreadState>;
  ensureThread: (graphId: string) => void;
  patchThread: (graphId: string, patch: ThreadPatch) => void;
  resetThread: (graphId: string) => void;
}

export const useCopilotStore = create<CopilotStoreState>()(
  persist(
    (set) => ({
      threads: {},
      ensureThread: (graphId) =>
        set((state) => {
          if (state.threads[graphId]) return state;
          return { threads: { ...state.threads, [graphId]: { ...EMPTY_COPILOT_THREAD } } };
        }),
      patchThread: (graphId, patch) =>
        set((state) => {
          const prev = state.threads[graphId] || { ...EMPTY_COPILOT_THREAD };
          const delta = typeof patch === "function" ? patch(prev) : patch;
          return { threads: { ...state.threads, [graphId]: { ...prev, ...delta } } };
        }),
      resetThread: (graphId) =>
        set((state) => ({
          threads: { ...state.threads, [graphId]: { ...EMPTY_COPILOT_THREAD } },
        })),
    }),
    {
      name: "wf_studio_copilot_threads_v1",
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({ threads: state.threads }),
    }
  )
);
