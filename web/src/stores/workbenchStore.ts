import { create } from "zustand";
import { api, appendAuthToken } from "../api/client";
import type { DelegationItem, ProjectInfo, SupervisorSessionSummary } from "../types";

export type DrawerTab = "diff" | "actions";
export type GuideModalTab = "current" | "all" | "shortcuts";
export const NO_PROJECT_ID = "__none__";

interface PendingThreadDelete {
  thread: SupervisorSessionSummary;
  index: number;
  wasActive: boolean;
  wasPinned: boolean;
  wasArchived: boolean;
  timerId: number;
}

let pendingThreadDelete: PendingThreadDelete | null = null;
let unloadFlushBound = false;

function commitPendingThreadDelete(useKeepalive = false) {
  const pending = pendingThreadDelete;
  if (!pending) return;
  pendingThreadDelete = null;
  if (typeof window !== "undefined") {
    window.clearTimeout(pending.timerId);
  }
  const sid = pending.thread.session_id;
  if (useKeepalive) {
    try {
      const url = appendAuthToken(`/api/threads/${encodeURIComponent(sid)}`);
      void fetch(url, { method: "DELETE", keepalive: true });
    } catch {
      // ignore unload network errors
    }
    return;
  }
  void api.deleteThread(sid).catch(() => {
    void useWorkbenchStore.getState().refreshThreads();
  });
}

