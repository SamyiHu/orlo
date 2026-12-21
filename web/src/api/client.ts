import type {
  AcpProviderTestResult,
  BotDryRunResult,
  BotInfo,
  BotRunInfo,
  BotTemplateInfo,
  CopilotSessionState,
  InboxItem,
  ProjectInfo,
  FsBrowseResult,
  GraphIR,
  McpServerConfig,
  MemoryItem,
  MemoryKind,
  MemoryScope,
  MemoryStats,
  OrchestratorCatalog,
  OrchestratorProfile,
  OverviewData,
  PluginInfo,
  ProposalRecord,
  RunRecord,
  RunSummary,
  SkillInfo,
  SupervisorSessionDetail,
  SupervisorSessionSummary,
  UsageQuotaGroup,
  UsageQuotaProviderConfig,
  ValidationResult,
  WorkflowMeta,
} from "../types";
import { perfMonitor } from "../utils/perfMonitor";
import {
  invokeRustClearLogs,
  invokeRustCreateMemory,
  invokeRustDeleteMemory,
  invokeRustDeleteThread,
  invokeRustExtractSessionMemory,
  invokeRustInvalidateMemory,
  invokeRustListBots,
  invokeRustListGraphs,
  invokeRustListMemories,
  invokeRustListProjects,
  invokeRustListProposals,
  invokeRustListRunSummaries,
  invokeRustListThreads,
  invokeRustOrchestratorCatalog,
  invokeRustRenameThread,
  invokeRustRestoreMemory,
  invokeRustTestAcpProvider,
  invokeRustUpdateMemory,
} from "../utils/rustBridge";

export interface PerfDiagnosticsPayload {
  pid: number;
  uptime_sec: number;
  started_at: number;
  rss_mb: number;
  threads: number;
  event_loop_lag_ms: number;
  active_acp_sessions: number;
  sse_subscribers: number;
  bots_count: number;
  boot_metrics: {
    env_probe_ms: number;
    create_app_ms: number;
    ready_ms: number;
  };
  storage: {
    runs_bytes: number;
    logs_bytes: number;
    memory_bytes: number;
    total_bytes: number;
  };
}

export class ApiError extends Error {
  status: number;
  code: string;
  detail: string;
  stderrTail: string;
  exitCode: number | null;
  rawBody: string;

  constructor(
    message: string,
    opts?: {
      status?: number;
      code?: string;
      detail?: string;
      stderrTail?: string;
      exitCode?: number | null;
      rawBody?: string;
    }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts?.status ?? 0;
    this.code = opts?.code ?? "api_error";
    this.detail = opts?.detail ?? message;
    this.stderrTail = opts?.stderrTail ?? "";
    this.exitCode = opts?.exitCode ?? null;
    this.rawBody = opts?.rawBody ?? "";
  }
}

interface BackendEndpointInfo {
  base_url: string;
  token: string;
  data_dir?: string;
}

let _backendReadyPromise: Promise<void> | null = null;
let _resolveBackendReady: (() => void) | null = null;

function isLocalTauriHosted(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname || "";
  const proto = window.location.protocol || "";
  return proto === "tauri:" || host === "tauri.localhost" || host.endsWith(".tauri.localhost");
}

function applyBackendEndpoint(ep: BackendEndpointInfo | null | undefined): boolean {
  if (!ep || !ep.base_url) return false;
  (window as any).__ORLO_API_BASE__ = ep.base_url.replace(/\/+$/, "");
  if (ep.token) (window as any).__ORLO_ACCESS_TOKEN__ = ep.token;
  if (_resolveBackendReady) {
    _resolveBackendReady();
    _resolveBackendReady = null;
  }
  return true;
}

if (typeof window !== "undefined") {
  (window as any).__onBackendReady = (ep: BackendEndpointInfo) => {
    applyBackendEndpoint(ep);
  };
}

export function getApiBaseUrl(): string {
  if (typeof window === "undefined") return "";
  const injected = (window as any).__ORLO_API_BASE__;
  return typeof injected === "string" ? injected.replace(/\/+$/, "") : "";
}

export function resolveApiUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const base = getApiBaseUrl();
  if (!base) return url;
  return url.startsWith("/") ? `${base}${url}` : `${base}/${url}`;
}

export async function waitForBackendReady(timeoutMs = 15000): Promise<void> {
  if (!isLocalTauriHosted() || getApiBaseUrl()) return;
  if (_backendReadyPromise) return _backendReadyPromise;
  _backendReadyPromise = new Promise<void>((resolve) => {
    _resolveBackendReady = resolve;
    const g = window as any;
    const invoke = g.__TAURI_INTERNALS__?.invoke || g.__TAURI__?.core?.invoke;
    const deadline = Date.now() + timeoutMs;
    const poll = async () => {
      if (getApiBaseUrl()) {
        resolve();
        return;
      }
      if (typeof invoke === "function") {
        try {
          const ep = (await invoke("get_backend_endpoint")) as BackendEndpointInfo | null;
          if (applyBackendEndpoint(ep)) return;
        } catch {
          // keep polling until backend ready
        }
      }
      if (Date.now() >= deadline) {
        _backendReadyPromise = null;
        _resolveBackendReady = null;
        resolve();
        return;
      }
      window.setTimeout(() => void poll(), 40);
    };
    void poll();
  });
  return _backendReadyPromise;
}

