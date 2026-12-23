/**
 * Bridge for Rust-native Tauri v2 backend commands.
 * Transparently falls back to `null` in pure browser mode so HTTP API fallback works seamlessly.
 */
import { perfMonitor } from "./perfMonitor";

export interface RustMemoryTrimReport {
  host_before_mb: number;
  host_after_mb: number;
  sidecar_before_mb: number | null;
  sidecar_after_mb: number | null;
  trimmed: boolean;
}

export interface RustNativePerfStats {
  host_pid: number;
  host_rss_mb: number;
  host_private_mb?: number;
  sidecar_pid: number | null;
  sidecar_rss_mb: number | null;
  storage: {
    runs_bytes: number;
    logs_bytes: number;
    memory_bytes: number;
    total_bytes: number;
  };
  engine: string;
}

export interface RustCleanupReport {
  days: number;
  removed_items: number;
  freed_bytes: number;
  engine: string;
}

function getTauriInvoke(): ((cmd: string, args?: Record<string, unknown>) => Promise<any>) | null {
  if (typeof window === "undefined") return null;
  const g = window as any;
  const inv = g.__TAURI_INTERNALS__?.invoke || g.__TAURI__?.core?.invoke;
  return typeof inv === "function" ? inv : null;
}

export function isTauriDesktop(): boolean {
  return getTauriInvoke() !== null;
}

async function timedInvoke<T>(cmd: string, args?: Record<string, unknown>, trackPerf = true): Promise<T | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    const res = (await invoke(cmd, args)) as T;
    if (trackPerf) {
      const dur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      perfMonitor.recordApi("IPC", `rust://${cmd}`, 200, dur, true);
    }
    return res;
  } catch {
    return null;
  }
}

export async function invokeRustTrimMemory(): Promise<RustMemoryTrimReport | null> {
  return timedInvoke<RustMemoryTrimReport>("trim_memory", undefined, false);
}

export async function invokeRustPerfStats(): Promise<RustNativePerfStats | null> {
  return timedInvoke<RustNativePerfStats>("native_perf_stats", undefined, false);
}

export async function invokeRustStorageCleanup(days = 14): Promise<RustCleanupReport | null> {
  return timedInvoke<RustCleanupReport>("native_storage_cleanup", { days }, true);
}

export async function invokeRustListProjects<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_list_projects", undefined, true);
}

export async function invokeRustListThreads<T = any>(scopeKind = "thread"): Promise<T | null> {
  return timedInvoke<T>("native_list_threads", { scopeKind }, true);
}

export async function invokeRustListRunSummaries<T = any>(limit = 40): Promise<T | null> {
  return timedInvoke<T>("native_list_run_summaries", { limit }, true);
}

export async function invokeRustListMemories<T = any>(params?: {
  scope?: string;
  project_id?: string;
  kind?: string;
  include_invalidated?: boolean;
  limit?: number;
}): Promise<T | null> {
  return timedInvoke<T>(
    "native_list_memories",
    {
      scope: params?.scope || null,
      projectId: params?.project_id || null,
      kind: params?.kind || null,
      includeInvalidated: Boolean(params?.include_invalidated),
      limit: params?.limit ?? 120,
    },
    true
  );
}

export async function invokeRustListProposals<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_list_proposals", undefined, true);
}

export async function invokeRustRenameThread<T = any>(sessionId: string, title: string): Promise<T | null> {
  return timedInvoke<T>("native_rename_thread", { sessionId, title }, true);
}

export async function invokeRustDeleteThread<T = any>(sessionId: string): Promise<T | null> {
  return timedInvoke<T>("native_delete_thread", { sessionId }, true);
}

export async function invokeRustDeleteMemory<T = any>(memoryId: string): Promise<T | null> {
  return timedInvoke<T>("native_delete_memory", { memoryId }, true);
}

export async function invokeRustCreateMemory<T = any>(body: {
  title: string;
  content: string;
  scope?: string;
  project_id?: string | null;
  kind?: string;
  tags?: string[];
  importance?: number;
  supersede_id?: string | null;
}): Promise<T | null> {
  return timedInvoke<T>(
    "native_create_memory",
    {
      title: body.title,
      content: body.content,
      scope: body.scope ?? null,
      projectId: body.project_id ?? null,
      kind: body.kind ?? null,
      tags: body.tags ?? null,
      importance: body.importance ?? null,
      supersedeId: body.supersede_id ?? null,
    },
    true
  );
}

export async function invokeRustUpdateMemory<T = any>(
  memoryId: string,
  body: {
    title?: string;
    content?: string;
    scope?: string;
    project_id?: string | null;
    kind?: string;
    tags?: string[];
    importance?: number;
  }
): Promise<T | null> {
  return timedInvoke<T>(
    "native_update_memory",
    {
      memoryId,
      title: body.title ?? null,
      content: body.content ?? null,
      scope: body.scope ?? null,
      projectId: body.project_id ?? null,
      kind: body.kind ?? null,
      tags: body.tags ?? null,
      importance: body.importance ?? null,
    },
    true
  );
}

export async function invokeRustInvalidateMemory<T = any>(memoryId: string): Promise<T | null> {
  return timedInvoke<T>("native_invalidate_memory", { memoryId }, true);
}

export async function invokeRustRestoreMemory<T = any>(memoryId: string): Promise<T | null> {
  return timedInvoke<T>("native_restore_memory", { memoryId }, true);
}

export async function invokeRustExtractSessionMemory<T = any>(sessionId: string): Promise<T | null> {
  return timedInvoke<T>("native_extract_session_memory", { sessionId }, true);
}

export async function invokeRustTestAcpProvider<T = any>(providerId: string): Promise<T | null> {
  return timedInvoke<T>("native_test_acp_provider", { providerId }, true);
}

export async function invokeRustListGraphs<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_list_graphs", undefined, true);
}

export async function invokeRustListBots<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_list_bots", undefined, true);
}

export async function invokeRustOrchestratorCatalog<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_get_orchestrator_catalog", undefined, true);
}

export async function invokeRustClearLogs<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_clear_logs", undefined, true);
}

export async function invokeRustOverview<T = any>(): Promise<T | null> {
  return timedInvoke<T>("native_get_overview", undefined, true);
}