function ensureUnloadFlushListener() {
  if (unloadFlushBound || typeof window === "undefined") return;
  unloadFlushBound = true;
  window.addEventListener("beforeunload", () => {
    commitPendingThreadDelete(true);
  });
}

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
  delegations: DelegationItem[];
  pinnedThreadIds: string[];
  archivedThreadIds: string[];
  selectedProjectId: string;
  activeThreadId: string | null;
  activeSubSessionId: string | null;
  loading: boolean;
  sidebarCollapsed: boolean;
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  guideOpen: boolean;
  guideTab: GuideModalTab;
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
  refreshDelegations: () => Promise<void>;
  openSubSession: (parentSessionId: string | null, subSessionId: string) => void;
  closeSubSession: () => void;
  patchThreadStatus: (sessionId: string, status: string, title?: string) => void;
  patchThreadTitle: (sessionId: string, title: string) => void;
  setSelectedProjectId: (id: string) => void;
  selectThread: (sessionId: string | null) => void;
  startNewThreadDraft: (projectId?: string) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  setDrawerTab: (tab: DrawerTab) => void;
  setGuideOpen: (open: boolean, tab?: GuideModalTab) => void;
  setAddProjectOpen: (open: boolean) => void;
  setPreferredProviderId: (pid: string) => void;
  setPreferredPermissionPolicy: (
    policy: "auto_all" | "auto_workspace_edit" | "auto_safe_all" | "auto_wf_read" | "ask_all"
  ) => void;
  setUseWorktreeForNew: (use: boolean) => void;
  renameThread: (sessionId: string, title: string) => Promise<boolean>;
  generateThreadTitle: (sessionId: string) => Promise<string | null>;
  deleteThread: (sessionId: string) => Promise<boolean>;
  softDeleteThread: (sessionId: string, delayMs?: number) => SupervisorSessionSummary | null;
  undoLastThreadDelete: () => SupervisorSessionSummary | null;
  hasPendingThreadDelete: () => boolean;
  togglePinThread: (sessionId: string) => boolean;
  toggleArchiveThread: (sessionId: string) => boolean;
  addProject: (body: {
    path: string;
    name?: string;
    description?: string;
    extra_folders?: string[];
  }) => Promise<ProjectInfo | null>;
  updateProject: (
    projectId: string,
    body: {
      name?: string;
      description?: string;
      path?: string;
      extra_folders?: string[];
      disabled_mcp_servers?: string[];
      disabled_skills?: string[];
      disabled_plugins?: string[];
      rules_note?: string;
    }
  ) => Promise<ProjectInfo | null>;
  deleteProject: (projectId: string) => Promise<boolean>;
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  projects: [],
  threads: [],
  delegations: [],
  pinnedThreadIds: INITIAL_META.pinned,
  archivedThreadIds: INITIAL_META.archived,
  selectedProjectId: "",
  activeThreadId: null,
  activeSubSessionId: null,
  loading: false,
  sidebarCollapsed: false,
  drawerOpen: false,
  drawerTab: "diff",
  guideOpen: false,
  guideTab: "current",
  addProjectOpen: false,
  preferredProviderId: "",
  preferredPermissionPolicy: "auto_safe_all",
  useWorktreeForNew: false,

  refreshAll: async () => {
    set({ loading: true });
    try {
      const [pRes, tRes, dRes] = await Promise.all([
        api.listProjects(),
        api.listThreads("thread"),
        api.listDelegations().catch(() => ({ delegations: [] as DelegationItem[] })),
      ]);
      const projects = pRes.projects || [];
      const hiddenId = pendingThreadDelete?.thread.session_id;
      const threads = (tRes.threads || []).filter((t) => t.session_id !== hiddenId);
      const delegations = Array.isArray(dRes?.delegations) ? dRes.delegations : [];
      const curProj = get().selectedProjectId;
      const validProj =
        curProj === NO_PROJECT_ID
          ? NO_PROJECT_ID
          : projects.some((p) => p.id === curProj)
            ? curProj
            : projects[0]?.id || NO_PROJECT_ID;
      set({ projects, threads, delegations, selectedProjectId: validProj, loading: false });
    } catch {
      set({ loading: false });
    }
  },

  refreshThreads: async () => {
    try {
      const tRes = await api.listThreads("thread");
      const hiddenId = pendingThreadDelete?.thread.session_id;
      const threads = (tRes.threads || []).filter((t) => t.session_id !== hiddenId);
      set({ threads });
    } catch {
      // non-fatal
    }
  },

  refreshDelegations: async () => {
    try {
      const dRes = await api.listDelegations();
      if (Array.isArray(dRes?.delegations)) {
        set({ delegations: dRes.delegations });
      }
    } catch {
      // non-fatal
    }
  },

  openSubSession: (parentSessionId, subSessionId) => {
    const cleanSub = (subSessionId || "").trim();
    if (!cleanSub) return;
    set((s) => {
      const nextParent = parentSessionId || s.activeThreadId;
      const t = nextParent ? s.threads.find((item) => item.session_id === nextParent) : null;
      return {
        activeSubSessionId: cleanSub,
        ...(nextParent ? { activeThreadId: nextParent } : {}),
        ...(t ? { selectedProjectId: t.project_id || NO_PROJECT_ID } : {}),
      };
    });
  },

  closeSubSession: () => set({ activeSubSessionId: null }),

  patchThreadStatus: (sessionId, status, title) => {
    const up = String(status || "").toUpperCase();
    const isLive = up === "RUNNING" || up === "READY" || up === "WAITING_PERMISSION";
    const cleanTitle = typeof title === "string" && title.trim() ? title.trim() : undefined;
    set((s) => {
      let changed = false;
      const next = s.threads.map((t) => {
        if (t.session_id !== sessionId) return t;
        const titleDiff = Boolean(cleanTitle && t.title !== cleanTitle);
        if (t.status === status && Boolean(t.is_live) === isLive && !titleDiff) return t;
        changed = true;
        return { ...t, status, is_live: isLive, ...(cleanTitle ? { title: cleanTitle } : {}) };
      });
      return changed ? { threads: next } : s;
    });
  },

  patchThreadTitle: (sessionId, title) => {
    const clean = title.trim();
    if (!clean) return;
    set((s) => {
      let changed = false;
      const next = s.threads.map((t) => {
        if (t.session_id !== sessionId || t.title === clean) return t;
        changed = true;
        return { ...t, title: clean };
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
      activeSubSessionId: null,
      selectedProjectId: t ? (t.project_id || NO_PROJECT_ID) : s.selectedProjectId,
    }));
  },

  startNewThreadDraft: (projectId) =>
    set((s) => {
      const nextProjectId = projectId !== undefined ? projectId : s.selectedProjectId;
      const targetProj = s.projects.find((p) => p.id === nextProjectId);
      return {
        activeThreadId: null,
        activeSubSessionId: null,
        selectedProjectId: nextProjectId,
        useWorktreeForNew:
          nextProjectId !== NO_PROJECT_ID && Boolean(targetProj?.is_git) && s.useWorktreeForNew,
      };
    }),

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setDrawerTab: (drawerTab) => set({ drawerTab, drawerOpen: true }),
  setGuideOpen: (guideOpen, tab) =>
    set((s) => ({
      guideOpen,
      guideTab: tab ?? (guideOpen ? s.guideTab : "current"),
    })),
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

  generateThreadTitle: async (sessionId) => {
    try {
      const res = await api.generateThreadTitle(sessionId);
      const nextTitle = (res.title || res.session?.title || "").trim();
      if (nextTitle) {
        set((s) => ({
          threads: s.threads.map((t) =>
            t.session_id === sessionId ? { ...t, title: nextTitle } : t
          ),
        }));
        return nextTitle;
      }
      return null;
    } catch {
      return null;
    }
  },

  deleteThread: async (sessionId) => {
    if (pendingThreadDelete?.thread.session_id === sessionId) {
      if (typeof window !== "undefined") {
        window.clearTimeout(pendingThreadDelete.timerId);
      }
      pendingThreadDelete = null;
    }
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

  softDeleteThread: (sessionId, delayMs = 5200) => {
    if (pendingThreadDelete && pendingThreadDelete.thread.session_id !== sessionId) {
      commitPendingThreadDelete(false);
    }
    const state = get();
    const index = state.threads.findIndex((t) => t.session_id === sessionId);
    if (index === -1) return null;
    const thread = state.threads[index];
    const wasActive = state.activeThreadId === sessionId;
    const wasPinned = state.pinnedThreadIds.includes(sessionId);
    const wasArchived = state.archivedThreadIds.includes(sessionId);

    const pinnedThreadIds = state.pinnedThreadIds.filter((id) => id !== sessionId);
    const archivedThreadIds = state.archivedThreadIds.filter((id) => id !== sessionId);
    saveThreadMeta(pinnedThreadIds, archivedThreadIds);
    set({
      threads: state.threads.filter((t) => t.session_id !== sessionId),
      activeThreadId: wasActive ? null : state.activeThreadId,
      pinnedThreadIds,
      archivedThreadIds,
    });

    ensureUnloadFlushListener();
    const timerId = window.setTimeout(() => {
      commitPendingThreadDelete(false);
    }, delayMs);
    pendingThreadDelete = {
      thread,
      index,
      wasActive,
      wasPinned,
      wasArchived,
      timerId,
    };
    return thread;
  },

  undoLastThreadDelete: () => {
    const pending = pendingThreadDelete;
    if (!pending) return null;
    pendingThreadDelete = null;
    if (typeof window !== "undefined") {
      window.clearTimeout(pending.timerId);
    }
    const sid = pending.thread.session_id;
    set((s) => {
      const exists = s.threads.some((t) => t.session_id === sid);
      const nextThreads = exists ? s.threads : [...s.threads];
      if (!exists) {
        const insertAt = Math.min(Math.max(0, pending.index), nextThreads.length);
        nextThreads.splice(insertAt, 0, pending.thread);
      }
      const pinnedThreadIds =
        pending.wasPinned && !s.pinnedThreadIds.includes(sid)
          ? [sid, ...s.pinnedThreadIds]
          : s.pinnedThreadIds;
      const archivedThreadIds =
        pending.wasArchived && !s.archivedThreadIds.includes(sid)
          ? [sid, ...s.archivedThreadIds]
          : s.archivedThreadIds;
      saveThreadMeta(pinnedThreadIds, archivedThreadIds);
      return {
        threads: nextThreads,
        pinnedThreadIds,
        archivedThreadIds,
        activeThreadId: pending.wasActive ? sid : s.activeThreadId,
      };
    });
    return pending.thread;
  },

  hasPendingThreadDelete: () => Boolean(pendingThreadDelete),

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

  updateProject: async (projectId, body) => {
    try {
      const res = await api.updateProject(projectId, body);
      if (res.project) {
        set((s) => ({
          projects: s.projects.map((p) => (p.id === projectId ? res.project : p)),
        }));
      }
      return res.project || null;
    } catch {
      return null;
    }
  },

  deleteProject: async (projectId) => {
    try {
      await api.deleteProject(projectId);
      set((s) => {
        const nextProjects = s.projects.filter((p) => p.id !== projectId);
        const nextSelected =
          s.selectedProjectId === projectId
            ? nextProjects[0]?.id || NO_PROJECT_ID
            : s.selectedProjectId;
        return { projects: nextProjects, selectedProjectId: nextSelected };
      });
      return true;
    } catch {
      return false;
    }
  },
}));
