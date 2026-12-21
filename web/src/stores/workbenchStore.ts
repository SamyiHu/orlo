import { create } from "zustand";
import { api } from "../api/client";
import type { ProjectInfo, SupervisorSessionSummary } from "../types";

export type DrawerTab = "diff" | "actions" | "workflows";
export const NO_PROJECT_ID = "__none__";

const THREAD_META_KEY = "wf_thread_meta_v1";

function loadThreadMeta(): { pinned: string[]; archived: string[] } {
  try {
    const raw = window.localStorage.getItem(THREAD_META_KEY);
    if (!raw) return { pinned: [], archived: [] };
    const parsed = JSON.parse(raw);
    return {
      pinned: Array.isArray(parsed?.pinned) ? parsed.pinned.filter((x: any) => typeof x === "string") : [],
      archived: Array.isArray(parsed?.archived) ? parsed.archived.filter((x: any) => typeof x === "string") : [],
    };
  } catch {
    return { pinned: [], archived: [] };
  }
}

function saveThreadMeta(pinned: string[], archived: string[]) {
  try {
    window.localStorage.setItem(THREAD_META_KEY, JSON.stringify({ pinned, archived }));
  } catch {
    // ignore
  }
}

const INITIAL_META = typeof window !== "undefined" ? loadThreadMeta() : { pinned: [], archived: [] };

interface WorkbenchState {
  projects: ProjectInfo[];
  threads: SupervisorSessionSummary[];
  pinnedThreadIds: string[];
  archivedThreadIds: string[];
  selectedProjectId: string;
  activeThreadId: string | null;
  loading: boolean;
  sidebarCollapsed: boolean;
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  guideOpen: boolean;
  addProjectOpen: boolean;
  preferredProviderId: string;
  preferredPermissionPolicy:
    | "auto_all"
    | "auto_workspace_edit"
    | "auto_safe_all"
    | "auto_wf_read"
    | "ask_all";
  useWorktreeForNew: boolean;

  refreshAll: () => Promise<void>;
  refreshThreads: () => Promise<void>;
  patchThreadStatus: (sessionId: string, status: string) => void;
  setSelectedProjectId: (id: string) => void;
  selectThread: (sessionId: string | null) => void;
  startNewThreadDraft: (projectId?: string) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  setDrawerTab: (tab: DrawerTab) => void;
  setGuideOpen: (open: boolean) => void;
  setAddProjectOpen: (open: boolean) => void;
  setPreferredProviderId: (pid: string) => void;
  setPreferredPermissionPolicy: (
    policy: "auto_all" | "auto_workspace_edit" | "auto_safe_all" | "auto_wf_read" | "ask_all"
  ) => void;
  setUseWorktreeForNew: (use: boolean) => void;
  renameThread: (sessionId: string, title: string) => Promise<boolean>;
  deleteThread: (sessionId: string) => Promise<boolean>;
  togglePinThread: (sessionId: string) => boolean;
  toggleArchiveThread: (sessionId: string) => boolean;
  addProject: (body: { path: string; name?: string; description?: string }) => Promise<ProjectInfo | null>;
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  projects: [],
  threads: [],
  pinnedThreadIds: INITIAL_META.pinned,
  archivedThreadIds: INITIAL_META.archived,
  selectedProjectId: "",
  activeThreadId: null,
  loading: false,
  sidebarCollapsed: false,
  drawerOpen: false,
  drawerTab: "diff",
  guideOpen: false,
  addProjectOpen: false,
  preferredProviderId: "",
  preferredPermissionPolicy: "auto_safe_all",
  useWorktreeForNew: false,

  refreshAll: async () => {
    set({ loading: true });
    try {
      const [pRes, tRes] = await Promise.all([api.listProjects(), api.listThreads("thread")]);
      const projects = pRes.projects || [];
      const threads = tRes.threads || [];
      const curProj = get().selectedProjectId;
      const validProj =
        curProj === NO_PROJECT_ID
          ? NO_PROJECT_ID
          : projects.some((p) => p.id === curProj)
            ? curProj
            : projects[0]?.id || NO_PROJECT_ID;
      set({ projects, threads, selectedProjectId: validProj, loading: false });
    } catch {
      set({ loading: false });
    }
  },

  refreshThreads: async () => {
    try {
      const tRes = await api.listThreads("thread");
      set({ threads: tRes.threads || [] });
    } catch {
      // non-fatal
    }
  },

