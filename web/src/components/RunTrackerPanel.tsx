import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Loader2,
  MessageSquare,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { EMPTY_THREAD_DRAFT, useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import type { ChatAttachment, EvoLedger, SupervisorMessage, SupervisorPermission, SupervisorSessionSummary } from "../types";
import { HarnessProbeCard } from "./HarnessProbeCard";
import {
  eventsToMessages,
  extractParamPatch,
  extractTrackerAction,
  rawEventToMessage,
  stripSpecialFences,
  type TrackerAction,
} from "../utils/supervisorEvents";
import { AgentComposer, type ConfigOptionItem, type ContextChip, type SlashCommandDef } from "./AgentComposer";
import { AgentMarkdown } from "./AgentMarkdown";
import { LiveElapsedBadge } from "./LiveElapsedBadge";
import { PermissionApprovalCard } from "./PermissionApprovalCard";
import { useSmoothStreamText } from "../utils/useSmoothStreamText";

const TRACKER_SLASH_COMMANDS: SlashCommandDef[] = [
  { cmd: "status", label: "当前进展", desc: "总结各节点状态、卡点与已产出文件", template: "总结当前运行进度、卡点与已产出文件" },
  { cmd: "why", label: "排查异常", desc: "解释自愈触发或失败报错根因", template: "分析刚才触发自愈或异常的具体原因" },
  { cmd: "rerun", label: "断点重跑", desc: "给出建议重跑节点并生成重跑动作卡", template: "如需从中间某步重跑，推荐从哪一步开始？" },
  { cmd: "review", label: "全流程复盘", desc: "总结整次运行的耗时与固化建议", template: "请对本次运行做一次全流程复盘并给出工作流改进建议" },
];

export const RunTrackerPanel: React.FC = () => {
  const activeRun = useRunStore((s) => s.activeRun);
  const runs = useRunStore((s) => s.runs);
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const selectRun = useRunStore((s) => s.selectRun);
  const rerunFromStep = useRunStore((s) => s.rerunFromStep);
  const openLaunchModal = useRunStore((s) => s.openLaunchModal);

  const activeGraph = useGraphStore((s) => s.activeGraph);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const setGraphFromSnapshot = useGraphStore((s) => s.setGraphFromSnapshot);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const runDraftKey = `run:${activeRun?.run_id || "__none__"}`;
  const runDraft =
    useWorkbenchStore((s) => s.composerDrafts[runDraftKey]) || EMPTY_THREAD_DRAFT;
  const setThreadDraftText = useWorkbenchStore((s) => s.setThreadDraftText);
  const setThreadDraftChips = useWorkbenchStore((s) => s.setThreadDraftChips);
  const setThreadDraftAttachments = useWorkbenchStore((s) => s.setThreadDraftAttachments);
  const setRunDraftText = useCallback(
    (next: string | ((prev: string) => string)) => setThreadDraftText(runDraftKey, next),
    [runDraftKey, setThreadDraftText]
  );
  const setRunDraftChips = useCallback(
    (next: ContextChip[] | ((prev: ContextChip[]) => ContextChip[])) =>
      setThreadDraftChips(runDraftKey, next),
    [runDraftKey, setThreadDraftChips]
  );
  const setRunDraftAttachments = useCallback(
    (next: ChatAttachment[] | ((prev: ChatAttachment[]) => ChatAttachment[])) =>
      setThreadDraftAttachments(runDraftKey, next),
    [runDraftKey, setThreadDraftAttachments]
  );
  const openWindow = useWindowStore((s) => s.openWindow);

  const providers = overview?.acp_providers || [];
  const defaultPid = overview?.default_provider_id || providers[0]?.provider_id || "agy-acp";

  const [providerId, setProviderId] = useState<string>("");
  const [sessionId, setSessionId] = useState<string>("");
  const [parentSession, setParentSession] = useState<SupervisorSessionSummary | null>(null);
  const [dedicatedSession, setDedicatedSession] = useState<SupervisorSessionSummary | null>(null);
  const [takeoverMode, setTakeoverMode] = useState<"main_thread" | "dedicated">("dedicated");
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [isLive, setIsLive] = useState(false);
  const [autoTrack, setAutoTrack] = useState(false);
  const [turning, setTurning] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [messages, setMessages] = useState<SupervisorMessage[]>([]);
  const [streamBuf, setStreamBuf] = useState("");
  const [thoughtBuf, setThoughtBuf] = useState("");
  const smoothStream = useSmoothStreamText(streamBuf, Boolean(streamBuf));
  const [permissions, setPermissions] = useState<SupervisorPermission[]>([]);
  const [openThoughts, setOpenThoughts] = useState<Record<number, boolean>>({});
  const [lastPrompt, setLastPrompt] = useState("");
  const [evoLedger, setEvoLedger] = useState<EvoLedger | null>(null);
  const [evolving, setEvolving] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!providerId && defaultPid) setProviderId(defaultPid);
  }, [defaultPid, providerId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, streamBuf, permissions, turning]);

  useEffect(() => {
    setSessionId("");
    setParentSession(null);
    setDedicatedSession(null);
    setTakeoverMode("dedicated");
    setIsLive(false);
    setAutoTrack(false);
    setConfigOptions([]);
    setMessages([]);
    setStreamBuf("");
    setThoughtBuf("");
    setPermissions([]);
    if (!activeRun?.run_id) return;

    let cancelled = false;
    setEvoLedger(null);
    void api
      .getRunHarnessLedger(activeRun.run_id)
      .then((l) => {
        if (!cancelled && l && "ledger_id" in l && l.ledger_id) {
          setEvoLedger(l);
        }
      })
      .catch(() => {
        // ledger may not exist yet for this run
      });
    void api.listRunSessions(activeRun.run_id).then((res) => {
      if (cancelled) return;
      const list = res.sessions || [];
      const tracker = list.find((s: any) => s.step_id === "__run_tracker__") || null;
      const parent = res.parent_session || null;
      setParentSession(parent);
      setDedicatedSession(tracker);
      if (tracker) {
        setTakeoverMode("dedicated");
        setSessionId(tracker.session_id);
        setProviderId(tracker.provider_id);
        setIsLive(Boolean((tracker as any).is_live));
        setAutoTrack(Boolean((tracker as any).auto_track));
      } else if (parent) {
        // Run was invoked from a main thread -> let main thread take over monitoring directly
        setTakeoverMode("main_thread");
        setSessionId(parent.session_id);
        setProviderId(parent.provider_id);
        setIsLive(Boolean((parent as any).is_live));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeRun?.run_id, activeRun?.status]);

  useEffect(() => {
    if (!sessionId) return;
    const es = new EventSource(appendAuthToken(`/api/supervisor/sessions/${encodeURIComponent(sessionId)}/stream`));
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") {
          const s = msg.session || {};
          setIsLive(Boolean(s.is_live));
          setAutoTrack(Boolean(s.auto_track));
          setConfigOptions(s.config_options || []);
          setTurning(s.status === "RUNNING");
          setPermissions(s.pending_permissions || []);
          setMessages(eventsToMessages(msg.events));
          setStreamBuf("");
          setThoughtBuf("");
          return;
        }
        if (msg.type === "delta" && msg.text) {
          setTurning(true);
          if (msg.channel === "thought") setThoughtBuf((prev) => prev + String(msg.text));
          else setStreamBuf((prev) => prev + String(msg.text));
          return;
        }
        if (msg.type === "event" && msg.event) {
          const parsed = rawEventToMessage(msg.event);
          if (msg.event.kind === "assistant_message") setStreamBuf("");
          if (msg.event.kind === "assistant_thought") setThoughtBuf("");
          if (msg.event.kind === "permission_decision" && msg.event.payload?.request_id) {
            setPermissions((prev) => prev.filter((p) => p.request_id !== msg.event.payload.request_id));
          }
          if (parsed && parsed.content) setMessages((prev) => [...prev, parsed]);
          return;
        }
        if (msg.type === "permission_request" && msg.permission) {
          setPermissions((prev) => [
            ...prev.filter((p) => p.request_id !== msg.permission.request_id),
            msg.permission,
          ]);
          return;
        }
        if (msg.type === "config_options" && Array.isArray(msg.config_options)) {
          setConfigOptions(msg.config_options);
          return;
        }
        if (msg.type === "auto_track") {
          setAutoTrack(Boolean(msg.enabled));
          return;
        }
        if (msg.type === "status") {
          setTurning(msg.status === "RUNNING");
          if (msg.status === "CLOSED") setIsLive(false);
          if (msg.status === "READY") {
            setStreamBuf("");
            setThoughtBuf("");
          }
          return;
        }
        if (msg.type === "closed") {
          setIsLive(false);
          setTurning(false);
        }
      } catch {
        // ignore keepalive
      }
    };
    return () => es.close();
  }, [sessionId]);

  if (!activeRun) {
    const latestRun =
      (activeGraph ? runs.find((r) => r.workflow_id === activeGraph.id) : null) || runs[0] || null;
    return (
      <div className="tracker-empty-box">
        <div className="tracker-empty-title">
          <Activity size={14} style={{ color: "var(--emerald)" }} />
          <span>轻量运行监控</span>
        </div>
        <div className="tracker-empty-desc">
          主会话调用的工作流将自动由主会话接管；也可随时挂载任意记录或派发独立只读监控 AI。
        </div>
        <div className="tracker-empty-actions">
          {latestRun && (
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={async () => {
                const run = await selectRun(latestRun.run_id);
                if (run?.graph_snapshot) setGraphFromSnapshot(run.graph_snapshot);
              }}
            >
              <Activity size={12} />
              <span className="mono">挂载最近 ({latestRun.run_id.slice(-8)})</span>
            </button>
          )}
          {activeGraph && (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              onClick={() => openLaunchModal(activeGraph.id)}
            >
              <Play size={11} />
              <span>启动运行</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const currentPid = providerId || defaultPid;
  const fallbackProviders = providers
    .filter((p) => (p.provider_id || p.id) !== currentPid && p.available)
    .map((p) => p.provider_id || p.id || "");

  const ensureTracker = async (overrideProvider?: string, forceDedicated = false): Promise<string | null> => {
    setConnecting(true);
    try {
      const targetPid = overrideProvider || currentPid;
      const res = await api.ensureRunTracker(activeRun.run_id, {
        provider_id: targetPid,
        auto_track: autoTrack,
        force_dedicated: forceDedicated,
      });
      const s = res.session || {};
      const nextMode: "main_thread" | "dedicated" =
        res.takeover_mode === "main_thread" ? "main_thread" : "dedicated";
      setTakeoverMode(nextMode);
      setSessionId(s.session_id);
      setProviderId(s.provider_id || targetPid);
      setIsLive(Boolean(s.is_live));
      setAutoTrack(Boolean(s.auto_track));
      setConfigOptions(s.config_options || []);
      if (Array.isArray(res.events)) setMessages(eventsToMessages(res.events));
      if (nextMode === "dedicated" && s.session_id) {
        setDedicatedSession(s);
      }
      if (forceDedicated) {
        showToast("已由主会话派发独立只读监控 AI（不污染主会话上下文）", "ok");
      }
      return s.session_id;
    } catch (err: any) {
      showToast(err?.message || "连接全流程监工失败", "error");
      return null;
    } finally {
      setConnecting(false);
    }
  };

  const handleJumpToMainThread = () => {
    if (!parentSession?.session_id) return;
    selectThread(parentSession.session_id);
    setActiveTab("threads");
  };

  const handleSwitchBackToMainThread = () => {
    if (!parentSession) return;
    setTakeoverMode("main_thread");
    setSessionId(parentSession.session_id);
    setProviderId(parentSession.provider_id || currentPid);
    setIsLive(Boolean((parentSession as any).is_live));
  };

  const handleDispatchDedicated = async () => {
    if (dedicatedSession) {
      setTakeoverMode("dedicated");
      setSessionId(dedicatedSession.session_id);
      setProviderId(dedicatedSession.provider_id || currentPid);
      setIsLive(Boolean((dedicatedSession as any).is_live));
      return;
    }
    await ensureTracker(undefined, true);
  };

  const handleToggleAutoTrack = async (next: boolean) => {
    setAutoTrack(next);
    try {
      const res = await api.setRunAutoTrack(activeRun.run_id, next, currentPid);
      const s = res.session || {};
      if (s.session_id) setSessionId(s.session_id);
      setIsLive(Boolean(s.is_live));
      showToast(next ? "已开启关键里程碑 AI 主动盯盘播报" : "已切回静默上下文同步（零额外 Token）", "ok");
    } catch (err: any) {
      setAutoTrack(!next);
      showToast(err?.message || "切换自动盯盘失败", "error");
    }
  };

  const handleSend = async (composed: string, rawText: string, overrideProvider?: string) => {
    if (!composed.trim() || turning) return;
    setLastPrompt(rawText);
    let sid = sessionId;
    if (overrideProvider && overrideProvider !== currentPid) {
      setProviderId(overrideProvider);
      const switched = await ensureTracker(overrideProvider);
      if (!switched) return;
      sid = switched;
    } else if (!sid || !isLive) {
      const created = await ensureTracker();
      if (!created) return;
      sid = created;
    }
    try {
      const stepContext = takeoverMode === "main_thread" ? undefined : "__run_tracker__";
      await api.sendPrompt(sid, composed, stepContext, true);
    } catch (err: any) {
      showToast(err?.message || "发送指令失败", "error");
    }
  };

  const handlePostMortem = async () => {
    setConnecting(true);
    try {
      const res = await api.reviewRunTracker(activeRun.run_id, currentPid, false);
      if (res.session?.session_id) setSessionId(res.session.session_id);
      showToast("已触发 Harness 全流程深度复盘", "ok");
    } catch (err: any) {
      showToast(err?.message || "触发复盘失败", "error");
    } finally {
      setConnecting(false);
    }
  };

  const handleActionCard = (act: TrackerAction) => {
    if (act.action === "open_gate" && act.step_id) {
      const n = activeGraph?.nodes.find((x) => x.id === act.step_id);
      openWindow({
        id: `gate:${activeRun.run_id}:${act.step_id}`,
        kind: "gate",
        title: `人工审核门 · ${n?.name || act.step_id}`,
        runId: activeRun.run_id,
        stepId: act.step_id,
      });
      return;
    }
    if (act.action === "rerun_from_step" && act.step_id) {
      void rerunFromStep(activeRun.run_id, act.step_id);
      return;
    }
    if (act.action === "open_node_terminal" && act.step_id) {
      const n = activeGraph?.nodes.find((x) => x.id === act.step_id);
      openWindow({
        id: `acp:${activeRun.run_id}:${act.step_id}`,
        kind: "acp",
        title: `ACP 监督 · ${n?.name || act.step_id}`,
        runId: activeRun.run_id,
        stepId: act.step_id,
        providerId: n?.config?.provider_id || currentPid,
      });
    }
  };

  const doneSteps = (activeRun.steps || []).filter((s) => s.status === "SUCCEEDED" || s.status === "SKIPPED").length;
  const totalSteps = (activeRun.steps || []).length;
  const healedSteps = (activeRun.steps || []).filter((s) => s.output?.healed_by_ai).length;

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {/* Lightweight single-row run status & controls */}
      <div className="studio-mini-bar">
        <div className="studio-mini-bar-left">
          <span className={`dot ${turning ? "running" : isLive ? "online" : ""}`} />
          <span className="badge mono" style={{ height: 19, fontSize: 10.5 }}>
            {doneSteps}/{totalSteps}
          </span>
          {healedSteps > 0 && (
            <span className="badge badge-emerald" style={{ height: 19, fontSize: 10 }}>
              自愈 {healedSteps}
            </span>
          )}
        </div>

        <div className="studio-mini-bar-right">
          <button
            type="button"
            className={`studio-pill-toggle ${autoTrack ? "is-on" : ""}`}
            title="开启后在门禁/报错/完工等关键节点由监控 AI 自动播报；关闭时仅零 Token 静默同步"
            onClick={() => void handleToggleAutoTrack(!autoTrack)}
          >
            <Radio size={10} />
            <span>盯盘</span>
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={evolving || !activeRun}
            title="使用当前默认引擎对比分析可优化点，生成改进提案并送入「待办审批」"
            onClick={async () => {
              if (!activeRun || evolving) return;
              setEvolving(true);
              try {
                const ov = useRunStore.getState().overview;
                const realDefault =
                  ov?.default_provider_id ||
                  ov?.acp_providers?.find((p) => p.available && !p.builtin_mock)?.provider_id ||
                  null;
                const res = await api.evolveRun(activeRun.run_id, {
                  mode: "parallel",
                  k: 1,
                  provider_id: realDefault,
                  dry_run: false,
                });
                setEvoLedger(res.ledger);
                showToast(
                  res.proposal
                    ? `优化对比完成（${res.ledger.provider_id}），已生成改进提案并送入「待办审批」`
                    : `优化对比完成（${res.ledger.provider_id} · 当前方案已最优，维持原方案）`,
                  "ok"
                );
              } catch (err: any) {
                showToast(err?.message || "优化对比分析失败", "error");
              } finally {
                setEvolving(false);
              }
            }}
          >
            {evolving ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
            <span>{evolving ? "分析中" : "优化"}</span>
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={connecting || turning}
            title="生成本次运行全流程深度复盘"
            onClick={() => void handlePostMortem()}
          >
            <ClipboardList size={11} />
            <span>复盘</span>
          </button>
        </div>
      </div>

      {/* Main-Thread Handover / Dedicated Monitor Dispatch Strip */}
      {parentSession && (
        <div
          className={`tracker-takeover-bar ${takeoverMode === "main_thread" ? "is-main" : "is-dedicated"}`}
          data-testid="tracker-takeover-bar"
          data-takeover-mode={takeoverMode}
        >
          <div className="tracker-takeover-info">
            {takeoverMode === "main_thread" ? (
              <MessageSquare size={12} style={{ color: "var(--violet)", flexShrink: 0 }} />
            ) : (
              <Bot size={12} style={{ color: "var(--emerald)", flexShrink: 0 }} />
            )}
            <span className="tracker-takeover-badge">
              {takeoverMode === "main_thread" ? "主会话接管" : "独立监控 AI"}
            </span>
            <span
              className="tracker-takeover-title"
              title={parentSession.title || parentSession.session_id}
            >
              {parentSession.title || parentSession.session_id}
            </span>
          </div>
          <div className="tracker-takeover-actions">
            {takeoverMode === "main_thread" ? (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                data-testid="tracker-dispatch-dedicated-btn"
                disabled={connecting}
                title="由主会话派发独立只读监控 AI（隔离上下文，不打扰主会话）"
                onClick={() => void handleDispatchDedicated()}
              >
                <Bot size={11} />
                <span>派发监控 AI</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                data-testid="tracker-back-main-takeover-btn"
                title="切回主会话直接接管监控"
                onClick={handleSwitchBackToMainThread}
              >
                <MessageSquare size={11} />
                <span>主会话接管</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs btn-tinted"
              data-testid="tracker-open-main-thread-btn"
              title="跳转到发起本次运行的主会话"
              onClick={handleJumpToMainThread}
            >
              <ArrowUpRight size={11} />
              <span>回主会话</span>
            </button>
          </div>
        </div>
      )}

      {/* Lightweight Editorial Run Feed */}
      <div ref={scrollRef} className="agent-feed is-compact">
        {evoLedger && (
          <HarnessProbeCard
            comparison={evoLedger.comparison}
            mode={evoLedger.mode}
            k={evoLedger.k}
            dryRun={evoLedger.dry_run}
            keptBase={evoLedger.kept_base}
            proposalId={evoLedger.proposal_id}
            compact
            onOpenProposals={() => {
              try {
                window.sessionStorage.setItem("wf_inbox_filter", "pending_proposal");
              } catch {
                // ignore
              }
              window.dispatchEvent(
                new CustomEvent("wf:open-inbox-filter", { detail: "pending_proposal" })
              );
              setActiveTab("inbox");
            }}
          />
        )}
        {messages.length === 0 && !turning && !connecting && (
          <div className="studio-light-empty">
            <div className="studio-light-hint">
              <code className="md-inline-code mono">{activeRun.run_id}</code> ·{" "}
              <strong>
                {({
                  SUCCEEDED: "已成功",
                  RUNNING: "运行中",
                  PENDING: "排队中",
                  FAILED: "执行失败",
                  WAITING_HUMAN: "等待人工审批",
                  WAITING_AI: "等待 AI 诊断",
                  CANCELLED: "已取消",
                  REJECTED: "已驳回",
                } as Record<string, string>)[activeRun.status] || activeRun.status}
              </strong>
              {" "}· 支持 <code className="md-inline-code mono">@节点</code> 提问
            </div>
            <div className="studio-quick-chips">
              {TRACKER_SLASH_COMMANDS.map((cmd) => (
                <button
                  key={cmd.cmd}
                  type="button"
                  className="studio-quick-chip"
                  title={cmd.desc}
                  onClick={() => {
                    const tpl = cmd.template || `/${cmd.cmd}`;
                    void handleSend(tpl, tpl);
                  }}
                >
                  <span>{cmd.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, idx) => {
          if (m.role === "system") {
            return (
              <div key={idx} className="tracker-milestone-pill">
                <Activity size={11} style={{ flexShrink: 0, color: "var(--accent)" }} />
                <span>{m.content}</span>
              </div>
            );
          }
          if (m.role === "user") {
            return (
              <div key={idx} className="agent-turn-user">
                {m.content}
              </div>
            );
          }
          if (m.role === "thought") {
            const exp = !!openThoughts[idx];
            return (
              <div key={idx} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <button
                  type="button"
                  className="agent-thought-toggle"
                  onClick={() => setOpenThoughts((s) => ({ ...s, [idx]: !s[idx] }))}
                >
                  {exp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>已思考 ({m.content.length} 字符)</span>
                </button>
                {exp && <div className="agent-thought-body">{m.content}</div>}
              </div>
            );
          }
          if (m.role === "tool") {
            return (
              <div key={idx} className="agent-thought-body mono" style={{ borderLeftColor: "var(--cyan)" }}>
                [工具] {m.content}
              </div>
            );
          }
          if (m.kind === "error") {
            return (
              <div key={idx} className="agent-error-card">
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--danger)" }}>
                  <AlertCircle size={14} />
                  <span>{currentPid} 监工异常</span>
                </div>
                <div className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>
                  {m.content}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {fallbackProviders.slice(0, 2).map((alt) => (
                    <button
                      key={alt}
                      type="button"
                      className="btn btn-xs btn-tinted"
                      onClick={() =>
                        lastPrompt ? void handleSend(lastPrompt, lastPrompt, alt) : void ensureTracker(alt)
                      }
                    >
                      <RefreshCw size={11} />
                      <span>切换至 {alt} 接力</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          }

          const actionCard = extractTrackerAction(m.content);
          const patchObj = extractParamPatch(m.content);
          const display = stripSpecialFences(m.content);

          return (
            <div key={idx} className="agent-turn-ai">
              <div className="agent-turn-head">
                <Sparkles size={12} style={{ color: "var(--emerald)" }} />
                <span className="mono">{currentPid}</span>
              </div>
              {display && <AgentMarkdown content={display} />}
              {actionCard && (
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className={`btn btn-xs ${actionCard.action === "open_gate" ? "btn-amber" : "btn-primary"}`}
                    onClick={() => handleActionCard(actionCard)}
                  >
                    {actionCard.action === "open_gate" ? (
                      <ShieldCheck size={12} />
                    ) : actionCard.action === "rerun_from_step" ? (
                      <RotateCcw size={12} />
                    ) : (
                      <SquareTerminal size={12} />
                    )}
                    <span>
                      {actionCard.label ||
                        (actionCard.action === "open_gate"
                          ? `打开审核门 (${actionCard.step_id})`
                          : actionCard.action === "rerun_from_step"
                          ? `从 ${actionCard.step_id} 断点重跑`
                          : `打开节点终端 (${actionCard.step_id})`)}
                    </span>
                  </button>
                </div>
              )}
              {patchObj && sessionId && (
                <div>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={async () => {
                      try {
                        await api.applyPatch(sessionId, patchObj, "Applied from Run Tracker");
                        showToast("已应用参数补丁并重试", "ok");
                        void selectRun(activeRun.run_id);
                      } catch (err: any) {
                        showToast(err?.message || "应用补丁失败", "error");
                      }
                    }}
                  >
                    <Wrench size={12} />
                    <span>应用参数补丁并重试</span>
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {(connecting || turning) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="agent-thinking-bar">
              <Loader2 size={13} className="spin" style={{ color: "var(--emerald)", flexShrink: 0 }} />
              <span>{connecting ? `正在接入 ${currentPid}...` : `${currentPid} 分析运行轨迹中...`}</span>
              <LiveElapsedBadge
                active={connecting || turning}
                className="mono"
                style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-subtle)" }}
              />
            </div>
            {thoughtBuf && <div className="agent-thought-body">{thoughtBuf.slice(-300)}</div>}
            {streamBuf && (
              <div className="agent-turn-ai">
                <AgentMarkdown content={smoothStream.displayText} />
              </div>
            )}
          </div>
        )}

        {permissions.map((perm) => (
          <PermissionApprovalCard
            key={perm.request_id}
            perm={perm}
            compact
            onSelectOption={(optionId) => {
              if (sessionId) void api.resolvePermission(sessionId, perm.request_id, optionId);
            }}
          />
        ))}
      </div>

      {/* Unified Modern Composer */}
      <AgentComposer
        placeholder="向全流程 AI 监工提问、排查或指挥重跑（@节点，/快捷命令）..."
        providerId={currentPid}
        onChangeProvider={(nextPid) => {
          setProviderId(nextPid);
          if (isLive) void ensureTracker(nextPid);
        }}
        configOptions={configOptions}
        loadingModels={connecting}
        onChangeConfig={(cid, val, label) => {
          if (sessionId) {
            void api
              .setSessionConfig(sessionId, cid, val)
              .then((s: any) => {
                if (Array.isArray(s?.config_options)) setConfigOptions(s.config_options);
                showToast(
                  cid === "model" ? `已切换模型：${label || val}` : `已切换 ${cid}：${label || val}`,
                  "ok"
                );
              })
              .catch((err: any) => showToast(err?.message || "切换配置失败", "error"));
          }
        }}
        turning={turning}
        disabled={connecting}
        slashCommands={TRACKER_SLASH_COMMANDS}
        autoAttachSelectedNode
        draftKey={runDraftKey}
        draftText={runDraft.text}
        onDraftTextChange={setRunDraftText}
        draftChips={runDraft.chips}
        onDraftChipsChange={setRunDraftChips}
        draftAttachments={runDraft.attachments}
        onDraftAttachmentsChange={setRunDraftAttachments}
        onSend={(composed, raw) => void handleSend(composed, raw)}
        onStop={() => sessionId && void api.cancelSession(sessionId)}
      />
    </div>
  );
};
