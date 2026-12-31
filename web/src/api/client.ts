import type {
  AcpProviderTestResult,
  BotDryRunResult,
  BotInfo,
  BotRunInfo,
  BotTemplateInfo,
  CopilotSessionState,
  InboxItem,
  ProjectCapabilitiesResponse,
  ProjectInfo,
  FsBrowseResult,
  FsPickResult,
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
  private_mb?: number;
  threads: number;
  event_loop_lag_ms: number;
  active_acp_sessions: number;
  sse_subscribers: number;
  bots_count: number;
  lifecycle?: {
    live_sessions: number;
    pooled_connections: number;
    copilot_sessions: number;
    warm_workers: number;
    plugin_bridges: number;
    swarm_runs: number;
  };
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
  const normalizedBase = ep.base_url.replace(/\/+$/, "");
  (window as any).__ORLO_API_BASE__ = normalizedBase;
  (window as any).__WF_API_BASE__ = normalizedBase;
  if (ep.token) {
    (window as any).__ORLO_ACCESS_TOKEN__ = ep.token;
    (window as any).__WF_ACCESS_TOKEN__ = ep.token;
  }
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
  const injected = (window as any).__ORLO_API_BASE__ || (window as any).__WF_API_BASE__;
  return typeof injected === "string" ? injected.replace(/\/+$/, "") : "";
}

export function resolveApiUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const base = getApiBaseUrl();
  if (!base) return url;
  return url.startsWith("/") ? `${base}${url}` : `${base}/${url}`;
}

/**
 * Rewrites a Tier 4 `client.js` plugin's relative `/<routePrefix>/*` or `/api/*` request URL
 * onto the resolved backend API origin (`window.__WF_API_BASE__` in Tauri `tauri.localhost`,
 * or same-origin relative path in Web mode). Returns `null` for external origins.
 */
export function resolveDshScopedUrl(
  rawUrl: string,
  windowOrigin: string,
  pluginId: string,
  routePrefix: string,
  workspacePath = ""
): string | null {
  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl, windowOrigin);
  } catch {
    return null;
  }

  const apiBase = getApiBaseUrl();
  let apiOrigin = "";
  if (apiBase) {
    try {
      apiOrigin = new URL(apiBase).origin;
    } catch {
      apiOrigin = "";
    }
  }

  if (parsed.origin !== windowOrigin && (!apiOrigin || parsed.origin !== apiOrigin)) {
    return null;
  }

  const cleanPrefix = routePrefix.replace(/^\/+|\/+$/g, "");
  const prefixSlash = `/${cleanPrefix}/`;
  const exactPrefix = `/${cleanPrefix}`;
  if (cleanPrefix && (parsed.pathname.startsWith(prefixSlash) || parsed.pathname === exactPrefix)) {
    const sub = parsed.pathname.startsWith(prefixSlash)
      ? parsed.pathname.slice(prefixSlash.length)
      : "";
    const params = new URLSearchParams(parsed.search);
    if (sub === "config" && !params.has("workspace") && workspacePath) {
      params.set("workspace", workspacePath);
    }
    const qs = params.toString();
    return resolveApiUrl(
      `/api/plugins/${encodeURIComponent(pluginId)}/dsh/${sub}${qs ? `?${qs}` : ""}`
    );
  }

  if (parsed.pathname === "/api" || parsed.pathname.startsWith("/api/")) {
    return resolveApiUrl(`${parsed.pathname}${parsed.search}${parsed.hash}`);
  }

  return null;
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

const MOBILE_TOKEN_STORAGE_KEY = "wf_mobile_scoped_token_v1";

export function isMobileInboxPath(): boolean {
  if (typeof window === "undefined") return false;
  return window.location.pathname === "/mobile-inbox";
}

