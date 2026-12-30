import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Loader2 } from "lucide-react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import type { AcpProviderInfo, DelegationItem, GraphNode, StepRecord, SupervisorSessionSummary } from "../types";
import { resolveProviderDisplayName } from "../utils/providerIdentity";
import { loadUiPrefs, subscribeUiPrefs, type TraceDisplayMode } from "../utils/uiPrefs";
import { SubSessionView } from "./SubSessionView";

function mapStepToDelegationStatus(
  stepStatus: string | undefined,
  sessStatus: string | undefined,
  hasSessionId: boolean
): DelegationItem["status"] {
  const st = String(stepStatus || "").toUpperCase();
  const ss = String(sessStatus || "").toUpperCase();
  if (!hasSessionId && (!st || st === "PENDING")) {
    return "pending";
  }
  if (st === "RUNNING" || ss === "RUNNING" || ss === "WAITING_PERMISSION" || ss === "CONNECTING") {
    return "running";
  }
  if (st === "FAILED" || st === "REJECTED" || ss === "ERROR") {
    return "failed";
  }
  if (st === "CANCELLED") {
    return "stopped";
  }
  return hasSessionId ? "completed" : "pending";
}

function buildNodeDelegation(
  runId: string,
  node: GraphNode,
  step: StepRecord | undefined,
  sessionId: string | null,
  sessSummary: SupervisorSessionSummary | undefined,
  runParams: Record<string, unknown> | undefined,
  providers: ReadonlyArray<AcpProviderInfo> | undefined,
  isEn: boolean,
  pick: (zh: string, en: string) => string
): DelegationItem {
  const roleTag = String(step?.output?.role || node.config?.role || "node").trim();
  const rawCfgPid = String(node.config?.provider_id || "").trim();
  const paramPid = String(runParams?.ai_provider || "").trim();
  const resolvedPid =
    String(step?.output?.resolved_provider || sessSummary?.provider_id || "").trim() ||
    (rawCfgPid && !rawCfgPid.includes("{{") && rawCfgPid !== "role" && rawCfgPid !== "auto"
      ? rawCfgPid
      : paramPid && paramPid !== "role" && paramPid !== "auto"
        ? paramPid
        : "agy-acp");
  const isReadonly =
    step?.output?.writable === false ||
    node.config?.writable === false;
  const skills = Array.isArray(node.config?.skills) ? node.config.skills.join(", ") : "";

  const friendlyEngine = resolveProviderDisplayName(resolvedPid, providers, isEn);
  const instructionLines = [
    pick(`工作流节点: ${node.name} (${node.id})`, `Workflow Node: ${node.name} (${node.id})`),
    pick(`角色分工: ${roleTag} · 引擎: ${friendlyEngine} (${resolvedPid})`, `Role: ${roleTag} · Engine: ${friendlyEngine} (${resolvedPid})`),
    pick(
      `权限边界: ${isReadonly ? "严格只读 (triage / 零文件写入)" : "授权工作区可写"}`,
      `Privilege: ${isReadonly ? "Strictly Read-Only (triage / zero file writes)" : "Authorized Workspace Writable"}`
    ),
  ];
  if (skills) {
    instructionLines.push(pick(`挂载技能: ${skills}`, `Mounted Skills: ${skills}`));
  }
  const taskBody = String(node.description || node.config?.prompt_template || node.name)
    .split(/\r?\n/)
    .slice(0, 6)
    .join("\n");
  const brief = `[角色/分组指令]\n${instructionLines.join("\n")}\n[任务]\n${taskBody}`;

  const startedAt = step?.started_at || sessSummary?.created_at || new Date().toISOString();
  const startedMs = Date.parse(startedAt);

  const status = mapStepToDelegationStatus(step?.status, sessSummary?.status, Boolean(sessionId));
  return {
    delegation_id: `wfnode:${runId}:${node.id}`,
    parent_session_id: runId,
    sub_session_id: sessionId,
    provider_id: resolvedPid,
    role: node.name,
    status,
    prompt_preview: brief,
    result_preview:
      step?.error ||
      (typeof step?.output?.summary === "string" ? step.output.summary : null),
    started_at: startedAt,
    started_at_ms: Number.isFinite(startedMs) ? startedMs : Date.now(),
    finished_at: step?.finished_at || null,
    duration_ms: step?.duration_ms ?? null,
    can_stop: status === "running",
  };
}

/**
 * Renders Orlo's first-class `<SubSessionView>` (子代理界面) directly inside Workflow Studio
 * for any AI workflow node (`agent_skill`, `agent_router`, or `foreach` sub-worker), replacing
 * the legacy floating black-box terminal popup.
 */
