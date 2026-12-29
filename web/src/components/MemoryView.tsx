import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  Bot,
  Brain,
  Clock,
  FolderGit2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type {
  AgentExtractResponse,
  MemoryItem,
  MemoryKind,
  MemoryScope,
  MemoryStats,
  SilentExtractStatusResponse,
} from "../types";

const SCOPE_LABELS: Record<MemoryScope, string> = {
  global: "全局",
  project: "项目",
  agent: "Agent",
  episode: "会话摘要",
};

const KIND_LABELS: Record<MemoryKind, string> = {
  preference: "偏好",
  fact: "事实",
  decision: "决策",
  lesson: "教训",
  directive: "强规则",
  episode: "摘要",
};

const KIND_TONE: Record<MemoryKind, string> = {
  preference: "badge-violet",
  fact: "badge-blue",
  decision: "badge-emerald",
  lesson: "badge-amber",
  directive: "badge-rose",
  episode: "badge-teal",
};

function fmtDate(iso?: string | null): string {
  if (!iso) return "-";
  return iso.slice(0, 16).replace("T", " ");
}

export const MemoryView: React.FC = () => {
  const { t, pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const acpProviders = useRunStore((s) => s.overview?.acp_providers || []);
  const projects = useWorkbenchStore((s) => s.projects);
  const threads = useWorkbenchStore((s) => s.threads);

  const [items, setItems] = useState<MemoryItem[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [loading, setLoading] = useState(false);

  // R4: Silent extraction status & config bar
  const [silentState, setSilentState] = useState<SilentExtractStatusResponse | null>(null);
  const [silentUpdating, setSilentUpdating] = useState(false);
  const [silentTicking, setSilentTicking] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [dailyTimeDraft, setDailyTimeDraft] = useState("22:00");

  // Auto post-run review & optimization config (migrated from standalone Proposals view)
  const [autoEvolve, setAutoEvolve] = useState(false);
  const [evolveTrigger, setEvolveTrigger] = useState<"on_failure" | "always">("on_failure");
  const [verifierCmd, setVerifierCmd] = useState("");
  const [savingEvo, setSavingEvo] = useState(false);

  // R4: Active Agent extraction modal
  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [agentSourceMode, setAgentSourceMode] = useState<"session" | "text">("text");
  const [agentSessionId, setAgentSessionId] = useState("");
  const [agentRawText, setAgentRawText] = useState("");
  const [agentProviderId, setAgentProviderId] = useState("");
  const [agentScope, setAgentScope] = useState<"" | MemoryScope>("");
  const [agentRunning, setAgentRunning] = useState(false);
  const [agentResult, setAgentResult] = useState<AgentExtractResponse | null>(null);

  const [scopeFilter, setScopeFilter] = useState<"all" | MemoryScope>("all");
  const [kindFilter, setKindFilter] = useState<"all" | MemoryKind>("all");
  const [includeInvalidated, setIncludeInvalidated] = useState(false);
  const [query, setQuery] = useState("");

  // Create / Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<MemoryItem | null>(null);
  const [formTitle, setFormTitle] = useState("");
  const [formContent, setFormContent] = useState("");
  const [formScope, setFormScope] = useState<MemoryScope>("global");
  const [formProjectId, setFormProjectId] = useState<string>("");
  const [formKind, setFormKind] = useState<MemoryKind>("fact");
  const [formImportance, setFormImportance] = useState<number>(3);
  const [formTags, setFormTags] = useState("");
  const [saving, setSaving] = useState(false);

  const projectNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of projects) map[p.id] = p.name;
    return map;
  }, [projects]);

  const loadMemories = useCallback(async () => {
    setLoading(true);
    try {
      const scopeArg = scopeFilter === "all" ? undefined : scopeFilter;
      const kindArg = kindFilter === "all" ? undefined : kindFilter;
      if (query.trim()) {
        const [searchRes, listRes] = await Promise.all([
          api.searchMemories({
            query: query.trim(),
            scope: scopeArg,
            kind: kindArg,
            include_invalidated: includeInvalidated,
            top_k: 40,
          }),
          api.listMemories({ limit: 1 }),
        ]);
        setItems(searchRes.memories || []);
        setStats(listRes.stats || null);
      } else {
        const res = await api.listMemories({
          scope: scopeArg,
          kind: kindArg,
          include_invalidated: includeInvalidated,
          limit: 150,
        });
        setItems(res.memories || []);
        setStats(res.stats || null);
      }
    } catch (err: any) {
      showToast(err?.message || "加载记忆库失败", "error");
    } finally {
      setLoading(false);
    }
  }, [scopeFilter, kindFilter, includeInvalidated, query, showToast]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadMemories();
    }, query.trim() ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadMemories, query]);

  const loadSilentStatus = useCallback(async () => {
    try {
      const res = await api.getSilentExtractStatus();
      setSilentState(res);
    } catch {
      // ignore if backend not ready
    }
  }, []);

  useEffect(() => {
    void loadSilentStatus();
    void api
      .getSettings()
      .then((res: any) => {
        const he = res?.app?.harness_evolution || res?.harness_evolution;
        if (he) {
          setAutoEvolve(Boolean(he.auto_enabled));
          setEvolveTrigger(he.trigger === "always" ? "always" : "on_failure");
          setVerifierCmd(typeof he.verifier_cmd === "string" ? he.verifier_cmd : "");
        }
      })
      .catch(() => {});
    const onSilentExtracted = () => {
      void loadSilentStatus();
      void loadMemories();
    };
    window.addEventListener("wf:memory_silent_extracted", onSilentExtracted);
    return () => window.removeEventListener("wf:memory_silent_extracted", onSilentExtracted);
  }, [loadSilentStatus, loadMemories]);

  const handleSaveAutoEvolve = async (patch: {
    auto_enabled?: boolean;
    trigger?: "on_failure" | "always";
    verifier_cmd?: string;
  }) => {
    setSavingEvo(true);
    const nextAuto = patch.auto_enabled ?? autoEvolve;
    const nextTrig = patch.trigger ?? evolveTrigger;
    const nextVerifier = patch.verifier_cmd ?? verifierCmd;
    try {
      await api.updateSettings({
        harness_evolution: {
          auto_enabled: nextAuto,
          trigger: nextTrig,
          verifier_cmd: nextVerifier.trim(),
        },
      });
      setAutoEvolve(nextAuto);
      setEvolveTrigger(nextTrig);
      setVerifierCmd(nextVerifier);
      showToast("已保存自动复盘优化设置（改进提案将进入「待办审批」确认）", "ok");
    } catch (err: any) {
      showToast(err?.message || "保存自动复盘设置失败", "error");
    } finally {
      setSavingEvo(false);
    }
  };

  const handleToggleSilent = async (enabled: boolean) => {
    setSilentUpdating(true);
    try {
      const res = await api.updateSilentExtractConfig({ silent_enabled: enabled });
      setSilentState({ config: res.config, status: res.status });
      showToast(enabled ? "已开启后台定时静默提取" : "已暂停后台定时静默提取", "info");
    } catch (err: any) {
      showToast(err?.message || "更新静默提取配置失败", "error");
    } finally {
      setSilentUpdating(false);
    }
  };

  useEffect(() => {
    const dt = silentState?.config?.daily_time;
    if (dt) setDailyTimeDraft(dt);
  }, [silentState?.config?.daily_time]);

  const handleScheduleChange = async (val: string) => {
    setSilentUpdating(true);
    try {
      if (val === "daily") {
        const targetTime = dailyTimeDraft || silentState?.config?.daily_time || "22:00";
        const res = await api.updateSilentExtractConfig({
          schedule_mode: "daily",
          daily_time: targetTime,
        });
        setSilentState({ config: res.config, status: res.status });
        showToast(`已切换为每天 ${res.config.daily_time || targetTime} 定时整理（更省 Token）`, "ok");
      } else {
        const sec = Number(val.replace(/^interval:/, ""));
        if (!Number.isFinite(sec) || sec <= 0) return;
        const res = await api.updateSilentExtractConfig({
          schedule_mode: "interval",
          interval_sec: sec,
        });
        setSilentState({ config: res.config, status: res.status });
        const label =
          sec >= 3600 ? `每 ${Math.round(sec / 3600)} 小时` : `每 ${Math.max(1, Math.round(sec / 60))} 分钟`;
        showToast(`静默提取周期已调整为 ${label}`, "ok");
      }
    } catch (err: any) {
      showToast(err?.message || "更新提取计划失败", "error");
    } finally {
      setSilentUpdating(false);
    }
  };

  const handleDailyTimeCommit = async (nextTime: string) => {
    const clean = (nextTime || "").trim();
    if (!/^\d{2}:\d{2}$/.test(clean)) return;
    if (clean === (silentState?.config?.daily_time || "") && silentState?.config?.schedule_mode === "daily") {
      return;
    }
    setSilentUpdating(true);
    try {
      const res = await api.updateSilentExtractConfig({
        schedule_mode: "daily",
        daily_time: clean,
      });
      setSilentState({ config: res.config, status: res.status });
      showToast(`已设定每天 ${res.config.daily_time || clean} 定时静默整理`, "ok");
    } catch (err: any) {
      showToast(err?.message || "更新定时时间失败", "error");
    } finally {
      setSilentUpdating(false);
    }
  };

  const handleSilentTick = async () => {
    setSilentTicking(true);
    try {
      const res = await api.triggerSilentExtractTick({ force: true });
      setSilentState({ config: res.config, status: res.status });
      if (res.added_count > 0) {
        showToast(`静默扫描完成：扫描 ${res.sessions_scanned} 个空闲会话，新增 ${res.added_count} 条记忆`, "ok");
        await loadMemories();
      } else {
        showToast(
          `静默扫描完成：扫描 ${res.sessions_scanned} 个空闲会话，暂无新增记忆`,
          "info"
        );
      }
    } catch (err: any) {
      showToast(err?.message || "静默扫描失败", "error");
    } finally {
      setSilentTicking(false);
    }
  };

  const handleConsolidateMemories = async () => {
    setConsolidating(true);
    try {
      const res = await api.consolidateMemories();
      if ((res.consolidated_count || 0) > 0) {
        showToast(
          `记忆合并完成：已双时态归档 ${res.consolidated_count} 条重复/过期记忆（共扫描 ${res.scanned} 条）`,
          "ok"
        );
        await loadMemories();
      } else {
        showToast(`已扫描 ${res.scanned} 条活跃记忆，暂无重复或冲突项`, "info");
      }
    } catch (err: any) {
      showToast(err?.message || "记忆合并去重失败", "error");
    } finally {
      setConsolidating(false);
    }
  };

  const [agentExtractStatus, setAgentExtractStatus] = useState<MorphButtonStatus>("idle");

  const openAgentExtractModal = () => {
    setAgentResult(null);
    setAgentExtractStatus("idle");
    if (threads.length > 0 && !agentSessionId) {
      setAgentSessionId(threads[0].session_id);
      setAgentSourceMode("session");
    }
    setAgentModalOpen(true);
  };

  const handleRunAgentExtract = async () => {
    if (agentSourceMode === "session" && !agentSessionId) {
      showToast("请选择一个要提取记忆的对话会话", "error");
      return;
    }
    if (agentSourceMode === "text" && !agentRawText.trim()) {
      showToast("请输入需要 Agent 分析提取的对话或笔记内容", "error");
      return;
    }
    setAgentRunning(true);
    setAgentExtractStatus("loading");
    setAgentResult(null);
    try {
      const res = await api.extractMemoriesWithAgent({
        session_id: agentSourceMode === "session" ? agentSessionId : undefined,
        text: agentSourceMode === "text" ? agentRawText.trim() : undefined,
        provider_id: agentProviderId || undefined,
        scope: agentScope || undefined,
        allow_heuristic_fallback: true,
      });
      setAgentResult(res);
      setAgentExtractStatus("done");
      window.setTimeout(() => setAgentExtractStatus("idle"), 1600);
      showToast(
        `Agent 提取完成（${res.extraction_mode}）：新增 ${res.added} 条${res.skipped > 0 ? `，去重 ${res.skipped} 条` : ""}`,
        res.added > 0 ? "ok" : "info"
      );
      await loadMemories();
    } catch (err: any) {
      setAgentExtractStatus("idle");
      showToast(err?.message || "Agent 智能提取失败", "error");
    } finally {
      setAgentRunning(false);
    }
  };

  useEffect(() => {
    if (!modalOpen && !agentModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover")) return;
        setModalOpen(false);
        setAgentModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen, agentModalOpen]);

  const silentScheduleValue =
    silentState?.config?.schedule_mode === "daily"
      ? "daily"
      : `interval:${silentState?.config?.interval_sec ?? 300}`;

  const silentScheduleOptions = useMemo<SelectOption[]>(() => {
    const base: SelectOption[] = [
      { value: "daily", label: "每天定时", subtitle: "按设定时间每日整理 1 次（最省 Token）" },
      { value: "interval:7200", label: "每 2 小时", subtitle: "低频省 Token" },
      { value: "interval:21600", label: "每 6 小时", subtitle: "半日静默整理" },
      { value: "interval:43200", label: "每 12 小时", subtitle: "早晚各整理一次" },
      { value: "interval:86400", label: "每 24 小时", subtitle: "按 24 小时间隔整理" },
      { value: "interval:1800", label: "每 30 分钟", subtitle: "较高频静默扫描" },
    ];
    if (
      silentScheduleValue.startsWith("interval:") &&
      !base.some((o) => o.value === silentScheduleValue)
    ) {
      const sec = Number(silentScheduleValue.replace("interval:", ""));
      const customLabel =
        sec >= 3600
          ? `每 ${Math.round((sec / 3600) * 10) / 10} 小时`
          : `每 ${Math.max(1, Math.round(sec / 60))} 分钟`;
      base.push({ value: silentScheduleValue, label: customLabel, subtitle: "当前已配置间隔" });
    }
    return base;
  }, [silentScheduleValue]);

  const scopeOptions = useMemo<SelectOption[]>(
    () => [
      { value: "global", label: "全局（跨项目）" },
      { value: "project", label: "项目专属" },
      { value: "agent", label: "Agent 专用" },
      { value: "episode", label: "会话摘要" },
    ],
    []
  );

  const kindOptions = useMemo<SelectOption[]>(
    () => (Object.keys(KIND_LABELS) as MemoryKind[]).map((k) => ({ value: k, label: KIND_LABELS[k] })),
    []
  );

  const importanceOptions = useMemo<SelectOption[]>(
    () => [
      { value: "5", label: "5 · 核心约束" },
      { value: "4", label: "4 · 高优先级" },
      { value: "3", label: "3 · 常规" },
      { value: "2", label: "2 · 参考" },
      { value: "1", label: "1 · 低" },
    ],
    []
  );

  const projectOptions = useMemo<SelectOption[]>(
    () => projects.map((p) => ({ value: p.id, label: p.name, subtitle: p.id })),
    [projects]
  );

  const threadOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "请选择对话会话..." },
      ...threads.map((t) => ({
        value: t.session_id,
        label: t.title || t.session_id,
        subtitle: t.provider_id,
      })),
    ],
    [threads]
  );

  const agentProviderOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "自动（跟随默认/测试模式）" },
      ...acpProviders
        .map((p) => {
          const pid = p.provider_id || p.id || "";
          if (!pid) return null;
          return {
            value: pid,
            label: p.label || pid,
            subtitle: pid,
            statusDot: p.available ? ("online" as const) : ("offline" as const),
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x)),
    ],
    [acpProviders]
  );

  const agentScopeOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "由 Agent 自动判定" },
      { value: "global", label: "全局（跨项目）" },
      { value: "project", label: "项目专属" },
      { value: "agent", label: "Agent 专用" },
    ],
    []
  );

  const openCreate = () => {
    setEditing(null);
    setFormTitle("");
    setFormContent("");
    setFormScope(scopeFilter === "all" ? "global" : scopeFilter);
    setFormProjectId(projects[0]?.id || "");
    setFormKind(kindFilter === "all" ? "fact" : kindFilter);
    setFormImportance(3);
    setFormTags("");
    setModalOpen(true);
  };

  const openEdit = (item: MemoryItem) => {
    setEditing(item);
    setFormTitle(item.title);
    setFormContent(item.content);
    setFormScope(item.scope);
    setFormProjectId(item.project_id || projects[0]?.id || "");
    setFormKind(item.kind);
    setFormImportance(item.importance);
    setFormTags((item.tags || []).join(", "));
    setModalOpen(true);
  };

  const handleSave = async () => {
    if (!formContent.trim()) {
      showToast("请填写记忆内容", "error");
      return;
    }
    setSaving(true);
    try {
      const tags = formTags
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const projId = formScope === "project" ? formProjectId || null : null;
      if (editing) {
        await api.updateMemory(editing.id, {
          title: formTitle.trim() || formContent.trim().slice(0, 48),
          content: formContent.trim(),
          scope: formScope,
          project_id: projId,
          kind: formKind,
          importance: formImportance,
          tags,
        });
        showToast("已更新记忆并同步 Markdown 镜像", "ok");
      } else {
        await api.createMemory({
          title: formTitle.trim() || formContent.trim().slice(0, 48),
          content: formContent.trim(),
          scope: formScope,
          project_id: projId,
          kind: formKind,
          importance: formImportance,
          tags,
        });
        showToast("已写入本地记忆库", "ok");
      }
      setModalOpen(false);
      await loadMemories();
    } catch (err: any) {
      showToast(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleValidity = async (item: MemoryItem) => {
    try {
      if (item.is_active) {
        await api.invalidateMemory(item.id);
        showToast("已标记为双时态失效（保留审计历史）", "info");
      } else {
        await api.restoreMemory(item.id);
        showToast("已恢复为生效状态", "ok");
      }
      await loadMemories();
    } catch (err: any) {
      showToast(err?.message || "操作失败", "error");
    }
  };

  const handleDelete = async (item: MemoryItem) => {
    try {
      await api.deleteMemory(item.id);
      showToast("已永久删除记忆", "info");
      await loadMemories();
    } catch (err: any) {
      showToast(err?.message || "删除失败", "error");
    }
  };

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        {/* Clean Header matching PluginsView */}
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">{t("memory.title")}</h2>
            <p className="ade-clean-subtitle">{t("memory.subtitle")}</p>
          </div>
          <div className="ade-clean-actions">
            <SlidingIndicatorTrack activeKey={scopeFilter} className="ade-pill-tabs">
              {(["all", "global", "project", "episode"] as const).map((sc) => (
                <button
                  key={sc}
                  type="button"
                  className={`ade-pill-tab ${scopeFilter === sc ? "active" : ""}`}
                  onClick={() => setScopeFilter(sc)}
                >
                  {sc === "all"
                    ? t("common.all")
                    : sc === "global"
                      ? pick("全局", "Global")
                      : sc === "project"
                        ? pick("项目", "Project")
                        : pick("会话摘要", "Episodes")}
                </button>
              ))}
            </SlidingIndicatorTrack>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={loading}
              onClick={() => void loadMemories()}
            >
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              <span>{t("common.refresh")}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              data-testid="memory-agent-extract-btn"
              onClick={openAgentExtractModal}
            >
              <Bot size={13} />
              <span>{pick("Agent 智能提取", "AI Extract")}</span>
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={openCreate}>
              <Plus size={13} />
              <span>{pick("新建记忆", "New Memory")}</span>
            </button>
          </div>
        </div>

        {/* Compact Telemetry Strip — Unified Numeric Baselines */}
        <div className="bot-kpi-strip">
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">{pick("生效中记忆", "Active Memories")}</span>
            <div className="bot-kpi-value mono">
              <span className={`dot ${(stats?.active ?? 0) > 0 ? "online" : ""}`} />
              <strong>{stats?.active ?? 0}</strong>
              <span className="bot-kpi-sub">
                <span className="bot-kpi-sub-part">{pick("条", "total")}</span>
                <span className="bot-kpi-sub-part">· {pick("全局", "Global")} {stats?.by_scope?.global ?? 0}</span>
                <span className="bot-kpi-sub-part">· {pick("项目", "Project")} {stats?.by_scope?.project ?? 0}</span>
              </span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">会话要点摘要</span>
            <div className="bot-kpi-value mono">
              <strong>{stats?.by_scope?.episode ?? 0}</strong>
              <span className="bot-kpi-sub">条自动提炼</span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">已更新历史</span>
            <div className="bot-kpi-value mono">
              <strong>{stats?.invalidated ?? 0}</strong>
              <span className="bot-kpi-sub">条归档留痕</span>
            </div>
          </div>
        </div>

        {/* R4: Scheduled Silent Background Extraction Status & Config Bar */}
        <div className="ade-silent-bar" data-testid="memory-silent-bar">
          <div className="ade-silent-bar-left">
            <span className={`dot ${silentState?.config?.silent_enabled ? "online" : ""}`} />
            <strong style={{ fontSize: 12.5 }}>定时静默提取</strong>
            <label className="ade-switch" style={{ marginLeft: 4 }}>
              <input
                type="checkbox"
                checked={silentState?.config?.silent_enabled ?? true}
                disabled={silentUpdating}
                data-testid="memory-silent-toggle"
                onChange={(e) => void handleToggleSilent(e.target.checked)}
              />
              <span>{silentState?.config?.silent_enabled ?? true ? "已开启" : "已暂停"}</span>
            </label>
            <SelectPopover
              size="xs"
              ariaLabel="静默提取计划"
              testId="memory-silent-interval"
              minMenuWidth={220}
              maxMenuWidth={280}
              style={{ width: 118 }}
              value={silentScheduleValue}
              options={silentScheduleOptions}
              disabled={silentUpdating}
              onChange={(val) => void handleScheduleChange(val)}
            />
            {silentState?.config?.schedule_mode === "daily" && (
              <input
                type="time"
                className="ade-silent-time-input mono"
                data-testid="memory-silent-daily-time"
                aria-label="每日定时提取时间"
                title="设定每天自动静默整理的本地时间（24 小时制）"
                value={dailyTimeDraft}
                disabled={silentUpdating}
                onChange={(e) => {
                  const next = e.target.value;
                  setDailyTimeDraft(next);
                  void handleDailyTimeCommit(next);
                }}
              />
            )}
            <span className="wf-muted" style={{ fontSize: 11.5 }}>
              {silentState?.status?.last_run_at
                ? `${silentState.config.schedule_mode === "daily" ? `每天 ${silentState.config.daily_time || "22:00"} · ` : ""}上次扫描：新增 ${silentState.status.memories_added} 条 / 扫描 ${silentState.status.sessions_scanned} 会话（共 ${silentState.status.total_runs} 次）`
                : silentState?.config?.schedule_mode === "daily"
                  ? `每天 ${silentState.config.daily_time || "22:00"} 静默整理一次，白天零 Token 消耗`
                  : "后台仅在会话空闲时静默运行，零弹窗打扰"}
            </span>
          </div>
          <div className="ade-silent-bar-right">
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              disabled={consolidating}
              data-testid="memory-consolidate-btn"
              title="自动检测近重复与新旧冲突记忆，以双时态 superseded_by 归档旧条目（保留完整审计记录）"
              onClick={() => void handleConsolidateMemories()}
            >
              {consolidating ? <Loader2 size={12} className="spin" /> : <Archive size={12} />}
              <span>{consolidating ? "整理中…" : "合并去重"}</span>
            </button>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              disabled={silentTicking}
              data-testid="memory-silent-tick-btn"
              onClick={() => void handleSilentTick()}
            >
              {silentTicking ? <Loader2 size={12} className="spin" /> : <Zap size={12} />}
              <span>{silentTicking ? "扫描中…" : "立即静默扫描"}</span>
            </button>
          </div>
        </div>

        {/* Auto post-run workflow review & optimization settings */}
        <div className="ade-harness2-bar" data-testid="memory-auto-evolve-bar">
          <div className="ade-harness2-bar-top">
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
              <Sparkles size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
              <strong style={{ fontSize: 12.5 }}>流程自动复盘与优化</strong>
              <span className="wf-muted" style={{ fontSize: 11.5 }}>
                生成的改进建议会送入「待办审批」，经你确认后才会正式生效
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <SelectPopover
                size="xs"
                ariaLabel="自动分析时机"
                value={evolveTrigger}
                minMenuWidth={150}
                options={[
                  { value: "on_failure", label: "仅失败/异常时分析" },
                  { value: "always", label: "每次运行后自动分析" },
                ]}
                onChange={(val) => void handleSaveAutoEvolve({ trigger: val === "always" ? "always" : "on_failure" })}
              />
              <label
                className="ade-switch"
                title="开启后，工作流运行结束时自动分析改进点并生成对比提案（需人工确认后才会生效）"
              >
                <input
                  type="checkbox"
                  data-testid="harness2-auto-toggle"
                  checked={autoEvolve}
                  disabled={savingEvo}
                  onChange={(e) => void handleSaveAutoEvolve({ auto_enabled: e.target.checked })}
                />
                <span style={{ fontSize: 12 }}>运行后自动分析优化</span>
              </label>
            </div>
          </div>
          {autoEvolve && (
            <div className="ade-harness2-verifier-row">
              <span style={{ fontSize: 11.5, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                自动验证命令（可选）：
              </span>
              <input
                className="input mono"
                style={{ flex: 1, minWidth: 180, height: 28, fontSize: 11.5 }}
                data-testid="harness2-verifier-input"
                placeholder="如 cargo test / pytest / npm run build（用于自动验证优化效果，留空按运行结果判定）"
                value={verifierCmd}
                onChange={(e) => setVerifierCmd(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={savingEvo}
                data-testid="harness2-save-verifier-btn"
                onClick={() => void handleSaveAutoEvolve({ verifier_cmd: verifierCmd })}
              >
                保存
              </button>
            </div>
          )}
        </div>

        {/* Hybrid Search + Kind Filter Bar */}
        <div className="mem-toolbar">
          <div
            className="mem-search-box"
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("button")) return;
              e.currentTarget.querySelector("input")?.focus();
            }}
          >
            <Search size={14} className="mem-search-ico" />
            <input
              className="mem-search-input"
              placeholder="混合检索记忆（支持中文关键词、实体型号如 W6855、标签）..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button type="button" className="ade-icon-btn" onClick={() => setQuery("")} title="清空搜索">
                <X size={13} />
              </button>
            )}
          </div>

          <div className="mem-filter-row">
            <div className="mem-kind-chips">
              <button
                type="button"
                className={`mem-chip ${kindFilter === "all" ? "active" : ""}`}
                onClick={() => setKindFilter("all")}
              >
                全部类型
              </button>
              {(["directive", "preference", "fact", "decision", "lesson", "episode"] as MemoryKind[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`mem-chip ${kindFilter === k ? "active" : ""}`}
                  onClick={() => setKindFilter(k)}
                >
                  {KIND_LABELS[k]}
                </button>
              ))}
            </div>

            <label className="mem-toggle-check">
              <input
                type="checkbox"
                checked={includeInvalidated}
                onChange={(e) => setIncludeInvalidated(e.target.checked)}
              />
              <span>显示已失效历史</span>
            </label>
          </div>
        </div>

        {/* Memory Cards List */}
        {items.length === 0 ? (
          <div className="bot-empty-panel">
            <div className="bot-empty-icon">
              <Sparkles size={18} />
            </div>
            <div className="bot-empty-title">{query.trim() ? "没有匹配的记忆条目" : "记忆库还是空的"}</div>
            <p className="bot-empty-desc">
              你可以手动记录个人偏好或项目规范，也可以在任意对话顶部点击「提炼记忆」，让 AI 自动沉淀常用经验。
            </p>
            {!query.trim() && (
              <button type="button" className="btn btn-sm btn-primary" onClick={openCreate}>
                <Plus size={13} />
                <span>创建第一条记忆</span>
              </button>
            )}
          </div>
        ) : (
          <div className="mem-list">
            {items.map((item) => (
              <article key={item.id} className={`mem-card ${item.is_active ? "" : "invalidated"}`}>
                <div className="mem-card-head">
                  <div className="mem-card-title-wrap">
                    <span className={`badge ${KIND_TONE[item.kind] || ""}`}>{KIND_LABELS[item.kind] || item.kind}</span>
                    <span className="mem-scope-tag">
                      {item.scope === "project" && item.project_id ? (
                        <>
                          <FolderGit2 size={11} />
                          <span>{projectNameById[item.project_id] || item.project_id}</span>
                        </>
                      ) : (
                        SCOPE_LABELS[item.scope] || item.scope
                      )}
                    </span>
                    <h3 className="mem-card-title">{item.title}</h3>
                    {!item.is_active && <span className="badge badge-amber">已失效</span>}
                  </div>
                  <div className="mem-card-actions">
                    <button type="button" className="btn btn-xs btn-ghost" title="编辑" onClick={() => openEdit(item)}>
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      title={item.is_active ? "双时态标记失效（保留历史）" : "恢复为生效状态"}
                      onClick={() => void handleToggleValidity(item)}
                    >
                      {item.is_active ? <Archive size={12} /> : <RotateCcw size={12} />}
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      style={{ color: "var(--danger)" }}
                      title="永久删除"
                      onClick={() => void handleDelete(item)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                <div className="mem-card-body">{item.content}</div>

                <div className="mem-card-foot">
                  <div className="mem-meta-tags">
                    {(item.tags || []).map((t) => (
                      <span key={t} className="mem-tag-pill">
                        <Tag size={10} />
                        {t}
                      </span>
                    ))}
                    {(item.entities || []).slice(0, 4).map((e) => (
                      <span key={e} className="mem-entity-pill mono">
                        {e}
                      </span>
                    ))}
                  </div>
                  <div className="mem-meta-right mono">
                    <span title={pick("重要度", "Importance")}>P{item.importance}</span>
                    {typeof item.score === "number" && (
                      <span title={pick("混合召回得分", "Hybrid recall score")}>
                        {pick("相关度", "score")} {item.score.toFixed(2)}
                      </span>
                    )}
                    <span title={pick("召回次数", "Recall hits")}>
                      {pick("命中", "hits")} {item.access_count}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                      <Clock size={11} />
                      {fmtDate(item.valid_until || item.updated_at)}
                    </span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {/* Create / Edit Memory Modal */}
      {modalOpen && createPortal(
        <div className="modal-backdrop" onClick={() => setModalOpen(false)}>
          <div className="modal-card" role="dialog" aria-modal="true" aria-label={editing ? "编辑记忆" : "新建持久化记忆"} style={{ width: 540, maxWidth: "92vw" }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                <Brain size={16} style={{ color: "var(--violet)" }} />
                <span>{editing ? "编辑记忆" : "新建持久化记忆"}</span>
              </div>
              <button type="button" className="ade-icon-btn" aria-label="关闭" onClick={() => setModalOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div>
                <label className="field-label">标题</label>
                <input
                  className="input"
                  placeholder="例如：W6855 固件编译链约定 / 代码风格偏好"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                <div>
                  <label className="field-label">作用域</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="作用域"
                    value={formScope}
                    options={scopeOptions}
                    onChange={(val) => setFormScope(val as MemoryScope)}
                  />
                </div>
                <div>
                  <label className="field-label">类型</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="类型"
                    value={formKind}
                    options={kindOptions}
                    onChange={(val) => setFormKind(val as MemoryKind)}
                  />
                </div>
                <div>
                  <label className="field-label">重要度 (1-5)</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="重要度"
                    value={String(formImportance)}
                    options={importanceOptions}
                    onChange={(val) => setFormImportance(Number(val))}
                  />
                </div>
              </div>

              {formScope === "project" && (
                <div>
                  <label className="field-label">绑定项目</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="绑定项目"
                    value={formProjectId}
                    options={projectOptions}
                    placeholder="请选择绑定项目"
                    onChange={(val) => setFormProjectId(val)}
                  />
                </div>
              )}

              <div>
                <label className="field-label">记忆内容（本地保存，支持中英文快速搜索）</label>
                <textarea
                  className="input"
                  rows={5}
                  placeholder="写明具体事实、决策或偏好（包含明确的文件路径、型号、分支或规则更容易被精准召回）..."
                  value={formContent}
                  onChange={(e) => setFormContent(e.target.value)}
                />
              </div>

              <div>
                <label className="field-label">标签（逗号分隔，可选）</label>
                <input
                  className="input"
                  placeholder="例如：W6855, 编译链, Keil"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setModalOpen(false)}>
                取消
              </button>
              <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={() => void handleSave()}>
                {saving ? "保存中..." : "保存记忆"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* R4: Active Agent Intelligent Memory Extraction Modal */}
      {agentModalOpen && createPortal(
        <div className="modal-backdrop" onClick={() => setAgentModalOpen(false)}>
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="Agent 智能记忆提取"
            style={{ width: 560, maxWidth: "92vw" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                <Bot size={16} style={{ color: "var(--accent)" }} />
                <span>Agent 智能记忆提取</span>
              </div>
              <button type="button" className="ade-icon-btn" aria-label="关闭" onClick={() => setAgentModalOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <SlidingIndicatorTrack activeKey={agentSourceMode} className="ade-pill-tabs" style={{ alignSelf: "flex-start" }}>
                <button
                  type="button"
                  className={`ade-pill-tab ${agentSourceMode === "session" ? "active" : ""}`}
                  onClick={() => setAgentSourceMode("session")}
                >
                  从对话会话提取
                </button>
                <button
                  type="button"
                  className={`ade-pill-tab ${agentSourceMode === "text" ? "active" : ""}`}
                  onClick={() => setAgentSourceMode("text")}
                >
                  粘贴文本/笔记提取
                </button>
              </SlidingIndicatorTrack>

              {agentSourceMode === "session" ? (
                <div>
                  <label className="field-label">选择最近对话会话</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="选择最近对话会话"
                    value={agentSessionId}
                    options={threadOptions}
                    placeholder="请选择对话会话..."
                    minMenuWidth={280}
                    maxMenuWidth={480}
                    onChange={(val) => setAgentSessionId(val)}
                  />
                </div>
              ) : (
                <div>
                  <label className="field-label">待提炼文本（按隐私模式自动隐藏敏感信息后再交由 AI 提炼）</label>
                  <textarea
                    className="input"
                    rows={5}
                    data-testid="agent-extract-textarea"
                    placeholder="粘贴会议纪要、架构决策、排查结论或个人开发偏好..."
                    value={agentRawText}
                    onChange={(e) => setAgentRawText(e.target.value)}
                  />
                </div>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div>
                  <label className="field-label">执行引擎（可选）</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="执行引擎"
                    value={agentProviderId}
                    options={agentProviderOptions}
                    minMenuWidth={280}
                    maxMenuWidth={420}
                    onChange={(val) => setAgentProviderId(val)}
                  />
                </div>
                <div>
                  <label className="field-label">默认作用域（可选）</label>
                  <SelectPopover
                    size="md"
                    ariaLabel="默认作用域"
                    value={agentScope}
                    options={agentScopeOptions}
                    minMenuWidth={180}
                    maxMenuWidth={260}
                    onChange={(val) => setAgentScope(val as "" | MemoryScope)}
                  />
                </div>
              </div>

              {agentResult && (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: "1px solid var(--border)",
                    background: "var(--surface-rail)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>
                    提炼完成（{agentResult.extraction_mode} · 引擎 {agentResult.provider_id}）：新增{" "}
                    {agentResult.added} 条，去重跳过 {agentResult.skipped} 条
                  </div>
                  {(agentResult.items || []).map((it) => (
                    <div key={it.id} style={{ padding: "3px 0", color: "var(--text-secondary)" }}>
                      · <strong>{it.title}</strong> — {it.content.slice(0, 80)}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAgentModalOpen(false)}>
                关闭
              </button>
              <MorphActionButton
                status={agentExtractStatus}
                idleLabel="开始 Agent 提取"
                loadingLabel="Agent 提炼中…"
                doneLabel="提取完成"
                idleIcon={<Sparkles size={13} />}
                className="btn btn-sm btn-primary"
                disabled={agentRunning}
                testId="agent-extract-submit-btn"
                onClick={() => void handleRunAgentExtract()}
              />
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
