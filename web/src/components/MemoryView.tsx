import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  Brain,
  Clock,
  FolderGit2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type { MemoryItem, MemoryKind, MemoryScope, MemoryStats } from "../types";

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
  const projects = useWorkbenchStore((s) => s.projects);

  const [items, setItems] = useState<MemoryItem[]>([]);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [loading, setLoading] = useState(false);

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

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModalOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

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
            <div className="ade-pill-tabs">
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
            </div>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={loading}
              onClick={() => void loadMemories()}
            >
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              <span>刷新</span>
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
            <div className="bot-empty-title">{query.trim() ? "没有匹配的记忆条目" : "本地记忆库还是空的"}</div>
            <p className="bot-empty-desc">
              你可以手动添加全局偏好或项目规范，也可以在任意对话顶部点击「提炼记忆」，或在对话中让 Agent 调用{" "}
              <code className="mono">orlo_memory_save</code> 自动沉淀。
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
                  placeholder="例如：W6855 固件编译链约定 / 代码风格偏好"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                <div>
                  <label className="field-label">作用域</label>
                  <select
                    className="input"
                    value={formScope}
                    onChange={(e) => setFormScope(e.target.value as MemoryScope)}
                  >
                    <option value="global">全局（跨项目）</option>
                    <option value="project">项目专属</option>
                    <option value="agent">Agent 专用</option>
                    <option value="episode">会话摘要</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">类型</label>
                  <select
                    className="input"
                    value={formKind}
                    onChange={(e) => setFormKind(e.target.value as MemoryKind)}
                  >
                    {(Object.keys(KIND_LABELS) as MemoryKind[]).map((k) => (
                      <option key={k} value={k}>
                        {KIND_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="field-label">重要度 (1-5)</label>
                  <select
                    className="input"
                    value={formImportance}
                    onChange={(e) => setFormImportance(Number(e.target.value))}
                  >
                    <option value={5}>5 · 核心约束</option>
                    <option value={4}>4 · 高优先级</option>
                    <option value={3}>3 · 常规</option>
                    <option value={2}>2 · 参考</option>
                    <option value={1}>1 · 低</option>
                  </select>
                </div>
              </div>

              {formScope === "project" && (
                <div>
                  <label className="field-label">绑定项目</label>
                  <select
                    className="input"
                    value={formProjectId}
                    onChange={(e) => setFormProjectId(e.target.value)}
                  >
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.id})
                      </option>
                    ))}
                  </select>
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
    </div>
  );
};
