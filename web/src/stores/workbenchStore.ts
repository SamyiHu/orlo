import { create } from "zustand";
import { api, appendAuthToken } from "../api/client";
import type { ContextChip } from "../components/AgentComposer";
import type {
  ChatAttachment,
  ComposerContextChipInput,
  DelegationItem,
  ProjectInfo,
  SupervisorSessionSummary,
} from "../types";

export type DrawerTab = "diff" | "actions";
export type GuideModalTab = "current" | "all" | "shortcuts";
export const NO_PROJECT_ID = "__none__";
export const NEW_THREAD_DRAFT_KEY = "__new__";
export const COMPOSER_DRAFTS_STORAGE_KEY = "wf_composer_drafts_v1";
const MAX_PERSISTED_DRAFTS = 64;

export interface ThreadComposerDraft {
  text: string;
  chips: ContextChip[];
  attachments: ChatAttachment[];
}

export const EMPTY_THREAD_DRAFT: ThreadComposerDraft = Object.freeze({
  text: "",
  chips: [],
  attachments: [],
}) as ThreadComposerDraft;

export function resolveDraftKey(
  threadId?: string | null,
  projectId?: string | null
): string {
  const cleanThread = typeof threadId === "string" ? threadId.trim() : "";
  if (cleanThread) return cleanThread;
  const cleanProj = typeof projectId === "string" ? projectId.trim() : "";
  if (cleanProj && cleanProj !== NO_PROJECT_ID) {
    return `${NEW_THREAD_DRAFT_KEY}:proj:${cleanProj}`;
  }
  return NEW_THREAD_DRAFT_KEY;
}

function isEmptyDraft(d: ThreadComposerDraft): boolean {
  return !d.text && d.chips.length === 0 && d.attachments.length === 0;
}

export function sanitizeComposerDraftsForStorage(
  map: Record<string, ThreadComposerDraft>,
  maxEntries = MAX_PERSISTED_DRAFTS
): Record<string, ThreadComposerDraft> {
  const entries = Object.entries(map || {});
  const cleaned: Array<[string, ThreadComposerDraft]> = [];
  for (const [rawKey, rawDraft] of entries) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || !rawDraft || typeof rawDraft !== "object") continue;
    const text = typeof rawDraft.text === "string" ? rawDraft.text : "";
    const chips = Array.isArray(rawDraft.chips)
      ? rawDraft.chips.filter(
          (c): c is ContextChip =>
            Boolean(c && typeof c === "object" && typeof c.id === "string" && typeof c.label === "string")
        )
      : [];
    const attachments: ChatAttachment[] = Array.isArray(rawDraft.attachments)
      ? rawDraft.attachments
          .filter(
            (a): a is ChatAttachment =>
              Boolean(
                a &&
                  typeof a === "object" &&
                  !a.uploading &&
                  (typeof a.url === "string" && a.url.trim()
                    ? true
                    : typeof a.path === "string" && a.path.trim().length > 0)
              )
          )
          .map((a) => {
            const { previewUrl, uploading: _u, ...rest } = a;
            return previewUrl && !previewUrl.startsWith("blob:")
              ? { ...rest, previewUrl }
              : rest;
          })
      : [];
    const draft: ThreadComposerDraft = { text, chips, attachments };
    if (!isEmptyDraft(draft)) {
      cleaned.push([key, draft]);
    }
  }
  const sliced = cleaned.length > maxEntries ? cleaned.slice(-maxEntries) : cleaned;
  const out: Record<string, ThreadComposerDraft> = {};
  for (const [k, v] of sliced) {
    out[k] = v;
  }
  return out;
}

export function loadPersistedComposerDrafts(): Record<string, ThreadComposerDraft> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return sanitizeComposerDraftsForStorage(parsed as Record<string, ThreadComposerDraft>);
  } catch {
    return {};
  }
}

let draftSaveTimer: number | null = null;
let latestPendingDrafts: Record<string, ThreadComposerDraft> | null = null;

