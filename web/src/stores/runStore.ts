import { create } from "zustand";
import { api, appendAuthToken, waitForBackendReady } from "../api/client";
import type { BotInfo, BotRunInfo, OverviewData, RunRecord, RunSummary } from "../types";
import { notifyDesktop } from "../utils/desktopNotify";
import { normalizeRunLogEntry } from "../utils/runLogs";
import { formatPermissionNotificationLabel } from "../utils/toolCallDescribe";
import { useWorkbenchStore } from "./workbenchStore";

const seenWaitingHumanRuns = new Set<string>();
let seededWaitingHumanRuns = false;

export interface FsPickerRequest {
  title: string;
  initialPath?: string;
  mode: "any" | "file" | "dir";
  accept?: string[];
  onPick: (path: string) => void;
}

export interface ToastOptions {
  actionLabel?: string;
  onAction?: () => void;
  duration?: number;
}

export interface ToastItem {
  id: number;
  text: string;
  tone: "info" | "ok" | "error";
  duration: number;
  actionLabel?: string;
  onAction?: () => void;
}

interface RunState {
  overview: OverviewData | null;
  overviewError: string | null;
  runs: RunSummary[];
  runsTotal: number;
  bots: BotInfo[];
  botFeed: BotRunInfo[];
  runSearch: string;
  activeRun: RunRecord | null;
  viewMode: "local" | "ai";
  sseConnected: boolean;
  toast: ToastItem | null;
  toasts: ToastItem[];
  launchWorkflowId: string | null;
  skillImportOpen: boolean;
  fsPicker: FsPickerRequest | null;
  focusedBotId: string | null;
  liveNodeSessions: Record<string, string>; // key = `${run_id}:${step_id}` -> session_id

  showToast: (text: string, tone?: "info" | "ok" | "error", opts?: ToastOptions) => void;
  dismissToast: (id: number) => void;
  setViewMode: (mode: "local" | "ai") => void;
  setRunSearch: (q: string) => void;
  openLaunchModal: (workflowId: string | null) => void;
  setSkillImportOpen: (open: boolean) => void;
  openFsPicker: (req: FsPickerRequest | null) => void;
  focusBot: (botId: string | null) => void;

  refreshOverview: () => Promise<OverviewData | null>;
  refreshInboxCount: () => Promise<number>;
  refreshRuns: () => Promise<void>;
  refreshBots: () => Promise<void>;
  toggleBotEnabled: (botId: string, enabled: boolean) => Promise<boolean>;
  selectRun: (runId: string) => Promise<RunRecord | null>;
  startRun: (workflowId: string, params: Record<string, unknown>, triggerSource?: string) => Promise<RunRecord | null>;
  approveGate: (
    runId: string,
    decision: "approve" | "rework" | "reject",
    note?: string,
    editedData?: Record<string, unknown>
  ) => Promise<RunRecord | null>;
  retryRun: (runId: string, paramPatch: Record<string, unknown>, diagnosis?: string) => Promise<void>;
  cancelRun: (runId: string) => Promise<void>;
  rerunFromStep: (runId: string, stepId: string) => Promise<void>;
  deleteRun: (runId: string) => Promise<void>;
  reloadWorkflows: () => Promise<void>;
  connectEvents: () => () => void;
  reconnectEvents: () => void;
}

let nextToastId = 1;
let refreshDebounce: ReturnType<typeof setTimeout> | null = null;
let inboxRefreshDebounce: ReturnType<typeof setTimeout> | null = null;
let threadRefreshDebounce: ReturnType<typeof setTimeout> | null = null;
let delegationRefreshDebounce: ReturnType<typeof setTimeout> | null = null;
let activeEventReconnect: (() => void) | null = null;

