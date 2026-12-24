import React, { useCallback, useEffect, useMemo, useState } from "react";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { ModalDialog } from "./ModalDialog";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  FileDiff,
  Folder,
  FolderPlus,
  GitBranch,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Scale,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type {
  BoardReview,
  ProgramDetail,
  ProgramSummary,
} from "../types";
import { DiffReviewPane, type DiffFileDetail } from "./DiffReviewPane";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  PLANNING: { label: "筹备中", cls: "badge-muted" },
  DELIBERATING: { label: "方案评审中", cls: "badge-violet" },
  WAITING_HUMAN: { label: "待人工确认", cls: "badge-amber" },
  EXECUTING: { label: "推进中", cls: "badge-info" },
  REVIEW_READY: { label: "待复核", cls: "badge-amber" },
  DONE: { label: "已完成", cls: "badge-emerald" },
  SUCCEEDED: { label: "通过", cls: "badge-emerald" },
  BLOCKED_L2: { label: "等待人工确认", cls: "badge-amber" },
  PENDING: { label: "待开始", cls: "badge-muted" },
  RUNNING: { label: "执行中", cls: "badge-info" },
  FAILED: { label: "异常", cls: "badge-danger" },
  PENDING_HUMAN: { label: "待人工确认", cls: "badge-amber" },
  AUTO_CONSENSUS: { label: "评审通过", cls: "badge-emerald" },
  APPROVED: { label: "已批准", cls: "badge-emerald" },
  REJECTED: { label: "已驳回", cls: "badge-danger" },
};

function statusTone(status: string): "ok" | "warn" | "danger" | "info" | "muted" {
  const key = String(status || "").toUpperCase();
  if (key === "DONE" || key === "SUCCEEDED" || key === "AUTO_CONSENSUS" || key === "APPROVED") return "ok";
  if (key === "WAITING_HUMAN" || key === "REVIEW_READY" || key === "BLOCKED_L2" || key === "PENDING_HUMAN") return "warn";
  if (key === "FAILED" || key === "REJECTED") return "danger";
  if (key === "EXECUTING" || key === "RUNNING" || key === "DELIBERATING") return "info";
  return "muted";
}

function badgeFor(status: string) {
  const key = String(status || "").toUpperCase();
  return STATUS_BADGE[key] || { label: status || "-", cls: "badge-muted" };
}

