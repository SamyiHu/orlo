import type { ResolvedLocale } from "../i18n/types";
import type { SupervisorSessionSummary } from "../types";

export const PROJECT_VISIBLE_THREAD_CAP = 4;
export const RECENT_VISIBLE_THREAD_CAP = 12;

export type SidebarSortOrder = "updated" | "title" | "created";
export type SidebarProjectCap = 4 | 8 | 0;

export interface ResolveProjectCollapsedParams {
  projectId: string;
  totalProjects: number;
  explicitState: Record<string, boolean>;
  selectedProjectId?: string | null;
  activeThreadProjectId?: string | null;
  hasRunningOrWarn: boolean;
  hasFilterQuery: boolean;
}

export function resolveProjectCollapsed(
  params: ResolveProjectCollapsedParams
): boolean {
  if (params.hasFilterQuery) return false;
  if (Object.prototype.hasOwnProperty.call(params.explicitState, params.projectId)) {
    return Boolean(params.explicitState[params.projectId]);
  }
  if (params.totalProjects <= 2) return false;
  if (
    params.projectId === params.selectedProjectId ||
    params.projectId === params.activeThreadProjectId ||
    params.hasRunningOrWarn
  ) {
    return false;
  }
  return true;
}

export interface SliceVisibleThreadsParams {
  expanded: boolean;
  activeThreadId?: string | null;
  isUrgent: (t: SupervisorSessionSummary) => boolean;
  cap?: number;
}

export function sliceVisibleProjectThreads(
  threads: SupervisorSessionSummary[],
  params: SliceVisibleThreadsParams
): { visible: SupervisorSessionSummary[]; hiddenCount: number } {
  const cap = params.cap ?? PROJECT_VISIBLE_THREAD_CAP;
  if (params.expanded || cap <= 0 || threads.length <= cap) {
    return { visible: threads, hiddenCount: 0 };
  }
  const visible: SupervisorSessionSummary[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < threads.length; i += 1) {
    const t = threads[i];
    const mustKeep =
      i < cap ||
      (Boolean(params.activeThreadId) && t.session_id === params.activeThreadId) ||
      params.isUrgent(t);
    if (mustKeep && !seen.has(t.session_id)) {
      seen.add(t.session_id);
      visible.push(t);
    }
  }
  return { visible, hiddenCount: Math.max(0, threads.length - visible.length) };
}

export interface SortSidebarThreadsParams {
  sortOrder: SidebarSortOrder;
  pinnedSet: Set<string>;
  isUrgent: (t: SupervisorSessionSummary) => boolean;
}

export interface SortRecentThreadsParams {
  pinnedSet: Set<string>;
  archivedSet: Set<string>;
  isUrgent: (t: SupervisorSessionSummary) => boolean;
  sortOrder?: SidebarSortOrder;
}

function getThreadTimestampMs(t: SupervisorSessionSummary): number {
  const raw = t.updated_at || t.created_at;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function getThreadCreatedMs(t: SupervisorSessionSummary): number {
  const raw = t.created_at || t.updated_at;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

export function sortSidebarThreads(
  threads: SupervisorSessionSummary[],
  params: SortSidebarThreadsParams
): SupervisorSessionSummary[] {
  return threads.slice().sort((a, b) => {
    const aPinned = Number(params.pinnedSet.has(a.session_id));
    const bPinned = Number(params.pinnedSet.has(b.session_id));
    if (aPinned !== bPinned) return bPinned - aPinned;

    if (params.sortOrder === "title") {
      const cmp = (a.title || "").localeCompare(b.title || "", undefined, {
        numeric: true,
        sensitivity: "base",
      });
      if (cmp !== 0) return cmp;
      return getThreadTimestampMs(b) - getThreadTimestampMs(a);
    }

    if (params.sortOrder === "created") {
      return getThreadCreatedMs(b) - getThreadCreatedMs(a);
    }

    const aUrgent = Number(params.isUrgent(a));
    const bUrgent = Number(params.isUrgent(b));
    if (aUrgent !== bUrgent) return bUrgent - aUrgent;

    return getThreadTimestampMs(b) - getThreadTimestampMs(a);
  });
}

export function sortRecentThreads(
  threads: SupervisorSessionSummary[],
  params: SortRecentThreadsParams
): SupervisorSessionSummary[] {
  return sortSidebarThreads(
    threads.filter((t) => !params.archivedSet.has(t.session_id)),
    {
      sortOrder: params.sortOrder ?? "updated",
      pinnedSet: params.pinnedSet,
      isUrgent: params.isUrgent,
    }
  );
}

export function formatUltraCompactAgo(
  iso?: string,
  locale?: ResolvedLocale,
  nowMs: number = Date.now()
): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return locale === "en-US" ? "now" : "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (days < 60) return `${weeks}w`;
  const months = Math.max(2, Math.floor(days / 30));
  return `${months}mo`;
}

export function matchesSidebarFilter(
  query: string,
  fields: Array<string | null | undefined>
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  for (const field of fields) {
    if (field && field.toLowerCase().includes(q)) return true;
  }
  return false;
}