export function getAuthToken(): string {
  if (typeof window === "undefined") return "";
  const injected = (window as any).__ORLO_ACCESS_TOKEN__;
  if (typeof injected === "string" && injected.trim()) return injected.trim();
  try {
    const qs = new URLSearchParams(window.location.search);
    const fromQuery = qs.get("token");
    if (fromQuery && fromQuery.trim()) {
      (window as any).__ORLO_ACCESS_TOKEN__ = fromQuery.trim();
      return fromQuery.trim();
    }
  } catch {
    // ignore URL parse error
  }
  return "";
}

export function appendAuthToken(url: string): string {
  const full = resolveApiUrl(url);
  const token = getAuthToken();
  if (!token) return full;
  const sep = full.includes("?") ? "&" : "?";
  return `${full}${sep}token=${encodeURIComponent(token)}`;
}

function formatDetailField(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const loc = Array.isArray((item as any).loc) ? (item as any).loc.join(".") : "";
          const msg = (item as any).msg || (item as any).message || JSON.stringify(item);
          return loc ? `${loc}: ${msg}` : String(msg);
        }
        return String(item);
      })
      .filter(Boolean)
      .join("; ");
  }
  if (val && typeof val === "object") {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return "";
}

/**
 * Single-consumption HTTP response parser:
 * Always consumes `res.text()` exactly once, then safely attempts `JSON.parse`,
 * completely eliminating `Failed to execute 'text' on 'Response': body stream already read`.
 */
export async function parseApiResponse<T = any>(res: Response): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  let parsed: any = null;
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const statusText = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    if (parsed && typeof parsed === "object") {
      const errField = formatDetailField(parsed.error);
      const msgField = formatDetailField(parsed.message);
      const detailField = formatDetailField(parsed.detail);
      const stderrTail = typeof parsed.stderr_tail === "string" ? parsed.stderr_tail.trim() : "";
      const exitCode = typeof parsed.exit_code === "number" ? parsed.exit_code : null;
      const code = typeof parsed.code === "string" && parsed.code ? parsed.code : `http_${res.status}`;
      const primary = errField || msgField || detailField || statusText;
      const combined =
        stderrTail && !primary.includes(stderrTail.slice(0, 60))
          ? `${primary}\n[stderr] ${stderrTail.slice(-360)}`
          : primary;
      throw new ApiError(combined, {
        status: res.status,
        code,
        detail: detailField || primary,
        stderrTail,
        exitCode,
        rawBody: raw,
      });
    }

    const fallbackText = trimmed ? trimmed.slice(0, 320) : statusText;
    const message = trimmed ? `${statusText}: ${fallbackText}` : statusText;
    throw new ApiError(message, {
      status: res.status,
      code: `http_${res.status}`,
      detail: fallbackText,
      rawBody: raw,
    });
  }

  if (res.status === 204 || !trimmed) {
    return {} as T;
  }
  if (parsed !== null) {
    return parsed as T;
  }
  throw new ApiError(`Invalid JSON response (HTTP ${res.status}): ${trimmed.slice(0, 200)}`, {
    status: res.status,
    code: "invalid_json_response",
    detail: trimmed.slice(0, 320),
    rawBody: raw,
  });
}

export async function apiFetch<T = any>(url: string, init?: RequestInit): Promise<T> {
  await waitForBackendReady();
  if (isLocalTauriHosted() && !getApiBaseUrl()) {
    throw new ApiError("本地 Rust 后端尚未就绪，请稍后重试", {
      status: 503,
      code: "backend_offline",
    });
  }
  const token = getAuthToken();
  const targetUrl = resolveApiUrl(url);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...((init?.headers as Record<string, string>) || {}),
  };
  const method = (init?.method || "GET").toUpperCase();
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    const res = await fetch(targetUrl, {
      ...init,
      headers,
    });
    const dur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    perfMonitor.recordApi(method, url, res.status, dur, res.ok);
    return parseApiResponse<T>(res);
  } catch (err) {
    const dur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    perfMonitor.recordApi(method, url, 0, dur, false);
    throw err;
  }
}