function flushPersistedComposerDrafts() {
  if (draftSaveTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  if (!latestPendingDrafts) return;
  const snapshot = latestPendingDrafts;
  latestPendingDrafts = null;
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const sanitized = sanitizeComposerDraftsForStorage(snapshot);
    if (Object.keys(sanitized).length === 0) {
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(sanitized));
    }
  } catch {
    // ignore storage quota errors
  }
}

function schedulePersistComposerDrafts(map: Record<string, ThreadComposerDraft>) {
  latestPendingDrafts = map;
  if (typeof window === "undefined") return;
  ensureUnloadFlushListener();
  if (draftSaveTimer !== null) {
    window.clearTimeout(draftSaveTimer);
  }
  draftSaveTimer = window.setTimeout(() => {
    draftSaveTimer = null;
    flushPersistedComposerDrafts();
  }, 100);
}

function updateComposerDraftMap(
  map: Record<string, ThreadComposerDraft>,
  key: string,
  updater: (cur: ThreadComposerDraft) => ThreadComposerDraft
): Record<string, ThreadComposerDraft> {
  const cur = map[key] || EMPTY_THREAD_DRAFT;
  const next = updater(cur);
  if (isEmptyDraft(next)) {
    if (!(key in map)) return map;
    const copy = { ...map };
    delete copy[key];
    return copy;
  }
  // Move updated key to the end so LRU cap always keeps the most recently edited drafts
  const copy = { ...map };
  delete copy[key];
  copy[key] = next;
  return copy;
}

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
  useWorkbenchStore.getState().pruneThreadDraft(sid);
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
    flushPersistedComposerDrafts();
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

export interface PendingMessageJump {
  sessionId: string;
  seq: number;
  role: "user" | "assistant";
  query: string;
  nonce: number;
}

interface WorkbenchState {
  projects: ProjectInfo[];
  threads: SupervisorSessionSummary[];
  delegations: DelegationItem[];
  pinnedThreadIds: string[];
  archivedThreadIds: string[];
  selectedProjectId: string;
  activeThreadId: string | null;
  activeSubSessionId: string | null;
  pendingMessageJump: PendingMessageJump | null;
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
  composerDrafts: Record<string, ThreadComposerDraft>;
  pendingComposerChips: Array<ComposerContextChipInput & { id: string }>;
  /** Number of mounted composers that drain `pendingComposerChips` (e.g. DailyWorkbench). */
  composerConsumerCount: number;
  registerComposerConsumer: () => () => void;