  patchThreadStatus: (sessionId, status) => {
    const up = String(status || "").toUpperCase();
    const isLive = up === "RUNNING" || up === "READY" || up === "WAITING_PERMISSION";
    set((s) => {
      let changed = false;
      const next = s.threads.map((t) => {
        if (t.session_id !== sessionId) return t;
        if (t.status === status && Boolean(t.is_live) === isLive) return t;
        changed = true;
        return { ...t, status, is_live: isLive };
      });
      return changed ? { threads: next } : s;
    });
  },

  setSelectedProjectId: (selectedProjectId) =>
    set((s) => {
      const targetProj = s.projects.find((p) => p.id === selectedProjectId);
      const keepWorktree =
        selectedProjectId !== NO_PROJECT_ID && Boolean(targetProj?.is_git) && s.useWorktreeForNew;
      return { selectedProjectId, useWorktreeForNew: keepWorktree };
    }),

  selectThread: (sessionId) => {
    const t = sessionId ? get().threads.find((item) => item.session_id === sessionId) : null;
    set((s) => ({
      activeThreadId: sessionId,
      selectedProjectId: t ? (t.project_id || NO_PROJECT_ID) : s.selectedProjectId,
    }));
  },

  startNewThreadDraft: (projectId) =>
    set((s) => {
      const nextProjectId = projectId !== undefined ? projectId : s.selectedProjectId;
      const targetProj = s.projects.find((p) => p.id === nextProjectId);
      return {
        activeThreadId: null,
        selectedProjectId: nextProjectId,
        useWorktreeForNew:
          nextProjectId !== NO_PROJECT_ID && Boolean(targetProj?.is_git) && s.useWorktreeForNew,
      };
    }),

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setDrawerTab: (drawerTab) => set({ drawerTab, drawerOpen: true }),
  setGuideOpen: (guideOpen) => set({ guideOpen }),
  setAddProjectOpen: (addProjectOpen) => set({ addProjectOpen }),
  setPreferredProviderId: (preferredProviderId) => set({ preferredProviderId }),
  setPreferredPermissionPolicy: (preferredPermissionPolicy) => set({ preferredPermissionPolicy }),
  setUseWorktreeForNew: (useWorktreeForNew) => set({ useWorktreeForNew }),

  renameThread: async (sessionId, title) => {
    try {
      const res = await api.renameThread(sessionId, title);
      set((s) => ({
        threads: s.threads.map((t) =>
          t.session_id === sessionId ? { ...t, title: res.session?.title || title } : t
        ),
      }));
      return true;
    } catch {
      return false;
    }
  },

  deleteThread: async (sessionId) => {
    try {
      await api.deleteThread(sessionId);
      set((s) => {
        const pinnedThreadIds = s.pinnedThreadIds.filter((id) => id !== sessionId);
        const archivedThreadIds = s.archivedThreadIds.filter((id) => id !== sessionId);
        saveThreadMeta(pinnedThreadIds, archivedThreadIds);
        return {
          threads: s.threads.filter((t) => t.session_id !== sessionId),
          activeThreadId: s.activeThreadId === sessionId ? null : s.activeThreadId,
          pinnedThreadIds,
          archivedThreadIds,
        };
      });
      return true;
    } catch {
      return false;
    }
  },

  togglePinThread: (sessionId) => {
    const cur = get();
    const willPin = !cur.pinnedThreadIds.includes(sessionId);
    const pinnedThreadIds = willPin
      ? [sessionId, ...cur.pinnedThreadIds]
      : cur.pinnedThreadIds.filter((id) => id !== sessionId);
    const archivedThreadIds = willPin
      ? cur.archivedThreadIds.filter((id) => id !== sessionId)
      : cur.archivedThreadIds;
    saveThreadMeta(pinnedThreadIds, archivedThreadIds);
    set({ pinnedThreadIds, archivedThreadIds });
    return willPin;
  },

  toggleArchiveThread: (sessionId) => {
    const cur = get();
    const willArchive = !cur.archivedThreadIds.includes(sessionId);
    const archivedThreadIds = willArchive
      ? [sessionId, ...cur.archivedThreadIds]
      : cur.archivedThreadIds.filter((id) => id !== sessionId);
    const pinnedThreadIds = willArchive
      ? cur.pinnedThreadIds.filter((id) => id !== sessionId)
      : cur.pinnedThreadIds;
    saveThreadMeta(pinnedThreadIds, archivedThreadIds);
    set((s) => ({
      pinnedThreadIds,
      archivedThreadIds,
      activeThreadId: willArchive && s.activeThreadId === sessionId ? null : s.activeThreadId,
    }));
    return willArchive;
  },

  addProject: async (body) => {
    try {
      const res = await api.addProject(body);
      await get().refreshAll();
      if (res.project?.id) {
        set({ selectedProjectId: res.project.id });
      }
      return res.project || null;
    } catch {
      return null;
    }
  },
}));