export const StudioSubSessionStage: React.FC = () => {
  const { isEn, pick } = useI18n();
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const studioSubSession = useGraphStore((s) => s.studioSubSession);
  const openStudioSubSession = useGraphStore((s) => s.openStudioSubSession);
  const closeStudioSubSession = useGraphStore((s) => s.closeStudioSubSession);
  const selectNode = useGraphStore((s) => s.selectNode);

  const activeRun = useRunStore((s) => s.activeRun);
  const liveNodeSessions = useRunStore((s) => s.liveNodeSessions);
  const cancelRun = useRunStore((s) => s.cancelRun);
  const showToast = useRunStore((s) => s.showToast);

  const [traceDisplayMode, setTraceDisplayMode] = useState<TraceDisplayMode>(
    () => loadUiPrefs().traceDisplayMode || "segmented"
  );
  const [runSessions, setRunSessions] = useState<SupervisorSessionSummary[]>([]);
  const [probing, setProbing] = useState(false);

  useEffect(() => {
    return subscribeUiPrefs((next) => {
      setTraceDisplayMode(next.traceDisplayMode || "segmented");
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".sp-popover, dialog[open]")) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      closeStudioSubSession();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeStudioSubSession]);

  const targetRunId = studioSubSession?.runId || activeRun?.run_id || "";
  const targetStepId = studioSubSession?.stepId || "";

  // Fetch & poll run sessions while waiting for a just-started node's session_id to appear
  useEffect(() => {
    if (!targetRunId) return;
    let cancelled = false;
    const fetchSessions = async (showSpinner: boolean) => {
      if (showSpinner) setProbing(true);
      try {
        const res = await api.listRunSessions(targetRunId);
        if (!cancelled && Array.isArray(res?.sessions)) {
          setRunSessions(res.sessions);
        }
      } catch {
        // ignore transient errors
      } finally {
        if (!cancelled && showSpinner) setProbing(false);
      }
    };

    void fetchSessions(true);
    const needPoll =
      activeRun?.status === "RUNNING" ||
      (!studioSubSession?.sessionId && !liveNodeSessions[`${targetRunId}:${targetStepId}`]);
    if (!needPoll) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => void fetchSessions(false), 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeRun?.status, liveNodeSessions, studioSubSession?.sessionId, targetRunId, targetStepId]);

  const stepMap = useMemo(() => {
    const map = new Map<string, StepRecord>();
    for (const st of activeRun?.steps || []) {
      map.set(st.step_id, st);
    }
    return map;
  }, [activeRun?.steps]);

  const sessionByStep = useMemo(() => {
    const map = new Map<string, SupervisorSessionSummary>();
    for (const s of runSessions) {
      if (s.step_id && s.step_id !== "__run_tracker__" && !map.has(s.step_id)) {
        map.set(s.step_id, s);
      }
    }
    return map;
  }, [runSessions]);

  const siblings = useMemo<DelegationItem[]>(() => {
    if (!activeGraph || !targetRunId) return [];
    const list: DelegationItem[] = [];
    for (const node of activeGraph.nodes) {
      if (node.kind !== "agent_skill" && node.kind !== "agent_router" && node.kind !== "foreach") {
        continue;
      }
      const st = stepMap.get(node.id);
      if (node.kind === "foreach" && Array.isArray(st?.output?.sub_sessions)) {
        for (const sub of st.output.sub_sessions) {
          if (!sub?.session_id) continue;
          const subStatus: DelegationItem["status"] =
            sub.status === "SUCCEEDED" ? "completed" : sub.status === "FAILED" ? "failed" : "running";
          list.push({
            delegation_id: `wfsub:${targetRunId}:${node.id}:${sub.session_id}`,
            parent_session_id: targetRunId,
            sub_session_id: String(sub.session_id),
            provider_id: String(sub.provider_id || node.config?.provider_id || "agy-acp"),
            role: `${node.name} · ${sub.label || sub.item_id || ""}`.trim(),
            status: subStatus,
            prompt_preview: String(sub.label || node.description || node.name),
            started_at: st?.started_at || new Date().toISOString(),
            started_at_ms: Date.parse(st?.started_at || "") || Date.now(),
            can_stop: subStatus === "running",
          });
        }
        continue;
      }
      const sessSummary = sessionByStep.get(node.id);
      const sid =
        (node.id === targetStepId && studioSubSession?.sessionId) ||
        liveNodeSessions[`${targetRunId}:${node.id}`] ||
        st?.output?.session_id ||
        st?.suspend_payload?.snapshot?.session_id ||
        sessSummary?.session_id ||
        "";
      list.push(
        buildNodeDelegation(
          targetRunId,
          node,
          st,
          sid ? String(sid) : null,
          sessSummary,
          activeRun?.params,
          acpProviders,
          isEn,
          pick
        )
      );
    }
    return list;
  }, [
    acpProviders,
    activeGraph,
    activeRun?.params,
    isEn,
    liveNodeSessions,
    pick,
    sessionByStep,
    stepMap,
    studioSubSession?.sessionId,
    targetRunId,
    targetStepId,
  ]);

  const resolvedSessionId = useMemo(() => {
    if (studioSubSession?.sessionId) return studioSubSession.sessionId;
    if (targetRunId && targetStepId) {
      const fromLive = liveNodeSessions[`${targetRunId}:${targetStepId}`];
      if (fromLive) return fromLive;
      const st = stepMap.get(targetStepId);
      const fromStep = st?.output?.session_id || st?.suspend_payload?.snapshot?.session_id;
      if (fromStep) return String(fromStep);
      const fromRunList = sessionByStep.get(targetStepId)?.session_id;
      if (fromRunList) return fromRunList;
    }
    return "";
  }, [liveNodeSessions, sessionByStep, stepMap, studioSubSession?.sessionId, targetRunId, targetStepId]);

  const activeDelegation = useMemo<DelegationItem | null>(() => {
    if (!resolvedSessionId) return null;
    const hit = siblings.find((d) => d.sub_session_id === resolvedSessionId);
    if (hit) return hit;
    const node = activeGraph?.nodes.find((n) => n.id === targetStepId);
    if (!node) return null;
    return buildNodeDelegation(
      targetRunId,
      node,
      stepMap.get(targetStepId),
      resolvedSessionId,
      sessionByStep.get(targetStepId),
      activeRun?.params,
      acpProviders,
      isEn,
      pick
    );
  }, [
    acpProviders,
    activeGraph?.nodes,
    activeRun?.params,
    isEn,
    pick,
    resolvedSessionId,
    sessionByStep,
    siblings,
    stepMap,
    targetRunId,
    targetStepId,
  ]);

  const handleSelectSibling = useCallback(
    (nextSubSessionId: string) => {
      const found = runSessions.find((s) => s.session_id === nextSubSessionId);
      const matchedNode = activeGraph?.nodes.find((n) => {
        const st = stepMap.get(n.id);
        return (
          liveNodeSessions[`${targetRunId}:${n.id}`] === nextSubSessionId ||
          st?.output?.session_id === nextSubSessionId ||
          found?.step_id === n.id
        );
      });
      const nextStepId = matchedNode?.id || found?.step_id || targetStepId;
      if (nextStepId) selectNode(nextStepId);
      openStudioSubSession({
        runId: targetRunId,
        stepId: nextStepId,
        sessionId: nextSubSessionId,
      });
    },
    [activeGraph?.nodes, liveNodeSessions, openStudioSubSession, runSessions, selectNode, stepMap, targetRunId, targetStepId]
  );

  const handleStopDelegation = useCallback(
    async (dlg: DelegationItem) => {
      try {
        if (dlg.sub_session_id) {
          await api.cancelSession(dlg.sub_session_id).catch(() => {});
        }
        if (activeRun?.status === "RUNNING") {
          await cancelRun(activeRun.run_id);
        }
      } catch (err: any) {
        showToast(err?.message || pick("停止失败", "Failed to stop"), "error");
      }
    },
    [activeRun, cancelRun, pick, showToast]
  );

  const parentTitle = activeGraph ? activeGraph.name : pick("工作流画布", "Workflow Canvas");

  if (!resolvedSessionId) {
    const nodeName = activeGraph?.nodes.find((n) => n.id === targetStepId)?.name || targetStepId;
    const st = stepMap.get(targetStepId);
    return (
      <div className="ade-studio-subsession-empty">
        <div className="ade-studio-subsession-empty-head">
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={closeStudioSubSession}
          >
            <ArrowLeft size={13} />
            <span>{pick("返回工作流画布", "Back to Canvas")}</span>
          </button>
        </div>
        <div className="ade-studio-subsession-empty-body">
          {probing || st?.status === "RUNNING" ? (
            <>
              <Loader2 size={20} className="spin" style={{ color: "var(--accent)" }} />
              <div style={{ fontWeight: 600 }}>
                {pick(`正在连接节点「${nodeName}」的子代理会话…`, `Connecting to subagent session for "${nodeName}"…`)}
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                {pick("ACP 引擎握手完成后将自动切入实时执行流", "Live execution stream will appear automatically once ACP handshake finishes")}
              </div>
            </>
          ) : (
            <>
              <div style={{ fontWeight: 600 }}>
                {pick(`节点「${nodeName}」尚未产生可检视的子代理会话`, `Node "${nodeName}" has no subagent session yet`)}
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                {st?.status === "PENDING"
                  ? pick("该节点尚未开始执行，请等待前置节点完成或放行前置确认门。", "This node is still pending upstream execution or gate approval.")
                  : pick("旧版运行未记录节点子代理会话 ID；重新启动一次运行即可完整追踪思维链与工具调用。", "Legacy runs did not persist node subagent session IDs; start a new run for full trace visibility.")}
              </div>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={closeStudioSubSession}
              >
                <ArrowLeft size={13} />
                <span>{pick("返回画布", "Back to Canvas")}</span>
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="ade-studio-subsession-host" data-testid="studio-subsession-stage">
      <SubSessionView
        parentSessionId={null}
        parentTitle={parentTitle}
        subSessionId={resolvedSessionId}
        delegation={activeDelegation}
        siblings={siblings}
        traceDisplayMode={traceDisplayMode}
        backLabel={pick("返回画布", "Back to Canvas")}
        railTitle={pick("AI 节点", "AI Nodes")}
        worktreePath={
          typeof activeRun?.params?.target_project === "string" && activeRun.params.target_project.trim()
            ? activeRun.params.target_project.trim()
            : undefined
        }
        onBack={closeStudioSubSession}
        onSelectSibling={handleSelectSibling}
        onStopDelegation={handleStopDelegation}
        showToast={showToast}
      />
    </div>
  );
};
