import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight,
  Check,
  Cpu,
  GitFork,
  Network,
  Pencil,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { HarnessAvatar } from "./HarnessAvatar";
import type { OrchestratorCatalog, OrchestratorProfile, OrchestratorRoleBinding } from "../types";

const DEFAULT_ROLES = ["planner", "coder", "researcher", "reviewer"] as const;
const ROLE_ORDER = ["planner", "researcher", "coder", "reviewer"];

const ROLE_LABELS: Record<string, string> = {
  planner: "规划 / 架构 (planner)",
  coder: "编码 / 实现 (coder)",
  researcher: "检索 / 调研 (researcher)",
  reviewer: "只读审阅 (reviewer)",
};

const ROLE_META: Record<string, { short: string; tone: string }> = {
  planner: { short: "规划", tone: "role-violet" },
  researcher: { short: "检索", tone: "role-cyan" },
  coder: { short: "编码", tone: "role-amber" },
  reviewer: { short: "审阅", tone: "role-emerald" },
};

interface ModeMeta {
  label: string;
  tone: string;
  Icon: React.FC<{ size?: number }>;
}

const MODE_META: Record<string, ModeMeta> = {
  single: { label: "单引擎", tone: "tone-slate", Icon: Cpu },
  lead_worker: { label: "主从委派", tone: "tone-blue", Icon: GitFork },
  builder_reviewer: { label: "写审分离", tone: "tone-violet", Icon: ShieldCheck },
  role_router: { label: "多角色路由", tone: "tone-emerald", Icon: Network },
};

function getModeMeta(mode: string): ModeMeta {
  return MODE_META[mode] || { label: mode || "自定义", tone: "tone-slate", Icon: GitFork };
}

function getRoleMeta(role: string): { short: string; tone: string } {
  return ROLE_META[role] || { short: role, tone: "role-slate" };
}