export const ProgramsView: React.FC = () => {
  const { t, pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const overview = useRunStore((s) => s.overview);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const selectRun = useRunStore((s) => s.selectRun);
  const openFsPicker = useRunStore((s) => s.openFsPicker);

  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const setMode = useGraphStore((s) => s.setMode);
  const loadGraph = useGraphStore((s) => s.loadGraph);

  const projects = useWorkbenchStore((s) => s.projects);
  const addProject = useWorkbenchStore((s) => s.addProject);
  const selectThread = useWorkbenchStore((s) => s.selectThread);

  const [programs, setPrograms] = useState<ProgramSummary[]>([]);
  const [selectedProgramId, setSelectedProgramId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProgramDetail | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Create Program Modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [selectedProjIds, setSelectedProjIds] = useState<string[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>("");
  const [crossIface, setCrossIface] = useState(false);
  const [directorProvider, setDirectorProvider] = useState<string>("mock-acp");
  const [invariantsText, setInvariantsText] = useState("");

  // Convene Board Modal state
  const [boardOpen, setBoardOpen] = useState(false);
  const [boardTopic, setBoardTopic] = useState("");
  const [boardContext, setBoardContext] = useState("");
  const [boardCrossIface, setBoardCrossIface] = useState(false);
  const [boardForceGate, setBoardForceGate] = useState(false);
  const [boardNotes, setBoardNotes] = useState<Record<string, string>>({});

  // L2 Unit Drill-down state
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(null);
  const [drillTab, setDrillTab] = useState<"slices" | "diff">("slices");
  const [unitDiffFiles, setUnitDiffFiles] = useState<Array<{ path: string; status: string; additions: number; deletions: number }>>([]);
  const [loadingDiffFiles, setLoadingDiffFiles] = useState(false);
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [activeDiffDetail, setActiveDiffDetail] = useState<DiffFileDetail | null>(null);
  const [loadingDiffFile, setLoadingDiffFile] = useState(false);

  const providers = overview?.acp_providers || [];
  const workflows = overview?.workflows || [];

  const providerSelectOptions: SelectOption[] = useMemo(() => {
    const out: SelectOption[] = [
      {
        value: "mock-acp",
        label: "mock-acp（零成本内置验证）",
        subtitle: "内置本地模拟监督桩",
        statusDot: "online",
      },
    ];
    for (const p of providers) {
      if (p.provider_id === "mock-acp") continue;
      out.push({
        value: p.provider_id,
        label: p.label || p.provider_id,
        subtitle: p.provider_id,
        statusDot: p.available ? "online" : "offline",
      });
    }
    return out;
  }, [providers]);

  const workflowSelectOptions: SelectOption[] = useMemo(() => {
    return [
      {
        value: "",
        label: "只读基线勘察与跨项目对账",
        subtitle: "默认零写入只读审计模式",
      },
      ...workflows.map((w) => ({
        value: w.id,
        label: `工作流 · ${w.name}`,
        subtitle: w.id,
      })),
    ];
  }, [workflows]);

  const loadList = useCallback(async (preferredId?: string) => {
    setLoadingList(true);
    try {
      const res = await api.listPrograms();
      const list = res.programs || [];
      setPrograms(list);
      const nextId = preferredId || selectedProgramId || list[0]?.program_id || null;
      if (nextId && list.some((p) => p.program_id === nextId)) {
        setSelectedProgramId(nextId);
      } else {
        setSelectedProgramId(list[0]?.program_id || null);
      }
    } catch (err: any) {
      showToast(err?.message || "加载专项列表失败", "error");
    } finally {
      setLoadingList(false);
    }
  }, [selectedProgramId, showToast]);

  const loadDetail = useCallback(async (pid: string) => {
    setLoadingDetail(true);
    try {
      const d = await api.getProgram(pid);
      setDetail(d);
      if (d.units.length > 0) {
        setSelectedUnitId((prev) =>
          prev && d.units.some((u) => u.unit_id === prev) ? prev : d.units[0].unit_id
        );
      } else {
        setSelectedUnitId(null);
      }
    } catch (err: any) {
      showToast(err?.message || "加载专项详情失败", "error");
    } finally {
      setLoadingDetail(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadList();
  }, []);

  useEffect(() => {
    if (selectedProgramId) {
      void loadDetail(selectedProgramId);
    } else {
      setDetail(null);
      setSelectedUnitId(null);
    }
  }, [selectedProgramId, loadDetail]);

  const selectedUnit = useMemo(
    () => detail?.units.find((u) => u.unit_id === selectedUnitId) || null,
    [detail, selectedUnitId]
  );

  const selectedUnitSlices = useMemo(
    () => (detail?.slices || []).filter((s) => s.unit_id === selectedUnitId),
    [detail, selectedUnitId]
  );

  const loadUnitDiff = useCallback(async (projectId: string) => {
    setLoadingDiffFiles(true);
    setActiveDiffPath(null);
    setActiveDiffDetail(null);
    try {
      const res = await api.listProjectDiffFiles(projectId);
      const files = res.files || [];
      setUnitDiffFiles(files);
      if (files.length > 0) {
        setActiveDiffPath(files[0].path);
      }
    } catch {
      setUnitDiffFiles([]);
    } finally {
      setLoadingDiffFiles(false);
    }
  }, []);

  useEffect(() => {
    if (drillTab === "diff" && selectedUnit) {
      void loadUnitDiff(selectedUnit.project_id);
    }
  }, [drillTab, selectedUnit, loadUnitDiff]);

  useEffect(() => {
    if (drillTab !== "diff" || !selectedUnit || !activeDiffPath) return;
    let alive = true;
    setLoadingDiffFile(true);
    void api
      .getProjectDiffFile(selectedUnit.project_id, activeDiffPath)
      .then((res) => {
        if (alive) setActiveDiffDetail(res);
      })
      .catch(() => {
        if (alive) setActiveDiffDetail(null);
      })
      .finally(() => {
        if (alive) setLoadingDiffFile(false);
      });
    return () => {
      alive = false;
    };
  }, [drillTab, selectedUnit, activeDiffPath]);

  const handleOpenCreate = () => {
    setNewTitle("");
    setNewGoal("");
    setSelectedProjIds(projects.slice(0, 2).map((p) => p.id));
    setSelectedWorkflowId("");
    setCrossIface(false);
    setDirectorProvider(overview?.default_provider_id || "mock-acp");
    setInvariantsText("");
    setCreateOpen(true);
  };

  const handleAddFolderInline = () => {
    openFsPicker({
      title: "登记本地工程目录纳入多工程统筹",
      mode: "dir",
      onPick: async (pickedPath) => {
        const norm = pickedPath.replace(/\\/g, "/");
        const name = norm.split("/").filter(Boolean).pop() || "Project";
        const created = await addProject({ path: pickedPath, name });
        if (created) {
          setSelectedProjIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
          showToast(`已登记子项目目录：${created.name}`, "ok");
        } else {
          showToast("登记工程目录失败", "error");
        }
      },
    });
  };

  const handleCreateProgram = async () => {
    if (!newTitle.trim()) {
      showToast("请填写专项名称", "error");
      return;
    }
    if (selectedProjIds.length === 0) {
      showToast("请至少选择 1 个已登记子项目", "error");
      return;
    }
    setBusyAction("create");
    try {
      const invariants = invariantsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await api.createProgram({
        title: newTitle.trim(),
        goal: newGoal.trim(),
        project_ids: selectedProjIds,
        director_provider_id: directorProvider || "mock-acp",
        shared_invariants: invariants,
        cross_interface_change: crossIface,
        workflow_id: selectedWorkflowId || null,
      });
      setCreateOpen(false);
      showToast(`已创建专项「${created.program.title}」`, "ok");
      void refreshOverview();
      await loadList(created.program.program_id);
      setDetail(created);
    } catch (err: any) {
      showToast(err?.message || "创建专项失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDispatch = async () => {
    if (!detail) return;
    setBusyAction("dispatch");
    try {
      const next = await api.dispatchProgram(detail.program.program_id, {
        provider_id: detail.program.director_provider_id,
      });
      setDetail(next);
      showToast(next.program.summary || "总办统筹派工已完成", "ok");
      void refreshOverview();
      await loadList(next.program.program_id);
    } catch (err: any) {
      showToast(err?.message || "下发统筹执行失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleConveneBoard = async () => {
    if (!detail) return;
    if (!boardTopic.trim()) {
      showToast("请填写联席评审议题", "error");
      return;
    }
    setBusyAction("board");
    try {
      const rec = await api.conveneProgramBoard(detail.program.program_id, {
        topic: boardTopic.trim(),
        context_note: boardContext.trim(),
        cross_project_interface: boardCrossIface,
        force_human_gate: boardForceGate,
        provider_id: detail.program.director_provider_id,
      });
      setBoardOpen(false);
      showToast(rec.decision_summary || "联席评审已完成", "ok");
      void refreshOverview();
      await loadDetail(detail.program.program_id);
      await loadList(detail.program.program_id);
    } catch (err: any) {
      showToast(err?.message || "发起联席评审失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDecideBoard = async (review: BoardReview, approve: boolean, optionId?: string) => {
    if (!detail) return;
    setBusyAction(`decide:${review.review_id}`);
    try {
      const res = await api.decideProgramBoard(detail.program.program_id, review.review_id, {
        approve,
        selected_option_id: optionId,
        note: boardNotes[review.review_id] || "",
      });
      showToast(res.decision_summary || (approve ? "已签批采纳" : "已驳回"), "ok");
      void refreshOverview();
      await loadDetail(detail.program.program_id);
      await loadList(detail.program.program_id);
    } catch (err: any) {
      showToast(err?.message || "签批操作失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleEvolveProgram = async () => {
    if (!detail) return;
    setBusyAction("evolve");
    try {
      const res = await api.evolveProgram(detail.program.program_id, {
        mode: "parallel",
        k: 1,
        provider_id: detail.program.director_provider_id,
      });
      showToast(res.summary || "已完成跨工程经验提炼与 Harness² 演化", "ok");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "Harness² 复盘演化失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteProgram = async (pid: string) => {
    setBusyAction(`del:${pid}`);
    try {
      await api.deleteProgram(pid);
      showToast("已删除专项记录", "info");
      void refreshOverview();
      await loadList();
    } catch (err: any) {
      showToast(err?.message || "删除失败", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const jumpToRun = async (runId: string) => {
    const rec = await selectRun(runId);
    if (rec?.workflow_id) {
      await loadGraph(rec.workflow_id);
    }
    setMode("run");
    setActiveTab("studio");
  };

  const greenCount = useMemo(
    () => (detail?.l0_matrix || []).filter((r) => r.collapsed_green).length,
    [detail]
  );
  const pendingBoardCount = useMemo(
    () => (detail?.board_reviews || []).filter((b) => b.status === "PENDING_HUMAN").length,
    [detail]
  );
  const pendingUnitGates = useMemo(
    () => (detail?.units || []).reduce((acc, u) => acc + (u.pending_gates || 0), 0),
    [detail]
  );

  return (
    <div className="secondary-view">
      <div className="ade-page-container ade-prog-page">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">{t("programs.title")}</h2>
            <p className="ade-clean-subtitle">{t("programs.subtitle")}</p>
          </div>
          <div className="ade-clean-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={handleOpenCreate}
            >
              <Plus size={13} />
              <span>{pick("新建专项", "New Program")}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={loadingList || loadingDetail}
              onClick={() => {
                void loadList(selectedProgramId || undefined);
                if (selectedProgramId) void loadDetail(selectedProgramId);
              }}
            >
              <RefreshCw size={13} className={loadingList || loadingDetail ? "spin" : ""} />
              <span>{t("common.refresh")}</span>
            </button>
          </div>
        </div>

        {/* Program Switcher Tabs */}
        {programs.length > 0 && (
          <div className="ade-prog-switcher" role="tablist" aria-label="已立项专项">
            {programs.map((p) => {
              const st = badgeFor(p.status);
              const tone = statusTone(p.status);
              const isSelected = p.program_id === selectedProgramId;
              return (
                <button
                  key={p.program_id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`ade-prog-pill ${isSelected ? "active" : ""}`}
                  title={`${p.title}（${st.label}）`}
                  onClick={() => setSelectedProgramId(p.program_id)}
                >
                  <span className={`ade-prog-status-dot is-${tone}`} aria-hidden="true" />
                  <span className="ade-prog-pill-title">{p.title}</span>
                  <span className="ade-prog-pill-state">{st.label}</span>
                  {p.pending_board_reviews > 0 && (
                    <span className="ade-prog-pill-count mono">{p.pending_board_reviews} 呈批</span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {!detail ? (
          <div className="bot-empty-panel">
            <div className="bot-empty-icon">
              <Layers size={18} />
            </div>
            <div className="bot-empty-title">尚未创建多工程专项</div>
            <p className="bot-empty-desc">
              点击「新建专项」勾选需要协同的多个项目，即可统一跟踪整体进度、代码改动与方案审核。
            </p>
            <button type="button" className="btn btn-sm btn-primary" onClick={handleOpenCreate}>
              <Plus size={13} />
              <span>立即新建专项</span>
            </button>
          </div>
        ) : (
          <>
            {/* L0 Unified Hairline Telemetry Bar */}
            <div className="ade-prog-kpi-row" role="region" aria-label="专项核心指标">
              <div className="ade-prog-kpi">
                <span className="ade-prog-kpi-label">纳入子项目</span>
                <span className="ade-prog-kpi-val">
                  {detail.units.length}
                  <span className="ade-prog-kpi-sub">
                    {greenCount} 项全绿
                  </span>
                </span>
              </div>
              <div className="ade-prog-kpi">
                <span className="ade-prog-kpi-label">待人工确认</span>
                <span
                  className={`ade-prog-kpi-val ${pendingBoardCount + pendingUnitGates > 0 ? "is-warn" : ""}`}
                >
                  {pendingBoardCount + pendingUnitGates}
                </span>
              </div>
              <div className="ade-prog-kpi">
                <span className="ade-prog-kpi-label">跨项目提醒</span>
                <span
                  className={`ade-prog-kpi-val ${detail.program.alerts.length > 0 ? "is-danger" : ""}`}
                >
                  {detail.program.alerts.length}
                </span>
              </div>
              <div className="ade-prog-kpi">
                <span className="ade-prog-kpi-label">专项当前状态</span>
                <div className="ade-prog-kpi-status">
                  <span className={`ade-prog-status-dot is-${statusTone(detail.program.status)}`} aria-hidden="true" />
                  <span className="ade-prog-kpi-status-text">{badgeFor(detail.program.status).label}</span>
                </div>
              </div>
            </div>

            {/* L0 · 统筹总表 (Program Matrix) */}
            <section className="ade-prog-section">
              <div className="ade-prog-section-head">
                <div>
                  <div className="ade-prog-section-title">
                    <ShieldCheck size={15} />
                    <span>项目总览（{detail.program.title}）</span>
                    {detail.program.cross_interface_change && (
                      <span className="badge badge-amber">涉及跨项目接口 · 需人工确认</span>
                    )}
                  </div>
                  {(detail.program.goal || detail.program.summary) && (
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 4 }}>
                      {detail.program.summary || detail.program.goal}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={busyAction !== null}
                    onClick={() => void handleDispatch()}
                  >
                    {busyAction === "dispatch" ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                    <span>开始统筹执行</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => {
                      setBoardTopic(`${detail.program.title} · 跨项目方案评审`);
                      setBoardContext(detail.program.goal || "");
                      setBoardCrossIface(detail.program.cross_interface_change);
                      setBoardForceGate(false);
                      setBoardOpen(true);
                    }}
                  >
                    <Scale size={12} />
                    <span>发起方案评审</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => void handleEvolveProgram()}
                  >
                    {busyAction === "evolve" ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                    <span>生成优化建议</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger-tinted"
                    disabled={busyAction !== null}
                    title="删除该专项"
                    onClick={() => void handleDeleteProgram(detail.program.program_id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              <div
                className="ade-prog-matrix-wrap"
                role="region"
                aria-labelledby="prog-matrix-caption"
                tabIndex={0}
              >
                <table className="ade-prog-matrix">
                  <caption id="prog-matrix-caption" className="sr-only">
                    {detail.program.title} 子项目统筹进度与代码变更总表
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">子项目 / 目录</th>
                      <th scope="col" className="ade-prog-col-secondary">访问模式</th>
                      <th scope="col">任务进度</th>
                      <th scope="col">检查结果与摘要</th>
                      <th scope="col" className="ade-prog-col-secondary">代码改动</th>
                      <th scope="col">待确认</th>
                      <th scope="col">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.l0_matrix.map((row) => {
                      const st = badgeFor(row.status);
                      const tone = statusTone(row.status);
                      const isSel = row.unit_id === selectedUnitId;
                      return (
                        <tr
                          key={row.unit_id}
                          className={isSel ? "selected" : ""}
                          onClick={() => setSelectedUnitId(row.unit_id)}
                        >
                          <th scope="row" data-label="子项目">
                            <div className="ade-prog-unit-name" title={row.project_name}>
                              {row.project_name}
                            </div>
                            <div className="ade-prog-unit-path mono" title={row.workspace_path}>
                              {row.workspace_path}
                            </div>
                          </th>
                          <td className="ade-prog-col-secondary" data-label="访问模式">
                            <span className="ade-prog-mode-tag mono">
                              {row.access_mode === "readonly" ? "只读隔离" : row.access_mode}
                            </span>
                          </td>
                          <td className="mono" data-label="任务进度" style={{ whiteSpace: "nowrap" }}>
                            {row.slice_progress}
                          </td>
                          <td data-label="检查结果">
                            {row.collapsed_green ? (
                              <span className="ade-prog-green-fold">
                                <CheckCircle2 size={12} />
                                <span>
                                  全部通过 · +{row.diff_stats.added}/-{row.diff_stats.deleted}
                                </span>
                              </span>
                            ) : (
                              <span
                                className="ade-prog-digest-text"
                                title={row.digest_summary || row.gate_checks.detail || "等待开始"}
                              >
                                {row.digest_summary || row.gate_checks.detail || "等待开始"}
                              </span>
                            )}
                          </td>
                          <td className="ade-prog-col-secondary mono" data-label="代码改动" style={{ whiteSpace: "nowrap" }}>
                            <span className="ade-prog-diff-val">
                              <span style={{ color: "var(--emerald)" }}>+{row.diff_stats.added}</span>
                              {" / "}
                              <span style={{ color: "var(--danger)" }}>-{row.diff_stats.deleted}</span>
                              {row.diff_stats.files > 0 && (
                                <span style={{ color: "var(--text-subtle)", marginLeft: 4 }}>
                                  ({row.diff_stats.files}f)
                                </span>
                              )}
                            </span>
                          </td>
                          <td className="mono" data-label="待确认" style={{ whiteSpace: "nowrap" }}>
                            {row.pending_gates > 0 ? (
                              <span className="badge badge-amber">{row.pending_gates} 待签批</span>
                            ) : (
                              <span style={{ color: "var(--text-subtle)" }}>0</span>
                            )}
                          </td>
                          <td data-label="状态" style={{ whiteSpace: "nowrap" }}>
                            <span className={`ade-prog-inline-status is-${tone}`}>
                              <span className={`ade-prog-status-dot is-${tone}`} aria-hidden="true" />
                              <span>{st.label}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* L1 · 待签批事项与跨项目对账 */}
            <section className="ade-prog-section">
              <div className="ade-prog-section-head">
                <div className="ade-prog-section-title">
                  <Scale size={15} />
                  <span>方案评审与跨项目提醒</span>
                </div>
                <span className="mono" style={{ fontSize: 11.5, color: "var(--text-subtle)" }}>
                  3 角色 · 最多 2 轮 · 硬熔断 {detail.program.budget_max_tokens} tok / {detail.program.budget_timeout_sec}s
                </span>
              </div>

              {detail.program.alerts.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {detail.program.alerts.map((alt) => (
                    <div key={alt.alert_id} className="ade-prog-alert-row">
                      <AlertTriangle size={14} style={{ color: "var(--amber)", flexShrink: 0, marginTop: 2 }} />
                      <div>
                        <div style={{ fontWeight: 600 }}>
                          [{alt.severity}] {alt.title}
                        </div>
                        <div style={{ color: "var(--text-secondary)", fontSize: 12, marginTop: 2 }}>
                          {alt.detail}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {detail.board_reviews.length === 0 ? (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 2px" }}>
                  尚无联席评审记录。遇到跨工程共享接口选型或子项目分歧时，可点击「发起联席评审」召开 3 角色两轮会审。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {detail.board_reviews.map((rev) => {
                    const st = badgeFor(rev.status);
                    const latestPositions =
                      rev.rounds.length > 0
                        ? rev.rounds[rev.rounds.length - 1].positions.length > 0
                          ? rev.rounds[rev.rounds.length - 1].positions
                          : rev.rounds[0]?.positions || []
                        : [];
                    const isPending = rev.status === "PENDING_HUMAN";
                    return (
                      <div
                        key={rev.review_id}
                        className={`ade-prog-board-card ${isPending ? "is-pending" : ""}`}
                      >
                        <div className="ade-prog-section-head">
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span className={`badge ${st.cls}`}>{st.label}</span>
                            <strong style={{ fontSize: 13 }}>{rev.topic}</strong>
                            {rev.has_p0_conflict && <span className="badge badge-danger">P0 分歧</span>}
                            {rev.cross_project_interface && (
                              <span className="badge badge-amber">跨工程接口</span>
                            )}
                          </div>
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                            {rev.rounds_run} 轮 · {rev.token_cost} tok · {rev.duration_ms}ms
                          </span>
                        </div>

                        <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                          {rev.decision_summary}
                        </div>

                        {latestPositions.length > 0 && (
                          <div className="ade-prog-roles-strip">
                            {latestPositions.map((pos, idx) => (
                              <div key={`${rev.review_id}-${pos.role}-${idx}`} className="ade-prog-role-chip">
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                                  <strong className="mono">{pos.role}</strong>
                                  <span
                                    className={`badge ${
                                      pos.severity === "P0"
                                        ? "badge-danger"
                                        : pos.stance === "AGREE"
                                          ? "badge-emerald"
                                          : "badge-muted"
                                    }`}
                                  >
                                    {pos.stance}
                                    {pos.severity !== "INFO" ? ` · ${pos.severity}` : ""}
                                  </span>
                                </div>
                                <div style={{ color: "var(--text-secondary)", lineHeight: 1.45 }}>
                                  {pos.summary}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {rev.options.length > 0 && (
                          <div className="ade-prog-options-grid">
                            {rev.options.map((opt) => {
                              const isChosen = rev.selected_option_id === opt.option_id;
                              return (
                                <div
                                  key={opt.option_id}
                                  className={`ade-prog-option-card ${isChosen ? "is-selected" : ""}`}
                                >
                                  <div className="ade-prog-option-title">{opt.title}</div>
                                  <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                                    {opt.summary}
                                  </div>
                                  <div className="ade-prog-option-meta">
                                    <span>支持：{opt.supported_by.join(" / ") || "-"}</span>
                                    <span>波及：{opt.affected_units} 工程</span>
                                    <span>风险：{opt.risk_level}</span>
                                    <span>回退：{opt.rollback_cost}</span>
                                  </div>
                                  {isPending && (
                                    <div style={{ marginTop: 4 }}>
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-primary"
                                        disabled={busyAction !== null}
                                        onClick={() => void handleDecideBoard(rev, true, opt.option_id)}
                                      >
                                        <Check size={12} />
                                        <span>签批采纳此方案</span>
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {isPending && (
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <input
                              type="text"
                              className="input"
                              style={{ flex: 1, minWidth: 0 }}
                              placeholder="可选签批意见或驳回理由..."
                              value={boardNotes[rev.review_id] || ""}
                              onChange={(e) =>
                                setBoardNotes((prev) => ({ ...prev, [rev.review_id]: e.target.value }))
                              }
                            />
                            <button
                              type="button"
                              className="btn btn-xs btn-danger-tinted"
                              disabled={busyAction !== null}
                              onClick={() => void handleDecideBoard(rev, false)}
                            >
                              <X size={12} />
                              <span>驳回重议</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* L2 · 底稿钻取 (Selected Unit Drill-Down) */}
            {selectedUnit && (
              <section className="ade-prog-section">
                <div className="ade-prog-section-head">
                  <div className="ade-prog-section-title">
                    <FileDiff size={15} />
                    <span>L2 · 子项目底稿钻取（{selectedUnit.project_name}）</span>
                    <span className="badge badge-muted mono">{selectedUnit.project_id}</span>
                  </div>
                  <SlidingIndicatorTrack activeKey={drillTab} className="ade-pill-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drillTab === "slices"}
                      className={`ade-pill-tab ${drillTab === "slices" ? "active" : ""}`}
                      onClick={() => setDrillTab("slices")}
                    >
                      切片报告与发现 ({selectedUnitSlices.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drillTab === "diff"}
                      className={`ade-pill-tab ${drillTab === "diff" ? "active" : ""}`}
                      onClick={() => setDrillTab("diff")}
                    >
                      工程代码变更 Diff ({selectedUnit.diff_stats.files})
                    </button>
                  </SlidingIndicatorTrack>
                </div>

                {drillTab === "slices" ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {selectedUnitSlices.map((sl) => {
                      const st = badgeFor(sl.status);
                      return (
                        <div key={sl.slice_id} className="ade-prog-board-card">
                          <div className="ade-prog-section-head">
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <span className={`badge ${st.cls}`}>{st.label}</span>
                              <strong style={{ fontSize: 12.5 }}>{sl.title}</strong>
                              <span className="badge badge-muted mono">{sl.kind}</span>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              {sl.duration_ms != null && (
                                <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                                  {sl.duration_ms}ms
                                </span>
                              )}
                              {sl.run_id && (
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  onClick={() => void jumpToRun(sl.run_id!)}
                                >
                                  <ArrowUpRight size={12} />
                                  <span>查看运行画布</span>
                                </button>
                              )}
                              {sl.session_id && (
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  onClick={() => {
                                    selectThread(sl.session_id!);
                                    setActiveTab("threads");
                                  }}
                                >
                                  <ArrowUpRight size={12} />
                                  <span>打开勘察轨迹</span>
                                </button>
                              )}
                            </div>
                          </div>
                          {sl.summary && (
                            <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                              {sl.summary}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {selectedUnit.findings.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)" }}>
                          结构化勘察发现项
                        </div>
                        {selectedUnit.findings.map((f, idx) => (
                          <div key={idx} className="ade-prog-role-chip">
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <span className="badge badge-muted mono">{f.severity || "INFO"}</span>
                              <strong>{f.item || "发现项"}</strong>
                            </div>
                            <div style={{ color: "var(--text-secondary)" }}>{f.detail || ""}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="ade-prog-drill-diff">
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, borderRight: "1px solid var(--border)", paddingRight: 8, overflowY: "auto", maxHeight: 420 }}>
                      {loadingDiffFiles ? (
                        <div className="wf-muted" style={{ padding: 12 }}>加载变更文件...</div>
                      ) : unitDiffFiles.length === 0 ? (
                        <div className="wf-muted" style={{ padding: 12 }}>
                          该子项目当前无未提交代码改动（或非 Git 仓库）。
                        </div>
                      ) : (
                        unitDiffFiles.map((f) => (
                          <button
                            key={f.path}
                            type="button"
                            className={`ade-diff-nav-item ${activeDiffPath === f.path ? "active" : ""}`}
                            onClick={() => setActiveDiffPath(f.path)}
                          >
                            <span className="mono" style={{ fontSize: 11 }}>{f.status}</span>
                            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "left" }} title={f.path}>
                              {f.path}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                    <div style={{ minHeight: 300 }}>
                      {activeDiffPath ? (
                        <DiffReviewPane
                          fileDetail={activeDiffDetail}
                          loading={loadingDiffFile}
                          layoutMode="split"
                          onToggleLayout={() => {}}
                          onRefresh={() => void loadUnitDiff(selectedUnit.project_id)}
                          onRevert={() => showToast("多工程统筹视图默认只读，请前往对应项目会话回滚", "info")}
                          onQuoteToChat={() => {}}
                          onClose={() => setActiveDiffPath(null)}
                        />
                      ) : (
                        <div className="wf-muted" style={{ padding: 16 }}>
                          选择左侧文件查看分块 Diff 底稿。
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {/* Create Program Modal */}
        <ModalDialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          ariaLabel="新建多工程专项"
          testId="create-program-modal"
        >
          <div className="ade-prog-modal">
            <div className="ade-prog-section-head">
              <h3 className="ade-prog-modal-title">新建多工程专项（Program）</h3>
              <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => setCreateOpen(false)}>
                <X size={14} />
              </button>
            </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>专项名称</span>
                  <input
                    className="input"
                    placeholder="例如：多型号通信协议升级统筹"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                  />
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>统筹目标</span>
                  <textarea
                    className="input"
                    rows={2}
                    placeholder="描述跨工程目标与验收口径..."
                    value={newGoal}
                    onChange={(e) => setNewGoal(e.target.value)}
                  />
                </label>

                <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12.5 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>选择纳入的子项目（默认只读隔离）</span>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                      <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        已纳入 {selectedProjIds.length} / {projects.length}
                      </span>
                      {projects.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          style={{ color: "var(--accent)", padding: "0 6px" }}
                          onClick={() =>
                            setSelectedProjIds(
                              selectedProjIds.length === projects.length ? [] : projects.map((p) => p.id)
                            )
                          }
                        >
                          {selectedProjIds.length === projects.length ? "清空" : "全选"}
                        </button>
                      )}
                      <button type="button" className="btn btn-xs btn-secondary" onClick={handleAddFolderInline}>
                        <FolderPlus size={12} />
                        <span>登记本地目录</span>
                      </button>
                    </div>
                  </div>

                  {/* Scope Tray (方案 A): Selected projects float cleanly as removable pills */}
                  <div className="ade-scope-tray" data-testid="program-scope-tray">
                    {selectedProjIds.length === 0 ? (
                      <span className="ade-scope-empty">点击下方目录胶囊纳入统筹范围，或点击右上角登记新目录…</span>
                    ) : (
                      projects
                        .filter((p) => selectedProjIds.includes(p.id))
                        .map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className="ade-scope-pill"
                            title={`${p.path}（点击移出统筹范围）`}
                            onClick={() =>
                              setSelectedProjIds((prev) => prev.filter((id) => id !== p.id))
                            }
                          >
                            <span className="ade-scope-pill-ico">
                              {p.is_git ? <GitBranch size={12} /> : <Folder size={12} />}
                            </span>
                            <span className="ade-scope-pill-name">{p.name}</span>
                            <span className="ade-scope-pill-x" aria-hidden="true">
                              <X size={10} />
                            </span>
                          </button>
                        ))
                    )}
                  </div>

                  {/* Available unselected projects strip */}
                  {projects.length > 0 && (
                    <div className="ade-scope-avail" data-testid="program-scope-avail">
                      <span className="ade-scope-avail-label">可添加：</span>
                      {projects.every((p) => selectedProjIds.includes(p.id)) ? (
                        <span className="ade-scope-avail-done">已全部纳入当前专项</span>
                      ) : (
                        projects
                          .filter((p) => !selectedProjIds.includes(p.id))
                          .map((p) => (
                            <button
                              key={p.id}
                              type="button"
                              className="ade-scope-add-chip"
                              title={`点击纳入：${p.path}`}
                              onClick={() =>
                                setSelectedProjIds((prev) => (prev.includes(p.id) ? prev : [...prev, p.id]))
                              }
                            >
                              <Plus size={11} />
                              <span>{p.name}</span>
                            </button>
                          ))
                      )}
                    </div>
                  )}
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5, minWidth: 0 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>总办统筹引擎</span>
                    <SelectPopover
                      value={directorProvider}
                      options={providerSelectOptions}
                      onChange={(val) => setDirectorProvider(val)}
                      size="md"
                      minMenuWidth={240}
                      maxMenuWidth={360}
                      ariaLabel="总办统筹引擎"
                      testId="program-director-select"
                    />
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5, minWidth: 0 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>子项目执行模式</span>
                    <SelectPopover
                      value={selectedWorkflowId}
                      options={workflowSelectOptions}
                      onChange={(val) => setSelectedWorkflowId(val)}
                      size="md"
                      minMenuWidth={240}
                      maxMenuWidth={360}
                      ariaLabel="子项目执行模式"
                      testId="program-workflow-select"
                    />
                  </div>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>共享约定 / 不变量（每行一条，可选）</span>
                  <textarea
                    className="input"
                    rows={2}
                    placeholder="例如：外部源码目录严禁就地写入&#10;统一帧头与校验规则"
                    value={invariantsText}
                    onChange={(e) => setInvariantsText(e.target.value)}
                  />
                </label>

                <label className="ade-prog-proj-check">
                  <input
                    type="checkbox"
                    checked={crossIface}
                    onChange={(e) => setCrossIface(e.target.checked)}
                  />
                  <span>涉及跨子项目共享接口/协议变更（自动启用硬 L2 联席评审人工签批）</span>
                </label>

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => setCreateOpen(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction !== null}
                    onClick={() => void handleCreateProgram()}
                  >
                    {busyAction === "create" ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                    <span>创建专项</span>
                  </button>
                </div>
          </div>
        </ModalDialog>

        {/* Convene Board Review Modal */}
        <ModalDialog
          open={boardOpen}
          onClose={() => setBoardOpen(false)}
          ariaLabel="发起三角色联席评审"
          testId="convene-board-modal"
        >
          <div className="ade-prog-modal">
            <div className="ade-prog-section-head">
              <h3 className="ade-prog-modal-title">发起三角色联席评审（Board Review）</h3>
              <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => setBoardOpen(false)}>
                <X size={14} />
              </button>
            </div>
                <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  将并行拉起 <code>planner</code> / <code>coder</code> / <code>reviewer</code> 进行最多 2 轮只读结构化研讨（硬熔断 60K tokens / 120s）。
                </div>
                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>评审议题</span>
                  <input
                    className="input"
                    value={boardTopic}
                    onChange={(e) => setBoardTopic(e.target.value)}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>背景说明与分歧点（脱敏后送入各评审角色）</span>
                  <textarea
                    className="input"
                    rows={3}
                    value={boardContext}
                    onChange={(e) => setBoardContext(e.target.value)}
                  />
                </label>
                <label className="ade-prog-proj-check">
                  <input
                    type="checkbox"
                    checked={boardCrossIface}
                    onChange={(e) => setBoardCrossIface(e.target.checked)}
                  />
                  <span>涉及跨工程共享接口/协议变更（必经人工签批）</span>
                </label>
                <label className="ade-prog-proj-check">
                  <input
                    type="checkbox"
                    checked={boardForceGate}
                    onChange={(e) => setBoardForceGate(e.target.checked)}
                  />
                  <span>强制生成 L2 呈批决策卡等待人工拍板</span>
                </label>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => setBoardOpen(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction !== null}
                    onClick={() => void handleConveneBoard()}
                  >
                    {busyAction === "board" ? <Loader2 size={13} className="spin" /> : <Scale size={13} />}
                    <span>召开联席评审</span>
                  </button>
                </div>
          </div>
        </ModalDialog>
      </div>
    </div>
  );
};