export const useRunStore = create<RunState>((set, get) => ({
  overview: null,
  overviewError: null,
  runs: [],
  runsTotal: 0,
  bots: [],
  botFeed: [],
  runSearch: "",
  activeRun: null,
  viewMode: "local",
  sseConnected: false,
  toast: null,
  toasts: [],
  launchWorkflowId: null,
  skillImportOpen: false,
  fsPicker: null,
  focusedBotId: null,
  liveNodeSessions: {},

  showToast: (text, tone = "info", opts) => {
    const id = nextToastId++;
    const duration = opts?.duration ?? (opts?.onAction ? 5200 : tone === "error" ? 4800 : 3200);
    const item: ToastItem = {
      id,
      text,
      tone,
      duration,
      actionLabel: opts?.actionLabel,
      onAction: opts?.onAction,
    };
    set((s) => {
      const filtered = s.toasts.filter((t) => t.text !== text);
      const next = [...filtered, item].slice(-4);
      return { toasts: next, toast: item };
    });
  },

  dismissToast: (id) => {
    set((s) => {
      const next = s.toasts.filter((t) => t.id !== id);
      return { toasts: next, toast: next[next.length - 1] || null };
    });
  },

  setViewMode: (viewMode) => {
    set({ viewMode });
    const active = get().activeRun;
    if (active) void get().selectRun(active.run_id);
  },

  setRunSearch: (runSearch) => {
    set({ runSearch });
    void get().refreshRuns();
  },

  openLaunchModal: (launchWorkflowId) => set({ launchWorkflowId }),
  setSkillImportOpen: (skillImportOpen) => set({ skillImportOpen }),
  openFsPicker: (fsPicker) => set({ fsPicker }),
  focusBot: (focusedBotId) => set({ focusedBotId }),

  refreshOverview: async () => {
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const ov = await api.getOverview();
        set({ overview: ov, overviewError: null });
        return ov;
      } catch (err) {
        lastErr = err;
        console.warn(`[Orlo] refreshOverview attempt ${attempt + 1} failed:`, err);
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        }
      }
    }
    const msg = lastErr?.message || "请检查本地后端";
    set({ overviewError: msg });
    get().showToast(`加载引擎与插件状态失败：${msg}`, "error");
    return null;
  },

  refreshInboxCount: async () => {
    try {
      const res = await api.getInbox();
      const nextCount = typeof res.total === "number" ? res.total : (res.items?.length ?? 0);
      set((s) =>
        s.overview && s.overview.inbox_count !== nextCount
          ? { overview: { ...s.overview, inbox_count: nextCount } }
          : s
      );
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("wf:inbox-items-synced", { detail: res }));
      }
      return nextCount;
    } catch {
      return get().overview?.inbox_count || 0;
    }
  },

  refreshRuns: async () => {
    try {
      const q = get().runSearch.trim();
      const res = await api.listRunSummaries({ limit: 40, search: q || undefined });
      const items = res.items || [];
      if (!q) {
        if (!seededWaitingHumanRuns) {
          for (const r of items) {
            if (r.status === "WAITING_HUMAN") {
              seenWaitingHumanRuns.add(`${r.run_id}:${r.current_step_id || ""}`);
            }
          }
          seededWaitingHumanRuns = true;
        } else {
          for (const r of items) {
            if (r.status !== "WAITING_HUMAN") continue;
            const key = `${r.run_id}:${r.current_step_id || ""}`;
            if (seenWaitingHumanRuns.has(key)) continue;
            seenWaitingHumanRuns.add(key);
            void notifyDesktop(
              "Orlo · 待人工审批 (L2)",
              `工作流「${r.workflow_name || r.workflow_id}」正等待人工确认（点击前往待办审批）`,
              {
                eventKind: "gateWait",
                dedupeKey: `gate:${key}`,
                navigateTo: {
                  kind: "inbox",
                  filter: "waiting_human",
                  runId: r.run_id,
                },
              }
            );
          }
        }
      }
      set({ runs: items, runsTotal: res.total || 0 });
    } catch {
      // non-fatal
    }
  },

  refreshBots: async () => {
    const [bRes, fRes] = await Promise.allSettled([
      api.listBots(),
      api.listBotFeed({ limit: 80 }),
    ]);
    const patch: Partial<RunState> = {};
    if (bRes.status === "fulfilled") patch.bots = bRes.value.bots || [];
    if (fRes.status === "fulfilled") patch.botFeed = fRes.value.feed || [];
    if (Object.keys(patch).length > 0) set(patch);
  },

  toggleBotEnabled: async (botId, enabled) => {
    const prev = get().bots;
    set({
      bots: prev.map((b) =>
        b.id === botId ? { ...b, enabled, effective_enabled: enabled, runtime_status: enabled ? "watching" : "paused" } : b
      ),
    });
    try {
      await api.toggleBot(botId, enabled);
      void get().refreshBots();
      void get().refreshOverview();
      get().showToast(enabled ? "已启用自动化 Bot" : "已暂停自动化 Bot", "ok");
      return true;
    } catch (err: any) {
      set({ bots: prev });
      get().showToast(err?.message || "切换 Bot 状态失败", "error");
      return false;
    }
  },

  selectRun: async (runId) => {
    try {
      const [run, sessRes] = await Promise.all([
        api.getRun(runId, get().viewMode),
        api.listRunSessions(runId).catch(() => null),
      ]);
      const nextSessions = { ...get().liveNodeSessions };
      for (const s of sessRes?.sessions || []) {
        if (s.step_id && s.step_id !== "__run_tracker__" && s.session_id) {
          if (!nextSessions[`${run.run_id}:${s.step_id}`]) {
            nextSessions[`${run.run_id}:${s.step_id}`] = String(s.session_id);
          }
        }
      }
      for (const st of run.steps || []) {
        const sid = st.output?.session_id || st.suspend_payload?.snapshot?.session_id;
        if (sid) nextSessions[`${run.run_id}:${st.step_id}`] = String(sid);
      }
      set({ activeRun: run, liveNodeSessions: nextSessions });
      return run;
    } catch (err: any) {
      get().showToast(err?.message || "读取运行记录失败", "error");
      return null;
    }
  },

  startRun: async (workflowId, params, triggerSource) => {
    try {
      const run = await api.startRun(workflowId, params, true, triggerSource);
      set({ activeRun: run, launchWorkflowId: null });
      void get().refreshRuns();
      get().showToast(`已启动运行 ${run.run_id}`, "ok");
      return run;
    } catch (err: any) {
      get().showToast(err?.message || "启动失败", "error");
      return null;
    }
  },

  approveGate: async (runId, decision, note = "", editedData) => {
    try {
      const run = await api.approveGate(runId, {
        decision,
        note,
        edited_data: editedData,
        background: decision !== "reject",
      });
      await get().selectRun(runId);
      void get().refreshRuns();
      void get().refreshInboxCount();
      const label = decision === "approve" ? "已批准放行" : decision === "rework" ? "已打回重做" : "已拒绝中止";
      get().showToast(label, "ok");
      return run;
    } catch (err: any) {
      get().showToast(err?.message || "操作失败", "error");
      return null;
    }
  },

  retryRun: async (runId, paramPatch, diagnosis = "") => {
    try {
      await api.retryRun(runId, paramPatch, diagnosis, true);
      await get().selectRun(runId);
      void get().refreshRuns();
      get().showToast("已恢复并继续执行", "ok");
    } catch (err: any) {
      get().showToast(err?.message || "恢复失败", "error");
    }
  },

  cancelRun: async (runId) => {
    try {
      await api.cancelRun(runId, "Cancelled from Studio");
      await get().selectRun(runId);
      void get().refreshRuns();
      void get().refreshInboxCount();
      get().showToast("已请求中止运行", "info");
    } catch (err: any) {
      get().showToast(err?.message || "中止失败", "error");
    }
  },

  rerunFromStep: async (runId, stepId) => {
    try {
      await api.rerunFromStep(runId, stepId);
      await get().selectRun(runId);
      void get().refreshRuns();
      get().showToast(`已从 ${stepId} 重新执行`, "ok");
    } catch (err: any) {
      get().showToast(err?.message || "重跑失败", "error");
    }
  },

  deleteRun: async (runId) => {
    try {
      await api.deleteRun(runId);
      if (get().activeRun?.run_id === runId) set({ activeRun: null });
      void get().refreshRuns();
      void get().refreshInboxCount();
      get().showToast(`已删除运行 ${runId}`, "info");
    } catch (err: any) {
      get().showToast(err?.message || "删除失败", "error");
    }
  },

  reloadWorkflows: async () => {
    try {
      await api.reloadWorkflows();
      await get().refreshOverview();
      get().showToast("已热重载工作流目录", "ok");
    } catch (err: any) {
      get().showToast(err?.message || "重载失败", "error");
    }
  },

  connectEvents: () => {
    let es: EventSource | null = null;
    let closed = false;

    const scheduleInboxSync = () => {
      if (inboxRefreshDebounce) clearTimeout(inboxRefreshDebounce);
      inboxRefreshDebounce = setTimeout(() => {
        inboxRefreshDebounce = null;
        if (!closed) void get().refreshInboxCount();
      }, 60);
    };

    const onOptimisticInboxDelta = (ev: Event) => {
      if (closed) return;
      const detail = (ev as CustomEvent<{ delta?: number; reconcile?: boolean }>)?.detail;
      const delta = typeof detail?.delta === "number" ? detail.delta : 0;
      if (delta !== 0) {
        set((s) =>
          s.overview
            ? {
                overview: {
                  ...s.overview,
                  inbox_count: Math.max(0, (s.overview.inbox_count || 0) + delta),
                },
              }
            : s
        );
      }
      if (detail?.reconcile) {
        scheduleInboxSync();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("wf:inbox-optimistic-delta", onOptimisticInboxDelta);
    }

    const openStream = () => {
      if (closed) return;
      if (es) {
        es.close();
        es = null;
      }
      const nextEs = new EventSource(appendAuthToken("/api/events"));
      es = nextEs;
      nextEs.onopen = () => {
        if (!closed && es === nextEs) set({ sseConnected: true });
      };
      nextEs.onerror = () => {
        if (!closed && es === nextEs) set({ sseConnected: false });
      };

      let externalDbDebounce: ReturnType<typeof setTimeout> | null = null;
      const scheduleSync = (refreshOv = false) => {
        if (refreshDebounce) clearTimeout(refreshDebounce);
        refreshDebounce = setTimeout(() => {
          void get().refreshRuns();
          const active = get().activeRun;
          if (active) void get().selectRun(active.run_id);
          if (refreshOv) {
            void get().refreshOverview();
            void get().refreshBots();
          }
        }, 180);
      };
      const scheduleLightweightRunSync = () => {
        if (externalDbDebounce) clearTimeout(externalDbDebounce);
        externalDbDebounce = setTimeout(() => {
          externalDbDebounce = null;
          void get().refreshRuns();
          const active = get().activeRun;
          if (active) void get().selectRun(active.run_id);
        }, 1200);
      };

      nextEs.onmessage = (ev) => {
        if (closed || es !== nextEs) return;
        try {
          const msg = JSON.parse(ev.data);
          const type = msg.type;
          const payload = msg.payload || msg;

          if (type === "connected") {
            set({ sseConnected: true });
            return;
          }
          if (type === "overview_updated") {
            void get().refreshOverview();
            return;
          }
          if (type === "inbox_updated") {
            scheduleInboxSync();
            return;
          }
          if (type === "theme_updated") {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("wf:theme_updated", { detail: payload }));
            }
            return;
          }
          if (type === "memory_silent_extracted") {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("wf:memory_silent_extracted", { detail: payload }));
            }
            return;
          }
          if (type === "app_update_state") {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new CustomEvent("wf:app_update_state", { detail: payload }));
            }
            return;
          }
          if (type === "swarm_board_message" || type === "swarm_member_state") {
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("wf:swarm_board_event", {
                  detail: {
                    kind: type,
                    parent_session_id: msg.parent_session_id || payload?.parent_session_id || null,
                    payload,
                  },
                })
              );
            }
            return;
          }
          if (type === "delegation_updated") {
            if (delegationRefreshDebounce) clearTimeout(delegationRefreshDebounce);
            delegationRefreshDebounce = setTimeout(() => {
              void useWorkbenchStore.getState().refreshDelegations();
            }, 220);
            return;
          }
          if (type === "supervisor_permission") {
            const sid = typeof payload.session_id === "string" ? payload.session_id : "";
            const reqId = typeof payload.request_id === "string" ? payload.request_id : "";
            const runId = typeof payload.run_id === "string" ? payload.run_id : null;
            const toolLabel = formatPermissionNotificationLabel(payload);
            if (sid && reqId && !payload.auto_approved) {
              void notifyDesktop(
                "Orlo · 需要授权审批",
                `Agent 请求执行：${toolLabel}（点击回到审批界面）`,
                {
                  eventKind: "gateWait",
                  dedupeKey: `perm:${reqId}`,
                  navigateTo: {
                    kind: "thread_permission",
                    sessionId: sid,
                    requestId: reqId,
                    runId,
                  },
                }
              );
            }
            scheduleInboxSync();
            scheduleSync(true);
            return;
          }
          if (type === "supervisor_updated") {
            const sid = typeof payload.session_id === "string" ? payload.session_id : "";
            const st = typeof payload.status === "string" ? payload.status : "";
            const scopeKind = typeof payload.scope_kind === "string" ? payload.scope_kind : "";
            const title = typeof payload.title === "string" ? payload.title : undefined;
            if (sid && st) {
              useWorkbenchStore.getState().patchThreadStatus(sid, st, title);
            } else if (sid && title) {
              useWorkbenchStore.getState().patchThreadTitle(sid, title);
            }
            if ((get().overview?.inbox_count || 0) > 0 && st && st !== "WAITING_PERMISSION") {
              scheduleInboxSync();
            }
            if (scopeKind === "bot" || sid.startsWith("sub_")) {
              if (delegationRefreshDebounce) clearTimeout(delegationRefreshDebounce);
              delegationRefreshDebounce = setTimeout(() => {
                void useWorkbenchStore.getState().refreshDelegations();
              }, 220);
            }
            if (threadRefreshDebounce) clearTimeout(threadRefreshDebounce);
            threadRefreshDebounce = setTimeout(() => {
              void useWorkbenchStore.getState().refreshThreads();
            }, 180);
            return;
          }
          if (type === "run_log") {
            const cur = get().activeRun;
            if (cur && payload.run_id === cur.run_id && payload.entry) {
              set({
                activeRun: {
                  ...cur,
                  logs: [...cur.logs, normalizeRunLogEntry(payload.entry)],
                },
              });
            }
            return;
          }
          if (type === "node_acp_session" && payload.run_id && payload.step_id && payload.session_id) {
            set((s) => ({
              liveNodeSessions: {
                ...s.liveNodeSessions,
                [`${payload.run_id}:${payload.step_id}`]: String(payload.session_id),
              },
            }));
            return;
          }
          if (type === "workflows_updated" || type === "proposal_updated") {
            scheduleInboxSync();
            scheduleSync(true);
            return;
          }
          if (type === "bot_run_updated") {
            scheduleInboxSync();
            void get().refreshBots();
            return;
          }
          if (type === "external_db_changed") {
            scheduleLightweightRunSync();
            return;
          }
          if (type === "run_updated" || type === "run_created" || type === "run_deleted") {
            const src = String(msg.source || payload.source || "");
            const needsOverview =
              src.startsWith("plugin") ||
              src.startsWith("serialkit") ||
              src.startsWith("workflow");
            scheduleInboxSync();
            scheduleSync(needsOverview);
          }
        } catch {
          // ignore keepalive / non-json
        }
      };
    };

    const reconnect = () => {
      void waitForBackendReady().then(() => {
        if (!closed) openStream();
      });
    };
    activeEventReconnect = reconnect;
    reconnect();

    return () => {
      closed = true;
      if (inboxRefreshDebounce) {
        clearTimeout(inboxRefreshDebounce);
        inboxRefreshDebounce = null;
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("wf:inbox-optimistic-delta", onOptimisticInboxDelta);
      }
      if (activeEventReconnect === reconnect) activeEventReconnect = null;
      es?.close();
      es = null;
      set({ sseConnected: false });
    };
  },

  reconnectEvents: () => {
    activeEventReconnect?.();
  },
}));