  setThreadDraftText: (
    threadId: string | null | undefined,
    next: string | ((prev: string) => string)
  ) => void;
  setThreadDraftChips: (
    threadId: string | null | undefined,
    next: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])
  ) => void;
  setThreadDraftAttachments: (
    threadId: string | null | undefined,
    next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[])
  ) => void;
  clearThreadDraft: (threadId: string | null | undefined) => void;
  pruneThreadDraft: (sessionId: string) => void;

  refreshAll: () => Promise<void>;
  enqueueComposerChip: (chip: ComposerContextChipInput) => string;
  drainComposerChips: () => Array<ComposerContextChipInput & { id: string }>;
  refreshThreads: () => Promise<void>;
  refreshDelegations: () => Promise<void>;
  openSubSession: (parentSessionId: string | null, subSessionId: string) => void;
  closeSubSession: () => void;
  patchThreadStatus: (sessionId: string, status: string, title?: string) => void;
  patchThreadTitle: (sessionId: string, title: string) => void;
  setSelectedProjectId: (id: string) => void;
  selectThread: (sessionId: string | null) => void;
  jumpToThreadMessage: (sessionId: string, seq: number, role: "user" | "assistant", query: string) => void;
  clearPendingMessageJump: () => void;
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
  pendingMessageJump: null,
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
  composerDrafts: typeof window !== "undefined" ? loadPersistedComposerDrafts() : {},
  pendingComposerChips: [],
  composerConsumerCount: 0,
  registerComposerConsumer: () => {
    set((s) => ({ composerConsumerCount: s.composerConsumerCount + 1 }));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      set((s) => ({ composerConsumerCount: Math.max(0, s.composerConsumerCount - 1) }));
    };
  },

  setThreadDraftText: (threadId, next) => {
    const key = resolveDraftKey(threadId);
    set((s) => {
      const composerDrafts = updateComposerDraftMap(s.composerDrafts, key, (cur) => ({
        ...cur,
        text: typeof next === "function" ? next(cur.text) : next,
      }));
      schedulePersistComposerDrafts(composerDrafts);
      return { composerDrafts };
    });
  },

  setThreadDraftChips: (threadId, next) => {
    const key = resolveDraftKey(threadId);
    set((s) => {
      const composerDrafts = updateComposerDraftMap(s.composerDrafts, key, (cur) => ({
        ...cur,
        chips: typeof next === "function" ? next(cur.chips) : next,
      }));
      schedulePersistComposerDrafts(composerDrafts);
      return { composerDrafts };
    });
  },

  setThreadDraftAttachments: (threadId, next) => {
    const key = resolveDraftKey(threadId);
    set((s) => {
      const composerDrafts = updateComposerDraftMap(s.composerDrafts, key, (cur) => ({
        ...cur,
        attachments: typeof next === "function" ? next(cur.attachments) : next,
      }));
      schedulePersistComposerDrafts(composerDrafts);
      return { composerDrafts };
    });
  },

  clearThreadDraft: (threadId) => {
    const key = resolveDraftKey(threadId);
    set((s) => {
      if (!(key in s.composerDrafts)) return s;
      const copy = { ...s.composerDrafts };
      delete copy[key];
      schedulePersistComposerDrafts(copy);
      return { composerDrafts: copy };
    });
  },

  pruneThreadDraft: (sessionId) => {
    const key = resolveDraftKey(sessionId);
    if (key === NEW_THREAD_DRAFT_KEY || key.startsWith(`${NEW_THREAD_DRAFT_KEY}:`)) return;
    const subKey = `sub:${key}`;
    set((s) => {
      if (!(key in s.composerDrafts) && !(subKey in s.composerDrafts)) return s;
      const copy = { ...s.composerDrafts };
      delete copy[key];
      delete copy[subKey];
      schedulePersistComposerDrafts(copy);
      return { composerDrafts: copy };
    });
  },

  enqueueComposerChip: (chip) => {
    const kind = chip.kind === "file" || chip.kind === "code" ? chip.kind : "browser";
    const value = (chip.value || "").trim();
    const label = (chip.label || value || "上下文引用").trim();
    const id =
      (chip.id || "").trim() || `${kind}:${value || label}:${Date.now()}`;
    const normalized: ComposerContextChipInput & { id: string } = {
      ...chip,
      id,
      kind,
      label,
      value: value || label,
    };
    set((s) => {
      const exists = s.pendingComposerChips.some((c) => c.id === id);
      return {
        pendingComposerChips: exists
          ? s.pendingComposerChips.map((c) => (c.id === id ? normalized : c))
          : [...s.pendingComposerChips, normalized],
      };
    });
    return id;
  },

  drainComposerChips: () => {
    const cur = get().pendingComposerChips;
    if (cur.length === 0) return [];
    set({ pendingComposerChips: [] });
    return cur;
  },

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

  jumpToThreadMessage: (sessionId, seq, role, query) => {
    const t = get().threads.find((item) => item.session_id === sessionId);
    set((s) => ({
      activeThreadId: sessionId,
      activeSubSessionId: null,
      selectedProjectId: t ? (t.project_id || NO_PROJECT_ID) : s.selectedProjectId,
      pendingMessageJump: {
        sessionId,
        seq,
        role,
        query,
        nonce: Date.now(),
      },
    }));
  },

  clearPendingMessageJump: () => set({ pendingMessageJump: null }),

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
        let composerDrafts = s.composerDrafts;
        const subKey = `sub:${sessionId}`;
        if (sessionId in s.composerDrafts || subKey in s.composerDrafts) {
          composerDrafts = { ...s.composerDrafts };
          delete composerDrafts[sessionId];
          delete composerDrafts[subKey];
          schedulePersistComposerDrafts(composerDrafts);
        }
        return {
          threads: s.threads.filter((t) => t.session_id !== sessionId),
          activeThreadId: s.activeThreadId === sessionId ? null : s.activeThreadId,
          pinnedThreadIds,
          archivedThreadIds,
          composerDrafts,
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