export function setMobileAuthToken(token: string): void {
  if (typeof window === "undefined") return;
  const clean = token.trim();
  (window as any).__ORLO_ACCESS_TOKEN__ = clean;
  (window as any).__WF_ACCESS_TOKEN__ = clean;
  try {
    if (clean) {
      window.sessionStorage.setItem(MOBILE_TOKEN_STORAGE_KEY, clean);
    } else {
      window.sessionStorage.removeItem(MOBILE_TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getAuthToken(): string {
  if (typeof window === "undefined") return "";
  try {
    const qs = new URLSearchParams(window.location.search);
    const fromQuery = qs.get("token");
    if (fromQuery && fromQuery.trim()) {
      const tok = fromQuery.trim();
      (window as any).__ORLO_ACCESS_TOKEN__ = tok;
      (window as any).__WF_ACCESS_TOKEN__ = tok;
      if (isMobileInboxPath()) {
        try {
          window.sessionStorage.setItem(MOBILE_TOKEN_STORAGE_KEY, tok);
          qs.delete("token");
          const cleanQs = qs.toString();
          const nextUrl = `${window.location.pathname}${cleanQs ? `?${cleanQs}` : ""}${window.location.hash}`;
          window.history.replaceState(null, "", nextUrl);
        } catch {
          // ignore
        }
      }
      return tok;
    }
  } catch {
    // ignore URL parse error
  }
  const injected = (window as any).__ORLO_ACCESS_TOKEN__ || (window as any).__WF_ACCESS_TOKEN__;
  if (typeof injected === "string" && injected.trim()) return injected.trim();
  if (isMobileInboxPath()) {
    try {
      const saved = window.sessionStorage.getItem(MOBILE_TOKEN_STORAGE_KEY);
      if (saved && saved.trim()) {
        (window as any).__ORLO_ACCESS_TOKEN__ = saved.trim();
        (window as any).__WF_ACCESS_TOKEN__ = saved.trim();
        return saved.trim();
      }
    } catch {
      // ignore
    }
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
  trimBackendMemory: () =>
    apiFetch<{
      ok: boolean;
      host_before_mb: number;
      host_after_mb: number;
      trimmed: boolean;
      reaped?: {
        warm_workers: number;
        sessions: number;
        pools: number;
        copilot_sessions: number;
        plugin_bridges: number;
        swarm_runs: number;
      };
    }>("/api/diagnostics/trim", { method: "POST" }),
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
  importMcpServers: (json: string) =>
    apiFetch<{ ok: boolean; imported_names: string[]; servers: McpServerConfig[] }>("/api/mcp-servers/import", {
      method: "POST",
      body: JSON.stringify({ json }),
    }),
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

  // Heterogeneous Swarm Board
  listSwarmBoards: (parentSessionId?: string) => {
    const qs = parentSessionId
      ? `?parent_session_id=${encodeURIComponent(parentSessionId)}`
      : "";
    return apiFetch<{ ok: boolean; boards: import("../types").SwarmBoardSummary[] }>(
      `/api/swarm/boards${qs}`
    );
  },
  spawnSwarmBoard: (body: import("../types").SwarmBoardSpawnRequest) =>
    apiFetch<{
      ok: boolean;
      scope_id: string;
      approval_mode?: string;
      members_spawned: number;
      initial_post?: any;
      board: import("../types").SwarmBoardSnapshot;
    }>("/api/swarm/boards/spawn", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getSwarmBoard: (
    scopeId: string,
    opts?: { since_seq?: number; limit?: number; reader?: string }
  ) => {
    const qs = new URLSearchParams();
    qs.set("since_seq", String(opts?.since_seq ?? 0));
    qs.set("limit", String(opts?.limit ?? 200));
    if (opts?.reader) qs.set("reader", opts.reader);
    return apiFetch<import("../types").SwarmBoardSnapshot>(
      `/api/swarm/boards/${encodeURIComponent(scopeId)}?${qs.toString()}`
    );
  },
  postSwarmBoard: (
    scopeId: string,
    body: {
      author?: string;
      kind?: string;
      body: string;
      mentions?: string[];
      artifacts?: string[];
    }
  ) =>
    apiFetch<{
      ok: boolean;
      scope_id: string;
      message: import("../types").SwarmBoardMessage;
      woken_members: string[];
      blocked_mentions: any[];
      fuse_escalated: boolean;
      mentions_coordinator: boolean;
    }>(`/api/swarm/boards/${encodeURIComponent(scopeId)}/post`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  controlSwarmBoard: (
    scopeId: string,
    body: {
      target_member?: string;
      action: import("../types").SwarmBoardControlAction;
    }
  ) =>
    apiFetch<{
      ok: boolean;
      scope_id: string;
      action: string;
      affected_members: string[];
      board: import("../types").SwarmBoardSnapshot;
    }>(`/api/swarm/boards/${encodeURIComponent(scopeId)}/control`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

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
  // R4: Active Agent & Silent Memory Extraction
  extractMemoriesWithAgent: (body: {
    session_id?: string;
    text?: string;
    project_id?: string;
    provider_id?: string;
    scope?: string;
    allow_heuristic_fallback?: boolean;
  }) =>
    apiFetch<import("../types").AgentExtractResponse>("/api/memories/extract-agent", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getSilentExtractStatus: () =>
    apiFetch<import("../types").SilentExtractStatusResponse>("/api/memories/silent-extract/status"),
  updateSilentExtractConfig: (patch: Partial<import("../types").MemoryExtractionConfig>) =>
    apiFetch<{ ok: boolean } & import("../types").SilentExtractStatusResponse>(
      "/api/memories/silent-extract/config",
      { method: "PUT", body: JSON.stringify(patch) }
    ),
  triggerSilentExtractTick: (body?: { force?: boolean; session_id?: string }) =>
    apiFetch<
      {
        ok: boolean;
        added_count: number;
        skipped_count?: number;
        sessions_scanned: number;
        sessions_extracted: number;
        last_run_at?: number;
        skipped_reason?: string;
      } & import("../types").SilentExtractStatusResponse
    >("/api/memories/silent-extract/tick", {
      method: "POST",
      body: JSON.stringify(body || { force: true }),
    }),
  consolidateMemories: (projectId?: string) =>
    apiFetch<import("../types").ConsolidateMemoriesResponse>("/api/memories/consolidate", {
      method: "POST",
      body: JSON.stringify(projectId ? { project_id: projectId } : {}),
    }),

  // R1: Unified CLI/ACP Auth Probe & Login Launcher
  listAuthProviders: (refresh = false) =>
    apiFetch<import("../types").AuthProvidersResponse>(
      `/api/auth/providers${refresh ? "?refresh=true" : ""}`
    ),
  checkAuthStatus: (targetId?: string) =>
    apiFetch<
      | { ok: boolean; provider: import("../types").AuthProviderStatus }
      | import("../types").AuthProvidersResponse
    >("/api/auth/check", {
      method: "POST",
      body: JSON.stringify(targetId ? { target_id: targetId } : {}),
    }),
  launchAuthLogin: (targetId: string, mode?: string) =>
    apiFetch<import("../types").LoginLaunchResult>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ target_id: targetId, ...(mode ? { mode } : {}) }),
    }),

  // R5: Open Theme API
  listThemes: () => apiFetch<import("../types").ThemesListResponse>("/api/themes"),
  getActiveTheme: () =>
    apiFetch<{ active: import("../types").ActiveThemeConfig }>("/api/themes/active"),
  applyTheme: (patch: {
    mode?: "dark" | "light";
    style?: "apple" | "google" | "soft" | "graphite";
    custom_theme_id?: string | null;
    custom_colors?: import("../types").ThemeCustomColorsConfig;
    tokens?: Record<string, string>;
    wallpaper?: import("../types").ThemeWallpaperConfig | null;
  }) =>
    apiFetch<{ ok: boolean; active: import("../types").ActiveThemeConfig }>("/api/themes/apply", {
      method: "POST",
      body: JSON.stringify(patch),
    }),
  saveTheme: (payload: {
    id?: string;
    name: string;
    description?: string;
    base_style?: "apple" | "google" | "soft" | "graphite";
    style?: "apple" | "google" | "soft" | "graphite";
    mode?: "dark" | "light";
    custom_colors?: import("../types").ThemeCustomColorsConfig;
    tokens?: Record<string, string>;
    wallpaper?: import("../types").ThemeWallpaperConfig | null;
    apply?: boolean;
    source?: "user" | "agent" | "api";
  }) =>
    apiFetch<{
      ok: boolean;
      theme: import("../types").CustomThemeDefinition;
      active: import("../types").ActiveThemeConfig;
    }>("/api/themes", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteTheme: (themeId: string) =>
    apiFetch<{ ok: boolean; deleted: string; active: import("../types").ActiveThemeConfig }>(
      `/api/themes/${encodeURIComponent(themeId)}`,
      { method: "DELETE" }
    ),
  resetTheme: () =>
    apiFetch<{ ok: boolean; active: import("../types").ActiveThemeConfig }>("/api/themes/reset", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  generateTheme: (body: { prompt: string; provider_id?: string; apply?: boolean }) =>
    apiFetch<{
      ok: boolean;
      provider_id: string;
      theme: import("../types").CustomThemeDefinition;
      active: import("../types").ActiveThemeConfig;
      raw_reply: string;
    }>("/api/themes/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listThemeWallpapers: () =>
    apiFetch<{ wallpapers: import("../types").ThemeWallpaperAsset[] }>("/api/themes/wallpapers"),
  uploadThemeWallpaper: async (file: File): Promise<import("../types").ThemeWallpaperAsset & { ok: boolean }> => {
    await waitForBackendReady();
    if (isLocalTauriHosted() && !getApiBaseUrl()) {
      throw new ApiError("本地 Rust 后端尚未就绪，请稍后重试", {
        status: 503,
        code: "backend_offline",
      });
    }
    const token = getAuthToken();
    const qs = new URLSearchParams({ filename: file.name || "wallpaper.png" });
    const targetUrl = resolveApiUrl(`/api/themes/wallpapers?${qs.toString()}`);
    const headers: Record<string, string> = {
      "Content-Type": file.type || "application/octet-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: file,
    });
    return parseApiResponse<import("../types").ThemeWallpaperAsset & { ok: boolean }>(res);
  },
  deleteThemeWallpaper: (filename: string) =>
    apiFetch<{ ok: boolean; deleted: string }>(
      `/api/themes/wallpapers/${encodeURIComponent(filename)}`,
      { method: "DELETE" }
    ),

  // Multi-ACP Orchestrator
  getOrchestratorCatalog: async (sessionId?: string) => {
    if (!sessionId) {
      const nativeRes = await invokeRustOrchestratorCatalog<OrchestratorCatalog>();
      if (nativeRes && Array.isArray(nativeRes.providers) && nativeRes.providers.length > 0) {
        return nativeRes;
      }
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
  orchestratorDispatch: (body: {
    parent_session_id: string;
    raw_user_text: string;
    tasks: Array<Record<string, any>>;
    max_concurrency?: number;
  }) =>
    apiFetch<{
      ok: boolean;
      count: number;
      succeeded: number;
      warm_reused?: number;
      results: any[];
    }>("/api/orchestrator/dispatch", {
      method: "POST",
      body: JSON.stringify(body),
    }),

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
  pickFs: (params: {
    mode: "dir" | "file";
    initial_path?: string;
    title?: string;
    accept?: string[];
    dry_run?: boolean;
  }) =>
    apiFetch<FsPickResult>("/api/fs/pick", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  revealLocalPath: (path: string, cwd?: string) =>
    apiFetch<{ ok: boolean; path: string; kind: "file" | "dir"; fallback_parent?: boolean; simulated?: boolean }>(
      "/api/fs/reveal",
      {
        method: "POST",
        body: JSON.stringify(cwd ? { path, cwd } : { path }),
      }
    ),
  openLocalPath: (path: string, cwd?: string) =>
    apiFetch<{ ok: boolean; path: string; kind: "file" | "dir"; simulated?: boolean }>(
      "/api/fs/open",
      {
        method: "POST",
        body: JSON.stringify(cwd ? { path, cwd } : { path }),
      }
    ),
  previewLocalFile: (path: string, cwd?: string) =>
    apiFetch<{
      ok: boolean;
      path: string;
      name: string;
      language: string;
      preview_kind?: "markdown" | "html" | "image" | "video" | "audio" | "pdf" | "text" | "binary";
      mime_type?: string;
      read_only?: boolean;
      preview_asset_url?: string;
      encoding?: string;
      size_bytes: number;
      is_binary: boolean;
      is_truncated: boolean;
      total_lines: number;
      content: string;
    }>(
      `/api/fs/preview?path=${encodeURIComponent(path)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ""}`
    ),
  saveLocalFile: (path: string, content: string, cwd?: string) =>
    apiFetch<{
      ok: boolean;
      path: string;
      name: string;
      size_bytes: number;
      total_lines: number;
      encoding: string;
    }>("/api/fs/write", {
      method: "POST",
      body: JSON.stringify(cwd ? { path, content, cwd } : { path, content }),
    }),
  revealRunArtifact: (runId: string, artifactId: string) =>
    apiFetch<{ ok: boolean; path: string; kind: "file" | "dir"; fallback_parent?: boolean; simulated?: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/reveal`,
      { method: "POST" }
    ),
  revealRunDir: (runId: string) =>
    apiFetch<{ ok: boolean; path: string; kind: "file" | "dir"; fallback_parent?: boolean; simulated?: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/reveal`,
      { method: "POST" }
    ),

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
  startRun: (workflowId: string, params: Record<string, unknown>, background = true, triggerSource?: string) =>
    apiFetch<RunRecord>(`/api/runs?background=${background ? "true" : "false"}`, {
      method: "POST",
      body: JSON.stringify({
        workflow_id: workflowId,
        params,
        background,
        ...(triggerSource ? { trigger_source: triggerSource } : {}),
      }),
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
    apiFetch<{
      sessions: SupervisorSessionSummary[];
      parent_session?: SupervisorSessionSummary | null;
      trigger_source?: string;
    }>(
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
  switchSessionWorktree: (
    sessionId: string,
    body: { worktree_path?: string | null; create_worktree_task?: string },
    opts?: { signal?: AbortSignal }
  ) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/switch-worktree`, {
      method: "POST",
      body: JSON.stringify(body),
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
  attachImageFromPath: (path: string) =>
    apiFetch<import("../types").ChatAttachment>("/api/attachments/from-path", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  uploadDroppedFile: async (
    file: File
  ): Promise<{ id: string; name: string; path: string; size_bytes: number }> => {
    await waitForBackendReady();
    if (isLocalTauriHosted() && !getApiBaseUrl()) {
      throw new ApiError("本地 Rust 后端尚未就绪，请稍后重试", {
        status: 503,
        code: "backend_offline",
      });
    }
    const token = getAuthToken();
    const qs = new URLSearchParams({ filename: file.name || "dropped_file.bin" });
    const targetUrl = resolveApiUrl(`/api/attachments/file?${qs.toString()}`);
    const headers: Record<string, string> = {
      "Content-Type": file.type || "application/octet-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: file,
    });
    return parseApiResponse<{ id: string; name: string; path: string; size_bytes: number }>(res);
  },
  sendPrompt: (
    sessionId: string,
    text: string,
    stepId?: string | null,
    refreshSnapshot = false,
    attachments?: import("../types").ChatAttachment[],
    queueMode?: "queue" | "steer" | "reject"
  ) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        text,
        step_id: stepId,
        refresh_snapshot: refreshSnapshot,
        ...(queueMode ? { queue_mode: queueMode } : {}),
        attachments: (attachments || []).map(({ previewUrl: _p, uploading: _u, ...rest }) => rest),
      }),
    }),
  compactSession: (
    sessionId: string,
    body?: {
      keep_recent_turns?: number;
      note?: string;
      mode?: "auto" | "native" | "handoff" | "rebuild";
    }
  ) =>
    apiFetch<import("../types").CompactSessionResponse>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/compact`,
      {
        method: "POST",
        body: JSON.stringify(body || {}),
      }
    ),
  getSessionDigest: (sessionId: string, maxChars = 3200) =>
    apiFetch<import("../types").ThreadDigestResponse>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/digest?max_chars=${encodeURIComponent(String(maxChars))}`
    ),
  forkSession: (
    sessionId: string,
    body?: { up_to_seq?: number; title?: string; provider_id?: string }
  ) =>
    apiFetch<import("../types").ForkSessionResponse>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/fork`,
      {
        method: "POST",
        body: JSON.stringify(body || {}),
      }
    ),
  createSideQuestion: (
    parentSessionId: string | null,
    body?: {
      provider_id?: string;
      selection_text?: string;
      source_message_excerpt?: string;
      model?: string;
      project_id?: string;
      cwd?: string;
    }
  ) =>
    apiFetch<{ session?: import("../types").SupervisorSessionDetail; events?: any[] }>(
      parentSessionId
        ? `/api/supervisor/sessions/${encodeURIComponent(parentSessionId)}/side-question`
        : "/api/supervisor/side-question",
      {
        method: "POST",
        body: JSON.stringify(body || {}),
      }
    ),
  evolveThread: (
    sessionId: string,
    body?: { provider_id?: string; dry_run?: boolean }
  ) =>
    apiFetch<import("../types").EvolveThreadResponse>(
      `/api/threads/${encodeURIComponent(sessionId)}/evolve`,
      {
        method: "POST",
        body: JSON.stringify(body || {}),
      }
    ),
  listHooks: () => apiFetch<import("../types").HookRegistryData>("/api/hooks"),
  upsertHook: (rule: import("../types").HookRule) =>
    apiFetch<{ ok: boolean; hook: import("../types").HookRule }>("/api/hooks", {
      method: "POST",
      body: JSON.stringify(rule),
    }),
  deleteHook: (hookId: string) =>
    apiFetch<{ ok: boolean; deleted: boolean; hook_id: string }>(
      `/api/hooks/${encodeURIComponent(hookId)}`,
      { method: "DELETE" }
    ),
  listEvalSuites: () =>
    apiFetch<{ ok: boolean; suites: import("../types").EvalSuiteSummary[] }>("/api/eval/suites"),
  runEvalSuite: (body?: { suite_id?: string; provider_id?: string }) =>
    apiFetch<{ ok: boolean; report: import("../types").EvalReport }>("/api/eval/run", {
      method: "POST",
      body: JSON.stringify(body || { suite_id: "builtin_ade_smoke" }),
    }),
  listEvalReports: () =>
    apiFetch<{ ok: boolean; reports: import("../types").EvalReport[] }>("/api/eval/reports"),
  listOrchestratorJobs: () =>
    apiFetch<{ ok: boolean; jobs: any[] }>("/api/orchestrator/jobs"),
  steerSubagent: (subSessionId: string, message: string, mode: "steer" | "queue" = "steer") =>
    apiFetch<any>("/api/orchestrator/steer", {
      method: "POST",
      body: JSON.stringify({
        sub_session_id: subSessionId,
        message,
        mode,
      }),
    }),
  cancelSession: (sessionId: string, force = false) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: "POST",
      ...(force ? { body: JSON.stringify({ force: true }) } : {}),
    }),
  steerQueuedPrompt: (sessionId: string, queueId: string) =>
    apiFetch<any>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}/steer`,
      { method: "POST" }
    ),
  removeQueuedPrompt: (sessionId: string, queueId: string) =>
    apiFetch<any>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queueId)}`,
      { method: "DELETE" }
    ),
  rewindSession: (sessionId: string, fromSeq: number) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/rewind`, {
      method: "POST",
      body: JSON.stringify({ from_seq: fromSeq }),
    }),
  closeSession: (sessionId: string) =>
    apiFetch<any>(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  resolvePermission: (sessionId: string, requestId: string, optionId?: string, cancelled = false) => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("wf:inbox-optimistic-delta", { detail: { delta: -1, reconcile: false } })
      );
    }
    return apiFetch<any>(
      `/api/supervisor/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
      { method: "POST", body: JSON.stringify({ option_id: optionId, cancelled }) }
    ).finally(() => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("wf:inbox-optimistic-delta", { detail: { delta: 0, reconcile: true } })
        );
      }
    });
  },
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
      force_dedicated?: boolean;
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
  upsertPlugin: (payload: import("../types").ExternalPluginUpsertPayload) =>
    apiFetch<{ ok: boolean; tool_id: string; plugins: PluginInfo[] }>("/api/plugins", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  importPlugins: (payload: { json?: string; path?: string }) =>
    apiFetch<{ ok: boolean; imported_ids: string[]; plugins: PluginInfo[] }>("/api/plugins/import", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  patchPlugin: (toolId: string, patch: import("../types").ExternalPluginPatchPayload) =>
    apiFetch<{ ok: boolean; tool_id: string; plugins: PluginInfo[] }>(
      `/api/plugins/${encodeURIComponent(toolId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      }
    ),
  deletePlugin: (toolId: string) =>
    apiFetch<{ ok: boolean; tool_id: string; plugins: PluginInfo[] }>(
      `/api/plugins/${encodeURIComponent(toolId)}`,
      {
        method: "DELETE",
      }
    ),
  getPluginMarketplace: (refresh = false) =>
    apiFetch<import("../types").PluginMarketplaceResponse>(
      `/api/plugins/marketplace?refresh=${refresh ? "true" : "false"}`
    ),
  savePluginMarketplaceSources: (sources: string[]) =>
    apiFetch<import("../types").PluginMarketplaceResponse>("/api/plugins/marketplace/sources", {
      method: "PUT",
      body: JSON.stringify({ sources }),
    }),
  installPlugin: (payload: import("../types").PluginInstallPayload) =>
    apiFetch<{
      ok: boolean;
      installed_ids: string[];
      source_kind: string;
      repo?: string | null;
      version?: string | null;
      sha256?: string;
      install_dir: string;
      plugins: PluginInfo[];
    }>("/api/plugins/install", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  checkPluginUpdates: () =>
    apiFetch<{
      ok: boolean;
      checked: number;
      updates_available: number;
      items: Array<{
        tool_id: string;
        repo: string;
        installed_version: string;
        latest_version: string;
        update_available: boolean;
      }>;
      plugins: PluginInfo[];
    }>("/api/plugins/check-updates", {
      method: "POST",
    }),
  updatePlugin: (toolId: string) =>
    apiFetch<{
      ok: boolean;
      installed_ids: string[];
      version?: string | null;
      plugins: PluginInfo[];
    }>(`/api/plugins/${encodeURIComponent(toolId)}/update`, {
      method: "POST",
    }),
  scaffoldPlugin: (payload: import("../types").PluginScaffoldPayload) =>
    apiFetch<{
      ok: boolean;
      plugin_id: string;
      label: string;
      template: string;
      target_dir: string;
      created_files: string[];
      registered_ids: string[];
      project_id?: string | null;
      plugins: PluginInfo[];
      projects?: import("../types").ProjectInfo[];
    }>("/api/plugins/scaffold", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  packPlugin: (path: string, outZip?: string) =>
    apiFetch<import("../types").PluginPackResponse>("/api/plugins/pack", {
      method: "POST",
      body: JSON.stringify({ path, out_zip: outZip || undefined }),
    }),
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
  getHarnessTree: (workflowId?: string) => {
    const qs = workflowId ? `?workflow_id=${encodeURIComponent(workflowId)}` : "";
    return apiFetch<any>(`/api/harness/tree${qs}`);
  },
  evolveRun: (
    runId: string,
    opts?: {
      mode?: "parallel" | "sequential";
      k?: number;
      provider_id?: string | null;
      dry_run?: boolean;
      verifier_cmd?: string | null;
    }
  ) =>
    apiFetch<{ ledger: import("../types").EvoLedger; proposal?: ProposalRecord | null; diff: any; model_calls: number }>(
      `/api/runs/${encodeURIComponent(runId)}/evolve`,
      {
        method: "POST",
        body: JSON.stringify(opts || {}),
      }
    ),
  getRunHarnessLedger: (runId: string) =>
    apiFetch<import("../types").EvoLedger | { exists: false; ledger: null }>(
      `/api/runs/${encodeURIComponent(runId)}/harness-ledger`
    ),

  // Multi-Project Program Orchestration & Executive Board Review
  listPrograms: () =>
    apiFetch<{ programs: import("../types").ProgramSummary[] }>("/api/programs"),
  createProgram: (body: {
    title: string;
    goal?: string;
    project_ids: string[];
    director_provider_id?: string | null;
    orchestrator_profile_id?: string | null;
    shared_invariants?: string[];
    cross_interface_change?: boolean;
    access_mode?: string;
    workflow_id?: string | null;
    budget_max_tokens?: number;
    budget_timeout_sec?: number;
  }) =>
    apiFetch<import("../types").ProgramDetail>("/api/programs", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getProgram: (programId: string) =>
    apiFetch<import("../types").ProgramDetail>(`/api/programs/${encodeURIComponent(programId)}`),
  deleteProgram: (programId: string) =>
    apiFetch<{ ok: boolean; deleted: boolean }>(`/api/programs/${encodeURIComponent(programId)}`, {
      method: "DELETE",
    }),
  dispatchProgram: (
    programId: string,
    opts?: { provider_id?: string | null; unit_ids?: string[]; extra_instruction?: string }
  ) =>
    apiFetch<import("../types").ProgramDetail>(
      `/api/programs/${encodeURIComponent(programId)}/dispatch`,
      {
        method: "POST",
        body: JSON.stringify(opts || {}),
      }
    ),
  conveneProgramBoard: (
    programId: string,
    body: {
      topic: string;
      context_note?: string;
      trigger_reason?: string;
      cross_project_interface?: boolean;
      force_human_gate?: boolean;
      provider_id?: string | null;
      roles?: string[];
    }
  ) =>
    apiFetch<import("../types").BoardReview>(
      `/api/programs/${encodeURIComponent(programId)}/board`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    ),
  decideProgramBoard: (
    programId: string,
    reviewId: string,
    body: { selected_option_id?: string; approve: boolean; note?: string }
  ) =>
    apiFetch<import("../types").BoardReview>(
      `/api/programs/${encodeURIComponent(programId)}/board/${encodeURIComponent(reviewId)}/decide`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    ),
  evolveProgram: (
    programId: string,
    opts?: { mode?: "parallel" | "sequential"; k?: number; provider_id?: string | null; dry_run?: boolean }
  ) =>
    apiFetch<{
      ok: boolean;
      program_id: string;
      source_run_id?: string | null;
      memory_id?: string | null;
      tree_hash?: string | null;
      ledger?: import("../types").EvoLedger | null;
      proposal?: ProposalRecord | null;
      summary: string;
    }>(`/api/programs/${encodeURIComponent(programId)}/evolve`, {
      method: "POST",
      body: JSON.stringify(opts || {}),
    }),
  listLocks: () => apiFetch<import("../types").LockRecord[]>("/api/locks"),
  acquireLock: (body: {
    resource: string;
    owner?: string;
    reason?: string;
    ttl_seconds?: number;
    force?: boolean;
  }) =>
    apiFetch<{ acquired: boolean; lock?: import("../types").LockRecord; error?: string }>("/api/locks", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  renewLock: (resource: string, ttlSeconds = 1800) =>
    apiFetch<{ renewed: boolean; lock?: import("../types").LockRecord }>("/api/locks/renew", {
      method: "POST",
      body: JSON.stringify({ resource, ttl_seconds: ttlSeconds }),
    }),
  pruneLocks: () =>
    apiFetch<{ pruned: number }>("/api/locks/prune", {
      method: "POST",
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
  getUsageAnalytics: (days = 140) => {
    const tzOffsetMin = -new Date().getTimezoneOffset();
    return apiFetch<UsageAnalyticsResponse>(
      `/api/usage/analytics?days=${encodeURIComponent(String(days))}&tz_offset_min=${encodeURIComponent(String(tzOffsetMin))}`
    );
  },
  getUsagePricing: () => apiFetch<UsagePricingConfig>("/api/usage/pricing"),
  saveUsagePricing: (payload: Partial<UsagePricingConfig>) =>
    apiFetch<{ ok: boolean; pricing_config: UsagePricingConfig }>("/api/usage/pricing", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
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
  getInbox: () =>
    apiFetch<{ items: InboxItem[]; total: number; privacy_enabled?: boolean }>("/api/inbox"),

  dismissInboxAlert: (opts?: { bot_run_id?: string; all_alerts?: boolean }) =>
    apiFetch<{ ok: boolean; dismissed: number }>("/api/inbox/dismiss", {
      method: "POST",
      body: JSON.stringify(opts || { all_alerts: true }),
    }),

  // E3: Mobile Inbox Remote Access (LAN / Tailscale opt-in)
  getRemoteAccessStatus: () =>
    apiFetch<{
      enabled: boolean;
      bind_mode: "loopback" | "lan" | "tailscale";
      remote_port?: number | null;
      active_bind_addr?: string | null;
      local_port: number;
      default_lan_ip?: string | null;
      lan_ips: string[];
      tailscale_ips: string[];
      mobile_token_active: boolean;
      token_preview: string;
      token_created_at?: string | null;
      pairing_url: string;
      loopback_preview_url: string;
      listener_error?: string | null;
    }>("/api/remote-access/status"),
  updateRemoteAccessConfig: (body: {
    enabled?: boolean;
    bind_mode?: "loopback" | "lan" | "tailscale";
    remote_port?: number | null;
  }) =>
    apiFetch<{
      enabled: boolean;
      bind_mode: "loopback" | "lan" | "tailscale";
      remote_port?: number | null;
      active_bind_addr?: string | null;
      local_port: number;
      default_lan_ip?: string | null;
      lan_ips: string[];
      tailscale_ips: string[];
      mobile_token_active: boolean;
      token_preview: string;
      token_created_at?: string | null;
      pairing_url: string;
      loopback_preview_url: string;
      listener_error?: string | null;
    }>("/api/remote-access/config", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  rotateRemoteAccessToken: () =>
    apiFetch<any>("/api/remote-access/rotate-token", { method: "POST" }),
  revokeRemoteAccessTokens: () =>
    apiFetch<any>("/api/remote-access/revoke", { method: "POST" }),

  // E5: Lazy On-Demand ConPTY Terminal Drawer
  listPtySessions: () =>
    apiFetch<{
      sessions: Array<{
        session_id: string;
        pid: number;
        cwd: string;
        shell: string;
        cols: number;
        rows: number;
        alive: boolean;
      }>;
    }>("/api/pty/sessions"),
  spawnPtySession: (body: {
    project_id?: string;
    worktree_path?: string;
    cols?: number;
    rows?: number;
    shell?: string;
  }) =>
    apiFetch<{
      ok: boolean;
      session: {
        session_id: string;
        pid: number;
        cwd: string;
        shell: string;
        cols: number;
        rows: number;
        alive: boolean;
      };
    }>("/api/pty/sessions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  sendPtyInput: (sessionId: string, data: string) =>
    apiFetch<{ ok: boolean }>(`/api/pty/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: "POST",
      body: JSON.stringify({ data }),
    }),
  resizePtySession: (sessionId: string, cols: number, rows: number) =>
    apiFetch<{ ok: boolean }>(`/api/pty/sessions/${encodeURIComponent(sessionId)}/resize`, {
      method: "POST",
      body: JSON.stringify({ cols, rows }),
    }),
  killPtySession: (sessionId: string) =>
    apiFetch<{ ok: boolean; killed: boolean }>(
      `/api/pty/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" }
    ),
  listProjects: async () => {
    const nativeRes = await invokeRustListProjects<{ projects: ProjectInfo[] }>();
    if (nativeRes) return nativeRes;
    return apiFetch<{ projects: ProjectInfo[] }>("/api/projects");
  },
  addProject: (body: {
    path: string;
    name?: string;
    description?: string;
    default_branch?: string;
    extra_folders?: string[];
    disabled_mcp_servers?: string[];
    disabled_skills?: string[];
    disabled_plugins?: string[];
    rules_note?: string;
  }) =>
    apiFetch<{ ok: boolean; project: ProjectInfo }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateProject: (
    projectId: string,
    body: {
      name?: string;
      description?: string;
      path?: string;
      default_branch?: string;
      extra_folders?: string[];
      disabled_mcp_servers?: string[];
      disabled_skills?: string[];
      disabled_plugins?: string[];
      rules_note?: string;
    }
  ) =>
    apiFetch<{ ok: boolean; project: ProjectInfo }>(
      `/api/projects/${encodeURIComponent(projectId)}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      }
    ),
  deleteProject: (projectId: string) =>
    apiFetch<{ ok: boolean; deleted_id: string }>(
      `/api/projects/${encodeURIComponent(projectId)}`,
      { method: "DELETE" }
    ),
  getProjectCapabilities: (projectId: string) =>
    apiFetch<ProjectCapabilitiesResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/capabilities`
    ),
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
  listProjectBranches: (projectId: string, worktreePath?: string) => {
    const qs = worktreePath ? `?worktree_path=${encodeURIComponent(worktreePath)}` : "";
    return apiFetch<{
      project_id: string;
      current_branch: string;
      active_path: string;
      primary_path: string;
      branches: Array<{
        name: string;
        current: boolean;
        short_sha: string;
        worktree_path?: string | null;
      }>;
      worktrees: Array<{
        path: string;
        branch?: string;
        head?: string;
        is_primary?: boolean;
      }>;
    }>(`/api/projects/${encodeURIComponent(projectId)}/git/branches${qs}`);
  },
  checkoutProjectBranch: (
    projectId: string,
    body: { branch: string; create?: boolean; worktree_path?: string }
  ) =>
    apiFetch<{
      ok: boolean;
      project_id: string;
      branch: string;
      path: string;
      created: boolean;
    }>(`/api/projects/${encodeURIComponent(projectId)}/git/checkout`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getProjectDiff: (projectId: string, worktreePath?: string) => {
    const qs = worktreePath ? `?worktree_path=${encodeURIComponent(worktreePath)}` : "";
    return apiFetch<{ diff: string; status_lines: string[]; truncated: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/diff${qs}`
    );
  },
  listProjectFiles: (
    projectId: string,
    opts?: { q?: string; worktreePath?: string; limit?: number },
    init?: RequestInit
  ) => {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.worktreePath) qs.set("worktree_path", opts.worktreePath);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      project_id: string;
      cwd: string;
      files: Array<{ path: string; name: string; dir: string; language: string }>;
    }>(`/api/projects/${encodeURIComponent(projectId)}/files${suffix}`, init);
  },
  listProjectDiffFiles: (projectId: string, worktreePath?: string) => {
    const qs = worktreePath ? `?worktree_path=${encodeURIComponent(worktreePath)}` : "";
    return apiFetch<{
      project_id: string;
      cwd: string;
      branch?: string;
      staged_count?: number;
      files: Array<{
        path: string;
        status: "M" | "A" | "D" | "R" | "?";
        staged?: boolean;
        unstaged?: boolean;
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
  gitStageFiles: (
    projectId: string,
    body: { paths?: string[]; unstage?: boolean; worktree_path?: string }
  ) =>
    apiFetch<{
      ok: boolean;
      action: "staged" | "unstaged";
      paths: string[];
      staged_count: number;
      staged_files: string[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/git/stage`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  gitCommit: (
    projectId: string,
    body: { message: string; stage_all?: boolean; worktree_path?: string }
  ) =>
    apiFetch<{
      ok: boolean;
      commit_hash: string;
      commit_full_hash: string;
      branch: string;
      message: string;
      summary: string;
      changed_files: string[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/git/commit`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  gitSuggestCommitMessage: (
    projectId: string,
    worktreePath?: string,
    opts?: { draft?: string; providerId?: string; useAi?: boolean }
  ) =>
    apiFetch<{
      message: string;
      from_staged: boolean;
      files: string[];
      source?: "ai" | "heuristic";
      mode?: "polish" | "generate";
      provider_id?: string | null;
      fallback_reason?: string | null;
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/suggest-commit-message`,
      {
        method: "POST",
        body: JSON.stringify({
          ...(worktreePath ? { worktree_path: worktreePath } : {}),
          ...(opts?.draft !== undefined ? { draft: opts.draft } : {}),
          ...(opts?.providerId ? { provider_id: opts.providerId } : {}),
          ...(opts?.useAi !== undefined ? { use_ai: opts.useAi } : {}),
        }),
      }
    ),
  gitMergeWorktree: (
    projectId: string,
    body: {
      worktree_path: string;
      target_branch?: string;
      strategy?: "ff-only" | "squash" | "merge";
      commit_message?: string;
      dry_run?: boolean;
      remove_worktree?: boolean;
    }
  ) =>
    apiFetch<{
      ok: boolean;
      dry_run: boolean;
      can_merge: boolean;
      strategy: string;
      source_branch: string;
      target_branch: string;
      worktree_path?: string;
      commit_hash?: string;
      ahead_commits: number;
      changed_files: string[];
      can_ff?: boolean;
      has_conflicts?: boolean;
      conflict_files?: string[];
      worktree_dirty_files?: string[];
      target_dirty_files?: string[];
      blockers?: string[];
      removed_worktree?: boolean;
      deleted_branch?: boolean;
      cleanup_warning?: string | null;
    }>(`/api/projects/${encodeURIComponent(projectId)}/git/worktree/merge`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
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
      disabled_mcp_servers?: string[];
      attachments?: import("../types").ChatAttachment[];
      auto_title?: boolean;
      config_overrides?: Record<string, string>;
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
  getProviderConfigOptions: (
    providerId: string,
    opts?: { probe?: boolean; refresh?: boolean; cwd?: string; model?: string; signal?: AbortSignal }
  ) => {
    const qs = new URLSearchParams();
    if (opts?.probe !== undefined) qs.set("probe", opts.probe ? "true" : "false");
    if (opts?.refresh) qs.set("refresh", "true");
    if (opts?.cwd) qs.set("cwd", opts.cwd);
    if (opts?.model) qs.set("model", opts.model);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      ok: boolean;
      provider_id: string;
      config_options: import("../components/AgentComposer").ConfigOptionItem[];
      source: string;
    }>(`/api/supervisor/providers/${encodeURIComponent(providerId)}/config-options${suffix}`, {
      signal: opts?.signal,
    });
  },
  searchThreadMessages: (
    q: string,
    opts?: { projectId?: string; scopeKind?: string; limit?: number; signal?: AbortSignal }
  ) => {
    const params = new URLSearchParams({ q });
    if (opts?.projectId) params.set("project_id", opts.projectId);
    if (opts?.scopeKind) params.set("scope_kind", opts.scopeKind);
    if (opts?.limit) params.set("limit", String(opts.limit));
    return apiFetch<{
      query: string;
      hits: Array<{
        event_id: number;
        session_id: string;
        seq: number;
        role: "user" | "assistant" | string;
        thread_title: string;
        project_id?: string | null;
        provider_id: string;
        snippet: string;
        created_at: string;
      }>;
    }>(`/api/threads/search-messages?${params.toString()}`, {
      signal: opts?.signal,
    });
  },
  renameThread: async (sessionId: string, title: string) => {
    const nativeRes = await invokeRustRenameThread<{ session: SupervisorSessionSummary }>(sessionId, title);
    if (nativeRes) return nativeRes;
    return apiFetch<{ session: SupervisorSessionSummary }>(`/api/threads/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  },
  generateThreadTitle: (sessionId: string) =>
    apiFetch<{ title: string; session: SupervisorSessionSummary }>(
      `/api/threads/${encodeURIComponent(sessionId)}/generate-title`,
      { method: "POST" }
    ),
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
  getUpdateStatus: () => apiFetch<import("../types").AppUpdateStatus>("/api/updates/status"),
  checkForUpdates: (opts?: { auto_download?: boolean; ignore_skipped?: boolean }) =>
    apiFetch<import("../types").AppUpdateStatus>("/api/updates/check", {
      method: "POST",
      body: JSON.stringify(opts || {}),
    }),
  downloadUpdate: () =>
    apiFetch<import("../types").AppUpdateStatus>("/api/updates/download", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  cancelUpdateDownload: () =>
    apiFetch<import("../types").AppUpdateStatus>("/api/updates/cancel", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  installUpdate: (opts?: { silent?: boolean }) =>
    apiFetch<import("../types").InstallUpdateResponse>("/api/updates/install", {
      method: "POST",
      body: JSON.stringify(opts || {}),
    }),
  revealUpdatePackage: () =>
    apiFetch<{ ok: boolean; path: string }>("/api/updates/reveal", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  updateUpdateConfig: (patch: import("../types").AppUpdateConfigPatch) =>
    apiFetch<import("../types").AppUpdateStatus>("/api/updates/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  getPrivacyAudit: (limit = 100) =>
    apiFetch<import("../types").PrivacyAuditResponse>(`/api/privacy/audit?limit=${limit}`),
  clearPrivacyAudit: () =>
    apiFetch<{ ok: boolean }>("/api/privacy/audit", { method: "DELETE" }),
  testPrivacySample: (text: string) =>
    apiFetch<import("../types").PrivacyTestResult>("/api/privacy/test", {
      method: "POST",
      body: JSON.stringify({ text }),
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
  listBackgroundTasks: (sessionId?: string) => {
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
    return apiFetch<{
      ok: boolean;
      tasks: import("../types").BackgroundTaskItem[];
      running_count: number;
    }>(`/api/bg-tasks${qs}`);
  },
  startBackgroundTask: (body: {
    command: string;
    title?: string;
    cwd?: string;
    project_id?: string;
    session_id?: string;
    is_daemon?: boolean;
  }) =>
    apiFetch<{ ok: boolean; task: import("../types").BackgroundTaskItem }>("/api/bg-tasks", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getBackgroundTaskLogs: (taskId: string, tail = 120) =>
    apiFetch<{
      ok: boolean;
      task: import("../types").BackgroundTaskItem;
      lines: string[];
      text: string;
    }>(`/api/bg-tasks/${encodeURIComponent(taskId)}/logs?tail=${encodeURIComponent(String(tail))}`),
  stopBackgroundTask: (taskId: string) =>
    apiFetch<{ ok: boolean; task: import("../types").BackgroundTaskItem }>(
      `/api/bg-tasks/${encodeURIComponent(taskId)}/stop`,
      { method: "POST", body: JSON.stringify({}) }
    ),
  deleteBackgroundTask: (taskId: string) =>
    apiFetch<{ ok: boolean; removed: boolean }>(
      `/api/bg-tasks/${encodeURIComponent(taskId)}`,
      { method: "DELETE" }
    ),
  clearFinishedBackgroundTasks: (sessionId?: string) =>
    apiFetch<{ ok: boolean; removed_count: number }>("/api/bg-tasks/clear", {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId || undefined }),
    }),
  listDelegations: (parentSessionId?: string, limit = 80) => {
    const params = new URLSearchParams();
    if (parentSessionId) params.set("parent_session_id", parentSessionId);
    if (limit) params.set("limit", String(limit));
    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<{
      ok: boolean;
      delegations: import("../types").DelegationItem[];
      running_count: number;
      total_count: number;
    }>(`/api/delegations${qs}`);
  },
  stopDelegation: (delegationId: string, subSessionId?: string) =>
    apiFetch<{
      ok: boolean;
      delegation_id: string;
      sub_session_id?: string | null;
    }>(`/api/delegations/${encodeURIComponent(delegationId)}/stop`, {
      method: "POST",
      body: JSON.stringify(subSessionId ? { sub_session_id: subSessionId } : {}),
    }),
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
    multi_agent_approval_enabled?: boolean;
    ui_locale?: string;
  };
  memory_extraction?: import("../types").MemoryExtractionConfig;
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
    sandbox?: import("../types").SandboxCapabilities;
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

export interface UsageDailyPoint {
  date: string;
  weekday: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  total_tokens: number;
  cost_usd: number;
  cache_savings_usd: number;
  turns: number;
  sessions: number;
  by_model?: Record<
    string,
    {
      total_tokens: number;
      billable_tokens: number;
      cost_usd: number;
    }
  >;
}

export interface UsageModelBreakdown {
  provider_id: string;
  model_id: string;
  display_model: string;
  pricing_tier_id: string;
  pricing_tier_label: string;
  input_per_m: number;
  cache_read_per_m: number;
  cache_write_per_m: number;
  output_per_m: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  total_tokens: number;
  cache_hit_pct: number;
  cost_usd: number;
  cache_savings_usd: number;
  sessions: number;
  share_pct: number;
}

export interface UsageWindowSummary {
  days: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  total_tokens: number;
  cost_usd: number;
  cache_savings_usd: number;
  cache_hit_pct: number;
  turns: number;
  sessions: number;
  active_days: number;
  current_streak_days: number;
  peak_day_date: string;
  peak_day_tokens: number;
  peak_day_cost_usd: number;
}

export interface CustomModelRate {
  pattern: string;
  label: string;
  input_per_m: number;
  cache_read_per_m: number;
  cache_write_per_m?: number;
  output_per_m: number;
}

export interface UsagePricingConfig {
  currency: "USD" | "CNY";
  usd_to_cny: number;
  daily_token_budget: number;
  daily_cost_budget_usd: number;
  custom_rates: CustomModelRate[];
  builtin_tiers?: Array<{
    id: string;
    label: string;
    input_per_m: number;
    cache_read_per_m: number;
    cache_write_per_m: number;
    output_per_m: number;
  }>;
}

export interface UsageAnalyticsResponse {
  generated_at: number;
  window_days: number;
  tz_offset_min: number;
  today: UsageDailyPoint & {
    daily_token_budget: number;
    daily_cost_budget_usd: number;
  };
  summary_7d: UsageWindowSummary;
  summary_30d: UsageWindowSummary;
  summary_90d: UsageWindowSummary;
  summary_window: UsageWindowSummary;
  daily: UsageDailyPoint[];
  by_model_7d: UsageModelBreakdown[];
  by_model_30d: UsageModelBreakdown[];
  by_model_90d: UsageModelBreakdown[];
  by_model_window: UsageModelBreakdown[];
  pricing_config: UsagePricingConfig;
}