export const api = {
  getOverview: () => apiFetch<OverviewData>("/api/overview"),
  getPerfDiagnostics: () => apiFetch<PerfDiagnosticsPayload>("/api/diagnostics/perf"),
  cleanupStorage: (days = 14) =>
    apiFetch<{ ok: boolean; freed_bytes: number; removed_items: number; days: number }>(
      `/api/diagnostics/cleanup?days=${encodeURIComponent(String(days))}`,
      { method: "POST" }
    ),
  reloadWorkflows: () =>
    apiFetch<{ ok: boolean; count: number; workflows: WorkflowMeta[] }>("/api/workflows/reload", {
      method: "POST",
    }),

  // Graphs
  listGraphs: async () => {
    const nativeRes = await invokeRustListGraphs<GraphIR[]>();
    if (nativeRes) return nativeRes;
    return apiFetch<GraphIR[]>("/api/graphs");
  },
  getGraph: (id: string) =>
    apiFetch<{ graph: GraphIR; validation: ValidationResult }>(`/api/graphs/${encodeURIComponent(id)}`),
  validateGraph: (graph: GraphIR) =>
    apiFetch<ValidationResult>("/api/graphs/validate", {
      method: "POST",
      body: JSON.stringify(graph),
    }),
  saveGraph: (id: string, graph: GraphIR) =>
    apiFetch<{ ok: boolean; graph: GraphIR; validation: ValidationResult; workflow: WorkflowMeta }>(
      `/api/graphs/${encodeURIComponent(id)}`,
      { method: "PUT", body: JSON.stringify(graph) }
    ),
  deleteGraph: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/graphs/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Custom MCP Servers
  listMcpServers: () => apiFetch<{ servers: McpServerConfig[] }>("/api/mcp-servers"),
  upsertMcpServer: (body: {
    name: string;
    label?: string;
    description?: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
    enabled?: boolean;
  }) =>
    apiFetch<{ ok: boolean; servers: McpServerConfig[] }>("/api/mcp-servers", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchMcpServer: (name: string, body: Partial<McpServerConfig>) =>
    apiFetch<{ ok: boolean; servers: McpServerConfig[] }>(
      `/api/mcp-servers/${encodeURIComponent(name)}`,
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  deleteMcpServer: (name: string) =>
    apiFetch<{ ok: boolean; servers: McpServerConfig[] }>(
      `/api/mcp-servers/${encodeURIComponent(name)}`,
      { method: "DELETE" }
    ),

  // ToolPacks & Bot Swarm Live Control Plane
  listToolPacks: () => apiFetch<{ packs: import("../types").ToolPack[] }>("/api/tool-packs"),
  upsertToolPack: (body: import("../types").ToolPack) =>
    apiFetch<{ ok: boolean; pack: import("../types").ToolPack }>("/api/tool-packs", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchToolPack: (packId: string, body: Partial<import("../types").ToolPack>) =>
    apiFetch<{ ok: boolean; pack: import("../types").ToolPack }>(
      `/api/tool-packs/${encodeURIComponent(packId)}`,
      { method: "PATCH", body: JSON.stringify(body) }
    ),
  deleteToolPack: (packId: string) =>
    apiFetch<{ ok: boolean }>(`/api/tool-packs/${encodeURIComponent(packId)}`, {
      method: "DELETE",
    }),
  resolveToolPacks: (body: {
    canvas_pack_ids?: string[];
    group_pack_ids?: string[];
    bot_pack_ids?: string[];
    add_pack_ids?: string[];
    deny_tools?: string[];
    inheritance_mode?: string;
  }) =>
    apiFetch<{
      inheritance_mode: string;
      pack_ids: string[];
      mcp_tools: Array<{ server_id: string; tool_names: string[] }>;
      skills: string[];
      workflows: string[];
      denied_tools: string[];
      blocked_escalations: string[];
      max_risk: string;
    }>("/api/tool-packs/resolve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getSwarmRun: (runId: string) =>
    apiFetch<Record<string, any>>(`/api/swarm/runs/${encodeURIComponent(runId)}`),
  spawnSwarmBot: (runId: string, body: Record<string, any>) =>
    apiFetch<{ ok: boolean; instance: any }>(`/api/swarm/runs/${encodeURIComponent(runId)}/spawn`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  controlSwarm: (
    runId: string,
    body: {
      scope: "instance" | "group" | "subtree";
      target_id: string;
      action: "pause" | "resume" | "quarantine" | "unquarantine" | "prune" | "steer" | "hot_policy";
      directive_text?: string;
      priority?: "normal" | "urgent";
      policy_patch?: Record<string, any>;
    }
  ) =>
    apiFetch<{ ok: boolean; affected_count: number; affected_ids: string[] }>(
      `/api/swarm/runs/${encodeURIComponent(runId)}/control`,
      { method: "POST", body: JSON.stringify(body) }
    ),

  // Local Memory Bank
  listMemories: async (params?: {
    scope?: MemoryScope | string;
    project_id?: string;
    kind?: MemoryKind | string;
    include_invalidated?: boolean;
    limit?: number;
  }) => {
    const nativeRes = await invokeRustListMemories<{ memories: MemoryItem[]; stats: MemoryStats }>(params);
    if (nativeRes) return nativeRes;
    const qs = new URLSearchParams();
    if (params?.scope) qs.set("scope", params.scope);
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.include_invalidated) qs.set("include_invalidated", "true");
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ memories: MemoryItem[]; stats: MemoryStats }>(`/api/memories${suffix}`);
  },
  searchMemories: (body: {
    query: string;
    scope?: MemoryScope | string;
    project_id?: string;
    kind?: MemoryKind | string;
    include_invalidated?: boolean;
    top_k?: number;
  }) =>
    apiFetch<{ query: string; memories: MemoryItem[] }>("/api/memories/search", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  createMemory: async (body: {
    title: string;
    content: string;
    scope?: MemoryScope;
    project_id?: string | null;
    kind?: MemoryKind;
    tags?: string[];
    importance?: number;
    supersede_id?: string | null;
  }) => {
    const nativeRes = await invokeRustCreateMemory<{ ok: boolean; memory: MemoryItem }>(body);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; memory: MemoryItem }>("/api/memories", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },
  updateMemory: async (
    memoryId: string,
    body: {
      title?: string;
      content?: string;
      scope?: MemoryScope;
      project_id?: string | null;
      kind?: MemoryKind;
      tags?: string[];
      importance?: number;
    }
  ) => {
    const nativeRes = await invokeRustUpdateMemory<{ ok: boolean; memory: MemoryItem }>(memoryId, body);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; memory: MemoryItem }>(`/api/memories/${encodeURIComponent(memoryId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },
  invalidateMemory: async (memoryId: string) => {
    const nativeRes = await invokeRustInvalidateMemory<{ ok: boolean; memory: MemoryItem }>(memoryId);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; memory: MemoryItem }>(`/api/memories/${encodeURIComponent(memoryId)}/invalidate`, {
      method: "POST",
    });
  },
  restoreMemory: async (memoryId: string) => {
    const nativeRes = await invokeRustRestoreMemory<{ ok: boolean; memory: MemoryItem }>(memoryId);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; memory: MemoryItem }>(`/api/memories/${encodeURIComponent(memoryId)}/restore`, {
      method: "POST",
    });
  },
  deleteMemory: async (memoryId: string) => {
    const nativeRes = await invokeRustDeleteMemory<{ ok: boolean; memory_id: string }>(memoryId);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; memory_id: string }>(`/api/memories/${encodeURIComponent(memoryId)}`, {
      method: "DELETE",
    });
  },
  extractSessionMemory: async (sessionId: string) => {
    const nativeRes = await invokeRustExtractSessionMemory<{
      ok: boolean;
      session_id: string;
      extracted_count: number;
      memories: MemoryItem[];
    }>(sessionId);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; session_id: string; extracted_count: number; memories: MemoryItem[] }>(
      `/api/memories/extract/${encodeURIComponent(sessionId)}`,
      { method: "POST" }
    );
  },

  // Multi-ACP Orchestrator
  getOrchestratorCatalog: async (sessionId?: string) => {
    if (!sessionId) {
      const nativeRes = await invokeRustOrchestratorCatalog<OrchestratorCatalog>();
      if (nativeRes) return nativeRes;
    }
    return apiFetch<OrchestratorCatalog>(
      `/api/orchestrator/catalog${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ""}`
    );
  },
  upsertOrchestratorProfile: (profileId: string, body: OrchestratorProfile) =>
    apiFetch<{ ok: boolean; profile: OrchestratorProfile }>(
      `/api/orchestrator/profiles/${encodeURIComponent(profileId)}`,
      { method: "PUT", body: JSON.stringify(body) }
    ),
  deleteOrchestratorProfile: (profileId: string) =>
    apiFetch<{ ok: boolean; profile_id: string }>(
      `/api/orchestrator/profiles/${encodeURIComponent(profileId)}`,
      { method: "DELETE" }
    ),
  setDefaultOrchestratorProfile: (profileId: string) =>
    apiFetch<{ ok: boolean; default_profile: string }>("/api/orchestrator/default", {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId }),
    }),
  setSessionOrchestratorProfile: (sessionId: string, profileId: string) =>
    apiFetch<{ ok: boolean; session_id: string; profile: OrchestratorProfile }>(
      `/api/orchestrator/session/${encodeURIComponent(sessionId)}/profile`,
      { method: "POST", body: JSON.stringify({ profile_id: profileId }) }
    ),

  // Skills & Local FS
  listSkills: () => apiFetch<{ skills: SkillInfo[] }>("/api/skills"),
  getSkillDetail: (name: string) =>
    apiFetch<{ name: string; content: string; skill_file?: string; description?: string }>(
      `/api/skills/${encodeURIComponent(name)}`
    ),
  importSkill: (body: {
    skill_name: string;
    workflow_id?: string;
    provider_id?: string;
    use_ai?: boolean;
  }) =>
    apiFetch<{ graph: GraphIR; validation: ValidationResult; mode: string; note: string }>(
      "/api/graphs/import-skill",
      { method: "POST", body: JSON.stringify(body) }
    ),
  browseFs: (params: { path?: string; mode?: "any" | "file" | "dir"; accept?: string[] }) => {
    const qs = new URLSearchParams();
    if (params.path) qs.set("path", params.path);
    if (params.mode) qs.set("mode", params.mode);
    if (params.accept?.length) qs.set("accept", params.accept.join(","));
    return apiFetch<FsBrowseResult>(`/api/fs/browse?${qs.toString()}`);
  },

  // Runs
  listRunSummaries: async (params?: { limit?: number; status?: string; search?: string; workflow_id?: string }) => {
    if (!params?.status && !params?.search && !params?.workflow_id) {
      const nativeRes = await invokeRustListRunSummaries<{ items: RunSummary[]; total: number }>(params?.limit ?? 40);
      if (nativeRes) return nativeRes;
    }
    const qs = new URLSearchParams({ summary: "true", limit: String(params?.limit ?? 40) });
    if (params?.status) qs.set("status", params.status);
    if (params?.search) qs.set("search", params.search);
    if (params?.workflow_id) qs.set("workflow_id", params.workflow_id);
    return apiFetch<{ items: RunSummary[]; total: number }>(`/api/runs?${qs.toString()}`);
  },
  getRun: (runId: string, view: "local" | "ai" = "local") =>
    apiFetch<RunRecord>(`/api/runs/${encodeURIComponent(runId)}?view=${view}`),
  startRun: (workflowId: string, params: Record<string, unknown>, background = true) =>
    apiFetch<RunRecord>(`/api/runs?background=${background ? "true" : "false"}`, {
      method: "POST",
      body: JSON.stringify({ workflow_id: workflowId, params, background }),
    }),
  approveGate: (
    runId: string,
    body: {
      decision: "approve" | "rework" | "reject";
      note?: string;
      edited_data?: Record<string, unknown>;
      background?: boolean;
    }
  ) =>
    apiFetch<RunRecord>(`/api/runs/${encodeURIComponent(runId)}/approve?background=${body.background ? "true" : "false"}`, {
      method: "POST",
      body: JSON.stringify({
        approve: body.decision === "approve",
        decision: body.decision,
        note: body.note || "",
        edited_data: body.edited_data,
        background: !!body.background,
      }),
    }),
  uploadRunArtifact: async (runId: string, file: File, stepId?: string) => {
    await waitForBackendReady();
    if (isLocalTauriHosted() && !getApiBaseUrl()) {
      throw new ApiError("本地 Rust 后端尚未就绪，请稍后重试", {
        status: 503,
        code: "backend_offline",
      });
    }
    const token = getAuthToken();
    const qs = new URLSearchParams({ filename: file.name });
    if (stepId) qs.set("step_id", stepId);
    const targetUrl = resolveApiUrl(`/api/runs/${encodeURIComponent(runId)}/uploads?${qs.toString()}`);
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: file,
    });
    return parseApiResponse<{
      artifact: import("../types").ArtifactRecord;
      artifact_id: string;
      name: string;
      kind: string;
      path: string;
      relative_path: string;
      size_bytes: number;
    }>(res);
  },
  retryRun: (runId: string, paramPatch: Record<string, unknown>, diagnosis = "", background = true) =>
    apiFetch<RunRecord>(`/api/runs/${encodeURIComponent(runId)}/retry?background=${background ? "true" : "false"}`, {
      method: "POST",
      body: JSON.stringify({ param_patch: paramPatch, diagnosis, background }),
    }),
  cancelRun: (runId: string, note = "") =>
    apiFetch<RunRecord>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ note }),
    }),
  rerunFromStep: (runId: string, stepId: string, paramPatch: Record<string, unknown> = {}, note = "") =>
    apiFetch<RunRecord>(
      `/api/runs/${encodeURIComponent(runId)}/rerun-from/${encodeURIComponent(stepId)}?background=true`,
      { method: "POST", body: JSON.stringify({ param_patch: paramPatch, note, background: true }) }
    ),
  deleteRun: (runId: string) =>
    apiFetch<{ ok: boolean }>(`/api/runs/${encodeURIComponent(runId)}`, { method: "DELETE" }),

  // Supervisor ACP
  listRunSessions: (runId: string) =>
    apiFetch<{ sessions: SupervisorSessionSummary[] }>(
      `/api/runs/${encodeURIComponent(runId)}/supervisor/sessions`
    ),
  createSession: (
    runId: string,
    body: {
      provider_id: string;
      step_id?: string | null;
      permission_policy?: string;
      supervision_mode?: "triage" | "dev";
      initial_prompt?: string | null;
    }
  ) =>
    apiFetch<SupervisorSessionDetail>(`/api/runs/${encodeURIComponent(runId)}/supervisor/sessions`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getSession: (sessionId: string) =>
    apiFetch<SupervisorSessionDetail>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}`),
  resumeSession: (sessionId: string, opts?: { signal?: AbortSignal }) =>
    apiFetch<SupervisorSessionDetail>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/resume`, {
      method: "POST",
      signal: opts?.signal,
    }),
  switchSessionProvider: (sessionId: string, providerId: string, opts?: { signal?: AbortSignal }) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/switch-provider`, {
      method: "POST",
      body: JSON.stringify({ provider_id: providerId }),
      signal: opts?.signal,
    }),
  listSessionEarlierEvents: (sessionId: string, beforeSeq: number, limit = 400) =>
    apiFetch<{ events: any[]; has_more_earlier: boolean }>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/events?before_seq=${encodeURIComponent(
        String(beforeSeq)
      )}&limit=${encodeURIComponent(String(limit))}`
    ),
  uploadChatAttachment: async (file: File): Promise<import("../types").ChatAttachment> => {
    await waitForBackendReady();
    if (isLocalTauriHosted() && !getApiBaseUrl()) {
      throw new ApiError("本地 Rust 后端尚未就绪，请稍后重试", {
        status: 503,
        code: "backend_offline",
      });
    }
    const token = getAuthToken();
    const qs = new URLSearchParams({ filename: file.name || "image.png" });
    const targetUrl = resolveApiUrl(`/api/attachments?${qs.toString()}`);
    const headers: Record<string, string> = {
      "Content-Type": file.type || "application/octet-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: file,
    });
    return parseApiResponse<import("../types").ChatAttachment>(res);
  },
  sendPrompt: (
    sessionId: string,
    text: string,
    stepId?: string | null,
    refreshSnapshot = false,
    attachments?: import("../types").ChatAttachment[]
  ) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        text,
        step_id: stepId,
        refresh_snapshot: refreshSnapshot,
        attachments: (attachments || []).map(({ previewUrl: _p, uploading: _u, ...rest }) => rest),
      }),
    }),
  cancelSession: (sessionId: string) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: "POST" }),
  rewindSession: (sessionId: string, fromSeq: number) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/rewind`, {
      method: "POST",
      body: JSON.stringify({ from_seq: fromSeq }),
    }),
  closeSession: (sessionId: string) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  resolvePermission: (sessionId: string, requestId: string, optionId?: string, cancelled = false) =>
    apiFetch<any>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
      { method: "POST", body: JSON.stringify({ option_id: optionId, cancelled }) }
    ),
  setSessionConfig: (sessionId: string, configId: string, value: string) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/config`, {
      method: "POST",
      body: JSON.stringify({ config_id: configId, value }),
    }),
  setSessionPolicy: (sessionId: string, permissionPolicy: string) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/policy`, {
      method: "POST",
      body: JSON.stringify({ permission_policy: permissionPolicy }),
    }),
  applyPatch: (sessionId: string, paramPatch: Record<string, unknown>, diagnosis = "") =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/apply-patch`, {
      method: "POST",
      body: JSON.stringify({ param_patch: paramPatch, diagnosis }),
    }),

  // End-to-End Run Tracker (Harness-backed continuous run session)
  ensureRunTracker: (
    runId: string,
    body?: {
      provider_id?: string | null;
      supervision_mode?: "triage" | "dev";
      permission_policy?: string;
      auto_track?: boolean | null;
    }
  ) =>
    apiFetch<any>(`/api/runs/${encodeURIComponent(runId)}/tracker/session`, {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  setRunAutoTrack: (runId: string, enabled: boolean, providerId?: string | null) =>
    apiFetch<any>(`/api/runs/${encodeURIComponent(runId)}/tracker/auto-track`, {
      method: "POST",
      body: JSON.stringify({ enabled, provider_id: providerId || null }),
    }),
  reviewRunTracker: (runId: string, providerId?: string | null, wait = false) =>
    apiFetch<any>(`/api/runs/${encodeURIComponent(runId)}/tracker/review`, {
      method: "POST",
      body: JSON.stringify({ provider_id: providerId || null, wait }),
    }),

  // Secondary tabs
  listPlugins: (probe = true) =>
    apiFetch<{ plugins: PluginInfo[]; recent_calls: any[] }>(`/api/plugins?probe=${probe ? "true" : "false"}`),
  startSerialkit: () => apiFetch<{ ok: boolean; web_url: string }>("/api/plugins/serialkit/start", { method: "POST" }),
  listProposals: async () => {
    const nativeRes = await invokeRustListProposals<ProposalRecord[]>();
    if (nativeRes) return nativeRes;
    return apiFetch<ProposalRecord[]>("/api/proposals");
  },
  reviewProposal: (id: string, accept: boolean, note = "") =>
    apiFetch<ProposalRecord>(`/api/proposals/${encodeURIComponent(id)}/review`, {
      method: "POST",
      body: JSON.stringify({ accept, note }),
    }),
  releaseLock: (resource: string) =>
    apiFetch<{ released: boolean }>(`/api/locks/${encodeURIComponent(resource)}`, { method: "DELETE" }),

  // Studio AI Architect Copilot
  createCopilotSession: (providerId?: string) =>
    apiFetch<CopilotSessionState>("/api/copilot/sessions", {
      method: "POST",
      body: JSON.stringify({ provider_id: providerId || null }),
    }),
  getCopilotSession: (sessionId: string) =>
    apiFetch<CopilotSessionState>(`/api/copilot/sessions/${encodeURIComponent(sessionId)}`),
  chatCopilot: (
    sessionId: string,
    body: {
      message: string;
      graph?: GraphIR | null;
      validation_issues?: any[];
      wait?: boolean;
    }
  ) =>
    apiFetch<any>(`/api/copilot/sessions/${encodeURIComponent(sessionId)}/chat`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  cancelCopilot: (sessionId: string) =>
    apiFetch<any>(`/api/copilot/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: "POST" }),
  configCopilot: (sessionId: string, configId: string, value: string) =>
    apiFetch<CopilotSessionState>(`/api/copilot/sessions/${encodeURIComponent(sessionId)}/config`, {
      method: "POST",
      body: JSON.stringify({ config_id: configId, value }),
    }),
  closeCopilot: (sessionId: string) =>
    apiFetch<any>(`/api/copilot/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),

  // Usage & Custom Quota Providers
  getUsageQuotas: (refresh = false) =>
    apiFetch<{ groups: UsageQuotaGroup[]; updated_at?: number }>(
      `/api/usage/quotas${refresh ? "?refresh=true" : ""}`
    ),
  listUsageProviders: () =>
    apiFetch<{
      providers: UsageQuotaProviderConfig[];
      push_endpoint: string;
      schema_example: Record<string, any>;
    }>("/api/usage/providers"),
  upsertUsageProvider: (payload: Partial<UsageQuotaProviderConfig> & { id: string }) =>
    apiFetch<{ ok: boolean; provider: UsageQuotaProviderConfig }>("/api/usage/providers", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteUsageProvider: (providerId: string) =>
    apiFetch<{ ok: boolean; deleted: string }>(
      `/api/usage/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" }
    ),
  testUsageProvider: (providerId: string) =>
    apiFetch<{ ok: boolean; groups: UsageQuotaGroup[] }>(
      `/api/usage/providers/${encodeURIComponent(providerId)}/test`,
      { method: "POST" }
    ),
  pushUsageQuotas: (payload: Record<string, any>) =>
    apiFetch<{ ok: boolean; groups: UsageQuotaGroup[] }>("/api/usage/quotas/push", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Inbox, Projects, Threads & Bots
  getInbox: () => apiFetch<{ items: InboxItem[]; total: number }>("/api/inbox"),
  listProjects: async () => {
    const nativeRes = await invokeRustListProjects<{ projects: ProjectInfo[] }>();
    if (nativeRes) return nativeRes;
    return apiFetch<{ projects: ProjectInfo[] }>("/api/projects");
  },
  addProject: (body: { path: string; name?: string; description?: string; default_branch?: string }) =>
    apiFetch<{ ok: boolean; project: ProjectInfo }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listWorktrees: (projectId: string) =>
    apiFetch<{ project_id: string; worktrees: Array<{ path: string; branch?: string }> }>(
      `/api/projects/${encodeURIComponent(projectId)}/worktrees`
    ),
  createWorktree: (projectId: string, taskName: string, baseRef?: string) =>
    apiFetch<any>(`/api/projects/${encodeURIComponent(projectId)}/worktrees`, {
      method: "POST",
      body: JSON.stringify({ task_name: taskName, base_ref: baseRef }),
    }),
  deleteWorktree: (projectId: string, worktreePath: string, force = false) =>
    apiFetch<{ removed: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/worktrees?worktree_path=${encodeURIComponent(worktreePath)}&force=${force ? "true" : "false"}`,
      { method: "DELETE" }
    ),
  getProjectDiff: (projectId: string, worktreePath?: string) => {
    const qs = worktreePath ? `?worktree_path=${encodeURIComponent(worktreePath)}` : "";
    return apiFetch<{ diff: string; status_lines: string[]; truncated: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/diff${qs}`
    );
  },
  listProjectDiffFiles: (projectId: string, worktreePath?: string) => {
    const qs = worktreePath ? `?worktree_path=${encodeURIComponent(worktreePath)}` : "";
    return apiFetch<{
      project_id: string;
      cwd: string;
      files: Array<{
        path: string;
        status: "M" | "A" | "D" | "R" | "?";
        language: string;
        additions: number;
        deletions: number;
        is_binary: boolean;
        is_lockfile: boolean;
        file_size: number;
      }>;
      total_additions: number;
      total_deletions: number;
    }>(`/api/projects/${encodeURIComponent(projectId)}/diff/files${qs}`);
  },
  getProjectDiffFile: (projectId: string, path: string, worktreePath?: string) => {
    const qs = new URLSearchParams({ path });
    if (worktreePath) qs.set("worktree_path", worktreePath);
    return apiFetch<{
      project_id: string;
      path: string;
      status: "M" | "A" | "D" | "R" | "?";
      language: string;
      old_content: string;
      new_content: string;
      patch: string;
      additions: number;
      deletions: number;
      is_binary: boolean;
      is_lockfile: boolean;
      is_truncated: boolean;
      file_size: number;
      reason: string;
    }>(`/api/projects/${encodeURIComponent(projectId)}/diff/file?${qs.toString()}`);
  },
  revertProjectDiffFile: (projectId: string, path: string, worktreePath?: string) =>
    apiFetch<{ ok: boolean; path: string; action: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/diff/revert`,
      {
        method: "POST",
        body: JSON.stringify({ path, worktree_path: worktreePath }),
      }
    ),
  runQuickAction: (projectId: string, actionId: string, worktreePath?: string) =>
    apiFetch<any>(
      `/api/projects/${encodeURIComponent(projectId)}/quick-actions/${encodeURIComponent(actionId)}/run`,
      { method: "POST", body: JSON.stringify({ worktree_path: worktreePath }) }
    ),
  listThreads: async (scopeKind = "thread") => {
    const nativeRes = await invokeRustListThreads<{ threads: SupervisorSessionSummary[] }>(scopeKind);
    if (nativeRes) return nativeRes;
    return apiFetch<{ threads: SupervisorSessionSummary[] }>(
      `/api/threads?scope_kind=${encodeURIComponent(scopeKind)}`
    );
  },
  createThread: (
    body: {
      provider_id?: string;
      title?: string;
      project_id?: string;
      cwd?: string;
      worktree_path?: string;
      create_worktree_task?: string;
      permission_policy?: string;
      supervision_mode?: string;
      initial_prompt?: string;
      orchestrator_profile_id?: string;
      attachments?: import("../types").ChatAttachment[];
    },
    opts?: { signal?: AbortSignal }
  ) =>
    apiFetch<any>("/api/threads", {
      method: "POST",
      body: JSON.stringify({
        ...body,
        attachments: body.attachments
          ? body.attachments.map(({ previewUrl: _p, uploading: _u, ...rest }) => rest)
          : undefined,
      }),
      signal: opts?.signal,
    }),
  renameThread: async (sessionId: string, title: string) => {
    const nativeRes = await invokeRustRenameThread<{ session: SupervisorSessionSummary }>(sessionId, title);
    if (nativeRes) return nativeRes;
    return apiFetch<{ session: SupervisorSessionSummary }>(`/api/threads/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  },
  deleteThread: async (sessionId: string) => {
    const nativeRes = await invokeRustDeleteThread<{ ok: boolean; session_id: string }>(sessionId);
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean; session_id: string }>(`/api/threads/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
  },
  testAcpProvider: async (providerId: string) => {
    const nativeRes = await invokeRustTestAcpProvider<AcpProviderTestResult>(providerId);
    if (nativeRes) return nativeRes;
    return apiFetch<AcpProviderTestResult>(`/api/acp/providers/${encodeURIComponent(providerId)}/test`, {
      method: "POST",
    });
  },
  upsertAcpProvider: (payload: import("../types").AcpProviderUpsertPayload) =>
    apiFetch<{ ok: boolean; provider_id: string; providers: import("../types").AcpProviderInfo[] }>(
      "/api/acp/providers",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),
  patchAcpProvider: (
    providerId: string,
    patch: { enabled?: boolean; label?: string; description?: string; command?: string; args?: string[] }
  ) =>
    apiFetch<{ ok: boolean; provider_id: string; providers: import("../types").AcpProviderInfo[] }>(
      `/api/acp/providers/${encodeURIComponent(providerId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      }
    ),
  deleteAcpProvider: (providerId: string) =>
    apiFetch<{ ok: boolean; provider_id: string; providers: import("../types").AcpProviderInfo[] }>(
      `/api/acp/providers/${encodeURIComponent(providerId)}`,
      {
        method: "DELETE",
      }
    ),
  listBots: async () => {
    const nativeRes = await invokeRustListBots<{ bots: BotInfo[] }>();
    if (nativeRes) return nativeRes;
    return apiFetch<{ bots: BotInfo[] }>("/api/bots");
  },
  listBotTemplates: () => apiFetch<{ templates: BotTemplateInfo[] }>("/api/bots/templates"),
  listBotFeed: (params?: { botId?: string; status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.botId) qs.set("bot_id", params.botId);
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return apiFetch<{ feed: BotRunInfo[] }>(`/api/bots/feed${q ? `?${q}` : ""}`);
  },
  generateBotDraft: (prompt: string) =>
    apiFetch<{ draft: Record<string, any> }>("/api/bots/generate-draft", {
      method: "POST",
      body: JSON.stringify({ prompt }),
    }),
  createBot: (config: Record<string, any>) =>
    apiFetch<{ bot: BotInfo }>("/api/bots", {
      method: "POST",
      body: JSON.stringify(config),
    }),
  updateBot: (botId: string, config: Record<string, any>) =>
    apiFetch<{ bot: BotInfo }>(`/api/bots/${encodeURIComponent(botId)}`, {
      method: "PUT",
      body: JSON.stringify(config),
    }),
  deleteBot: (botId: string) =>
    apiFetch<{ deleted: boolean; bot_id: string }>(`/api/bots/${encodeURIComponent(botId)}`, {
      method: "DELETE",
    }),
  toggleBot: (botId: string, enabled: boolean) =>
    apiFetch<{ bot_id: string; effective_enabled: boolean; runtime_status?: string }>(
      `/api/bots/${encodeURIComponent(botId)}/toggle`,
      { method: "POST", body: JSON.stringify({ enabled }) }
    ),
  triggerBot: (botId: string) =>
    apiFetch<BotRunInfo>(`/api/bots/${encodeURIComponent(botId)}/trigger`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  dryRunBot: (
    botId: string,
    payload?: { sample_file?: string; sample_text?: string; execute_target?: boolean }
  ) =>
    apiFetch<BotDryRunResult>(`/api/bots/${encodeURIComponent(botId)}/dry-run`, {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  testNotification: () => apiFetch<any>("/api/notifications/test", { method: "POST" }),
  getSettings: () => apiFetch<AppSettingsPayload>("/api/settings"),
  updateSettings: (payload: Record<string, any>) =>
    apiFetch<AppSettingsPayload>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  openLocalDir: (target: "data" | "logs") =>
    apiFetch<{ ok: boolean; path: string }>("/api/settings/open-dir", {
      method: "POST",
      body: JSON.stringify({ target }),
    }),
  getLogs: (params?: { level?: string; source?: string; search?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.level && params.level !== "ALL") qs.set("level", params.level);
    if (params?.source && params.source !== "all") qs.set("source", params.source);
    if (params?.search?.trim()) qs.set("search", params.search.trim());
    if (params?.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return apiFetch<LogsResponse>(`/api/logs${q ? `?${q}` : ""}`);
  },
  clearLogs: async () => {
    const nativeRes = await invokeRustClearLogs<{ ok: boolean }>();
    if (nativeRes) return nativeRes;
    return apiFetch<{ ok: boolean }>("/api/logs", { method: "DELETE" });
  },
  getLogsDownloadUrl: () => appendAuthToken("/api/logs/download"),
};

export interface AppSettingsPayload {
  runtime: {
    data_dir?: string;
    app_dir?: string;
    root_dir?: string;
    python_bin: string;
    db_path: string;
    log_dir: string;
    log_file: string;
    [key: string]: any;
  };
  logging: {
    level: "DEBUG" | "INFO" | "WARNING" | "ERROR";
    http_access_log: boolean;
    max_mb: number;
    backup_count: number;
  };
  general: {
    default_provider_id: string;
    default_permission_policy: "auto_safe_all" | "auto_wf_read" | "ask_all";
    default_use_worktree: boolean;
  };
  privacy: {
    enabled: boolean;
    max_string_chars: number;
    max_list_items: number;
    redact_keywords: string[];
    redact_regex?: Array<{ name: string; pattern: string; replacement: string }>;
  };
  notifications: {
    channels: Array<{
      id: string;
      kind: string;
      enabled: boolean;
      webhook_url?: string;
      events?: string[];
    }>;
  };
  env_overrides: {
    extra_path_dirs: string[];
    tool_paths: Record<string, string>;
  };
  cli_probe: {
    platform?: string;
    added_path_dirs?: string[];
    tools: Record<string, { found?: boolean; path?: string | null } | string | null>;
  };
}

export interface LogEntry {
  ts: string;
  level: string;
  logger: string;
  msg: string;
}

export interface LogsResponse {
  entries: LogEntry[];
  total_matched: number;
  files: Array<{ name: string; path: string; size_bytes: number; updated_at: string }>;
  log_dir: string;
  log_file: string;
  logging: AppSettingsPayload["logging"];
}
