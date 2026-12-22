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
    const onSilentExtracted = () => {
      void loadSilentStatus();
      void loadMemories();
    };
    window.addEventListener("wf:memory_silent_extracted", onSilentExtracted);
    return () => window.removeEventListener("wf:memory_silent_extracted", onSilentExtracted);
  }, [loadSilentStatus, loadMemories]);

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

  const handleIntervalChange = async (intervalSec: number) => {
    setSilentUpdating(true);
    try {
      const res = await api.updateSilentExtractConfig({ interval_sec: intervalSec });
      setSilentState({ config: res.config, status: res.status });
      showToast(`静默提取周期已调整为 ${Math.round(intervalSec / 60)} 分钟`, "ok");
    } catch (err: any) {
      showToast(err?.message || "更新周期失败", "error");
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

  const silentIntervalOptions = useMemo<SelectOption[]>(
    () => [
      { value: "60", label: "每 1 分钟", subtitle: "高频扫描空闲会话" },
      { value: "300", label: "每 5 分钟", subtitle: "推荐默认周期" },
      { value: "900", label: "每 15 分钟", subtitle: "低频节能" },
      { value: "1800", label: "每 30 分钟", subtitle: "长周期静默整理" },
    ],
    []
  );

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
            <h2 className="ade-clean-title" style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <Brain size={20} style={{ color: "var(--violet)" }} />
              <span>记忆库</span>
            </h2>
            <p className="ade-clean-subtitle">
              本地长期项目记忆（支持全文检索与本地镜像{stats?.memory_dir ? ` · ${stats.memory_dir}` : ""}），新建会话时按项目自动注入。
            </p>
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
                  {sc === "all" ? "全部" : SCOPE_LABELS[sc]}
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
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              data-testid="memory-agent-extract-btn"
              onClick={openAgentExtractModal}
            >
              <Bot size={13} />
              <span>Agent 智能提取</span>
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={openCreate}>
              <Plus size={13} />
              <span>新建记忆</span>
            </button>
          </div>
        </div>

        {/* Compact Telemetry Strip — Unified Numeric Baselines */}
        <div className="bot-kpi-strip">
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">生效中记忆</span>
            <div className="bot-kpi-value mono">
              <span className={`dot ${(stats?.active ?? 0) > 0 ? "online" : ""}`} />
              <strong>{stats?.active ?? 0}</strong>
              <span className="bot-kpi-sub">
                条 · 全局 {stats?.by_scope?.global ?? 0} · 项目 {stats?.by_scope?.project ?? 0}
              </span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">会话折叠摘要</span>
            <div className="bot-kpi-value mono">
              <strong>{stats?.by_scope?.episode ?? 0}</strong>
              <span className="bot-kpi-sub">条自动提炼</span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">失效历史归档</span>
            <div className="bot-kpi-value mono">
              <strong>{stats?.invalidated ?? 0}</strong>
              <span className="bot-kpi-sub">条双时态留痕</span>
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
              ariaLabel="静默提取间隔"
              testId="memory-silent-interval"
              minMenuWidth={150}
              maxMenuWidth={220}
              style={{ width: 112 }}
              value={String(silentState?.config?.interval_sec ?? 300)}
              options={silentIntervalOptions}
              disabled={silentUpdating}
              onChange={(val) => void handleIntervalChange(Number(val))}
            />
            <span className="wf-muted" style={{ fontSize: 11.5 }}>
              {silentState?.status?.last_run_at
                ? `上次扫描：新增 ${silentState.status.memories_added} 条 / 扫描 ${silentState.status.sessions_scanned} 会话（共 ${silentState.status.total_runs} 次）`
                : "后台仅在会话空闲时静默运行，零弹窗打扰"}
            </span>
          </div>
          <div className="ade-silent-bar-right">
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
              placeholder="混合检索记忆（支持中文关键词、实体型号如架构规范、偏好、标签）..."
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
            <div className="bot-empty-title">{query.trim() ? "没有匹配的记忆条目" : "本地记忆库还是空的"}</div>
            <p className="bot-empty-desc">
              你可以手动添加全局偏好或项目规范，也可以在任意对话顶部点击「提炼记忆」，或在对话中让 Agent 调用{" "}
              <code className="mono">wf_memory_save</code> 自动沉淀。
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
                    <span title="重要度">P{item.importance}</span>
                    {typeof item.score === "number" && <span title="混合召回得分">score {item.score.toFixed(2)}</span>}
                    <span title="召回次数">命中 {item.access_count}</span>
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
                  placeholder="例如：示例项目 固件编译链约定 / 代码风格偏好"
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
                <label className="field-label">记忆内容（将同步落盘为 Markdown 并建 FTS5 索引）</label>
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
                  placeholder="例如：示例项目, 编译链, Keil"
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
                  <label className="field-label">待提炼文本（自动经 PrivacyGate 脱敏后再交由 Agent 提炼）</label>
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