function sortRoleEntries(entries: Array<[string, OrchestratorRoleBinding]>): Array<[string, OrchestratorRoleBinding]> {
  return [...entries].sort(([a], [b]) => {
    const ia = ROLE_ORDER.indexOf(a);
    const ib = ROLE_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

interface OrchestratorSectionProps {
  searchQuery?: string;
  onClearSearch?: () => void;
  onMatchCountChange?: (count: number) => void;
}

export const OrchestratorSection: React.FC<OrchestratorSectionProps> = ({
  searchQuery = "",
  onClearSearch,
  onMatchCountChange,
}) => {
  const showToast = useRunStore((s) => s.showToast);
  const [catalog, setCatalog] = useState<OrchestratorCatalog | null>(null);
  const [loading, setLoading] = useState(false);

  // Editor modal state
  const [editing, setEditing] = useState<OrchestratorProfile | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getOrchestratorCatalog();
      setCatalog(res);
    } catch {
      // Ignore if backend not restarted yet
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEditing(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing]);

  const handleSetDefault = async (profileId: string) => {
    try {
      await api.setDefaultOrchestratorProfile(profileId);
      const target = catalog?.profiles?.find((p) => p.id === profileId);
      showToast(`已切换默认编排：${target?.name || profileId}`, "ok");
      await load();
    } catch (err: any) {
      showToast(err?.message || "设置默认预设失败", "error");
    }
  };

  const handleDelete = async (profileId: string) => {
    try {
      await api.deleteOrchestratorProfile(profileId);
      showToast("已删除编排预设", "info");
      await load();
    } catch (err: any) {
      showToast(err?.message || "删除失败", "error");
    }
  };

  const openNew = () => {
    const firstPid = catalog?.providers?.[0]?.provider_id || "agy-acp";
    const secondPid = catalog?.providers?.[1]?.provider_id || firstPid;
    setEditing({
      id: `custom_${Date.now().toString(36).slice(-4)}`,
      name: "自定义多 ACP 编排",
      mode: "role_router",
      description: "按角色自动把子任务路由给不同的本机 ACP 引擎与模型。",
      roles: {
        planner: { provider_id: firstPid, model: "", effort: "high", supervision_mode: "triage" },
        coder: { provider_id: secondPid, model: "", effort: "high", supervision_mode: "dev" },
        reviewer: { provider_id: firstPid, model: "", effort: "high", supervision_mode: "triage" },
      },
      system_instruction:
        "可按角色调用 orlo_acp_delegate(role='planner'|'coder'|'reviewer', ...) 或 orlo_acp_fanout(...) 协同完成任务。",
    });
  };

  const updateRoleField = (roleName: string, field: keyof OrchestratorRoleBinding, val: string) => {
    if (!editing) return;
    const prev = editing.roles?.[roleName] || {
      provider_id: catalog?.providers?.[0]?.provider_id || "agy-acp",
      model: "",
      effort: "default",
      supervision_mode: "triage",
    };
    setEditing({
      ...editing,
      roles: {
        ...editing.roles,
        [roleName]: { ...prev, [field]: val },
      },
    });
  };

  const toggleRoleEnabled = (roleName: string) => {
    if (!editing) return;
    const next = { ...(editing.roles || {}) };
    if (next[roleName]) {
      delete next[roleName];
    } else {
      next[roleName] = {
        provider_id: catalog?.providers?.[0]?.provider_id || "agy-acp",
        model: "",
        effort: "default",
        supervision_mode: roleName === "coder" ? "dev" : "triage",
      };
    }
    setEditing({ ...editing, roles: next });
  };

  const handleSave = async () => {
    if (!editing || !editing.id.trim()) return;
    setSaving(true);
    try {
      await api.upsertOrchestratorProfile(editing.id.trim(), editing);
      showToast(`已保存编排预设「${editing.name}」`, "ok");
      setEditing(null);
      await load();
    } catch (err: any) {
      showToast(err?.message || "保存预设失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const profiles = catalog?.profiles || [];
  const providers = catalog?.providers || [];

  const getProviderLabel = useCallback(
    (providerId: string) => {
      const hit = providers.find((p) => p.provider_id === providerId);
      return hit?.label || providerId;
    },
    [providers]
  );

  const defaultProfile = profiles.find((p) => p.id === catalog?.default_profile);
  const queryLower = searchQuery.trim().toLowerCase();

  const filteredProfiles = useMemo(() => {
    if (!queryLower) return profiles;
    return profiles.filter((prof) => {
      const modeLabel = getModeMeta(prof.mode).label;
      const roleHay = Object.entries(prof.roles || {})
        .map(([rn, rc]) => `${rn} ${getRoleMeta(rn).short} ${rc.provider_id} ${rc.model || ""}`)
        .join(" ");
      const hay = `${prof.name} ${prof.id} ${prof.mode} ${modeLabel} ${prof.description || ""} ${roleHay}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [profiles, queryLower]);

  useEffect(() => {
    onMatchCountChange?.(filteredProfiles.length);
  }, [filteredProfiles.length, onMatchCountChange]);

  return (
    <section className="ade-dir-section">
      <div
        className="ade-dir-section-head"
        style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}
      >
        <div>
          <h3>多 ACP 模型编排器</h3>
          <p>
            按角色在多个本机 ACP 引擎间协同规划、编码与只读审阅（共 {profiles.length} 套预设
            {defaultProfile ? ` · 默认：${defaultProfile.name}` : ""}）。
          </p>
        </div>
        <button type="button" className="btn btn-sm btn-secondary" onClick={openNew}>
          <Plus size={13} />
          <span>新建编排预设</span>
        </button>
      </div>

      {loading && profiles.length === 0 ? (
        <div className="ade-dir-empty">正在加载编排预设...</div>
      ) : filteredProfiles.length === 0 ? (
        <div className="ade-dir-empty" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
          <span>{queryLower ? "没有匹配的编排预设" : "暂无编排预设"}</span>
          {queryLower && onClearSearch && (
            <button type="button" className="btn btn-xs btn-secondary" onClick={onClearSearch}>
              清空搜索
            </button>
          )}
        </div>
      ) : (
        <div className="orch-grid">
          {filteredProfiles.map((prof) => {
            const isDefault = catalog?.default_profile === prof.id;
            const roleEntries = sortRoleEntries(Object.entries(prof.roles || {}));
            const modeMeta = getModeMeta(prof.mode);
            const ModeIcon = modeMeta.Icon;

            return (
              <div
                key={prof.id}
                role="button"
                tabIndex={0}
                aria-pressed={isDefault}
                title={isDefault ? "当前默认编排预设" : "点击切换为默认编排预设"}
                className={`orch-card ${isDefault ? "is-default" : ""}`}
                onClick={() => {
                  if (!isDefault) void handleSetDefault(prof.id);
                }}
                onKeyDown={(e) => {
                  if ((e.key === "Enter" || e.key === " ") && !isDefault) {
                    e.preventDefault();
                    void handleSetDefault(prof.id);
                  }
                }}
              >
                <div className="orch-card-head">
                  <div className="orch-card-identity">
                    <span className={`orch-mode-icon ${modeMeta.tone}`} aria-hidden="true">
                      <ModeIcon size={16} />
                    </span>
                    <div className="orch-card-title-block">
                      <div className="orch-card-name">{prof.name}</div>
                      <div className="orch-card-sub">
                        <span className="orch-mode-tag" title={prof.mode}>
                          {modeMeta.label}
                        </span>
                        <span className="orch-sub-dot" aria-hidden="true">·</span>
                        <span>{roleEntries.length > 0 ? `${roleEntries.length} 个角色` : "单引擎直连"}</span>
                      </div>
                    </div>
                  </div>
                  <div className="orch-card-status" onClick={(e) => e.stopPropagation()}>
                    {isDefault ? (
                      <span className="orch-active-pill">
                        <span className="orch-active-dot" aria-hidden="true" />
                        <span>默认生效</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="orch-default-btn"
                        title="设为新建会话默认编排模式"
                        onClick={() => void handleSetDefault(prof.id)}
                      >
                        <Check size={12} />
                        <span>设为默认</span>
                      </button>
                    )}
                  </div>
                </div>

                {prof.description && <p className="orch-card-desc">{prof.description}</p>}

                <div className="orch-topology">
                  {roleEntries.length > 0 ? (
                    <div className="orch-route-list">
                      {roleEntries.map(([rname, rcfg]) => {
                        const rmeta = getRoleMeta(rname);
                        const isWritable = rcfg.supervision_mode === "dev";
                        const pLabel = getProviderLabel(rcfg.provider_id);
                        return (
                          <div
                            key={rname}
                            className="orch-route-row"
                            title={`${rname} → ${pLabel} (${rcfg.provider_id})${rcfg.model ? ` / ${rcfg.model}` : ""} · ${
                              isWritable ? "可写" : "只读"
                            }`}
                          >
                            <span className={`orch-route-role ${rmeta.tone}`}>{rmeta.short}</span>
                            <ArrowRight size={11} className="orch-route-arrow" aria-hidden="true" />
                            <div className="orch-route-target">
                              <HarnessAvatar providerId={rcfg.provider_id} size={14} className="orch-route-avatar" />
                              <span className="orch-route-provider">{rcfg.provider_id}</span>
                              {rcfg.model && (
                                <span className="orch-route-model mono" title={rcfg.model}>
                                  {rcfg.model}
                                </span>
                              )}
                            </div>
                            <span className={`orch-perm-chip ${isWritable ? "writable" : "readonly"}`}>
                              {isWritable ? "可写" : "只读"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="orch-direct-bar">
                      <Zap size={13} className="orch-direct-icon" aria-hidden="true" />
                      <span className="orch-direct-text">由当前会话所选 ACP 引擎直连执行</span>
                      <span className="orch-direct-badge">零委派开销</span>
                    </div>
                  )}
                </div>

                <div className="orch-card-foot">
                  <div className="orch-card-foot-meta">
                    <span className="orch-card-id mono">{prof.id}</span>
                    {prof.auto_review_on_diff && (
                      <span className="orch-auto-tag">Diff 自动审阅</span>
                    )}
                  </div>
                  <div className="orch-card-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="orch-foot-btn"
                      title="编辑角色路由表"
                      onClick={() => setEditing(JSON.parse(JSON.stringify(prof)))}
                    >
                      <Pencil size={12} />
                      <span>编辑</span>
                    </button>
                    {prof.id !== "single" && (
                      <button
                        type="button"
                        className="orch-foot-btn orch-del-btn"
                        title="删除预设"
                        onClick={() => void handleDelete(prof.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Role Routing Editor Modal */}
      {editing &&
        createPortal(
          <div className="modal-backdrop" onClick={() => setEditing(null)}>
            <div className="modal-card" role="dialog" aria-modal="true" aria-label={`配置编排预设 · ${editing.name}`} style={{ width: 640, maxWidth: "94vw" }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                  <GitFork size={15} style={{ color: "var(--accent)" }} />
                  <span>配置编排预设 · {editing.name}</span>
                </div>
                <button type="button" className="ade-icon-btn" aria-label="关闭" onClick={() => setEditing(null)}>
                  <X size={15} />
                </button>
              </div>

              <div
                className="modal-body"
                style={{ display: "flex", flexDirection: "column", gap: 12, maxHeight: "72vh", overflowY: "auto" }}
              >
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <div>
                    <label className="field-label">预设名称</label>
                    <input
                      className="input"
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label">编排模式</label>
                    <select
                      className="input"
                      value={editing.mode}
                      onChange={(e) => setEditing({ ...editing, mode: e.target.value })}
                    >
                      <option value="single">单引擎直连 (single)</option>
                      <option value="lead_worker">主从委派 (lead_worker)</option>
                      <option value="builder_reviewer">写审分离 (builder_reviewer)</option>
                      <option value="role_router">多角色路由 (role_router)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="field-label">说明</label>
                  <input
                    className="input"
                    value={editing.description || ""}
                    onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  />
                </div>

                {editing.mode !== "single" && (
                  <div>
                    <label className="field-label">角色路由表（勾选启用后绑定目标 ACP / 模型 / 模式）</label>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                      {DEFAULT_ROLES.map((rname) => {
                        const cfg = editing.roles?.[rname];
                        return (
                          <div key={rname} className="orch-editor-row">
                            <label className="orch-editor-role-check">
                              <input
                                type="checkbox"
                                checked={Boolean(cfg)}
                                onChange={() => toggleRoleEnabled(rname)}
                              />
                              <span>{ROLE_LABELS[rname]}</span>
                              {cfg && (
                                <span style={{ display: "inline-flex", marginLeft: 4 }}>
                                  <HarnessAvatar providerId={cfg.provider_id} size={14} />
                                </span>
                              )}
                            </label>
                            {cfg && (
                              <div className="orch-editor-fields">
                                <select
                                  className="input"
                                  value={cfg.provider_id}
                                  onChange={(e) => updateRoleField(rname, "provider_id", e.target.value)}
                                >
                                  {providers.map((p) => (
                                    <option key={p.provider_id} value={p.provider_id}>
                                      {p.provider_id}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  className="input"
                                  placeholder="模型名（留空用默认）"
                                  value={cfg.model || ""}
                                  onChange={(e) => updateRoleField(rname, "model", e.target.value)}
                                />
                                <select
                                  className="input"
                                  value={cfg.supervision_mode || "triage"}
                                  onChange={(e) => updateRoleField(rname, "supervision_mode", e.target.value)}
                                >
                                  <option value="triage">只读 (triage)</option>
                                  <option value="dev">可写 (dev)</option>
                                </select>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div>
                  <label className="field-label">编排提示词（注入主控 ACP 系统上下文）</label>
                  <textarea
                    className="input"
                    rows={3}
                    value={editing.system_instruction || ""}
                    onChange={(e) => setEditing({ ...editing, system_instruction: e.target.value })}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEditing(null)}>
                  取消
                </button>
                <button type="button" className="btn btn-sm btn-primary" disabled={saving} onClick={() => void handleSave()}>
                  <Save size={13} />
                  <span>{saving ? "保存中..." : "保存预设"}</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </section>
  );
};
