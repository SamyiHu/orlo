import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Blocks,
  BookOpen,
  Check,
  ChevronDown,
  Folder,
  FolderOpen,
  GitBranch,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Server,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../../api/client";
import { useRunStore } from "../../stores/runStore";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import type { ProjectCapabilitiesResponse } from "../../types";
import {
  computeBudgetSegments,
  formatPct,
  formatTokenNumber,
  toggleDisabledItem,
} from "../../utils/projectCapabilities";
import { useI18n } from "../../i18n";

interface ProjectSettingsTabProps {
  projectId: string;
  onDeleted?: () => void;
  tabPanelAnimClass?: string;
}

function getTierLabel(tier: string, pick: (zh: string, en: string) => string): string {
  switch (tier) {
    case "client":
      return pick("原生界面", "Native UI");
    case "bridge":
      return pick("桥接插件", "Bridge Plugin");
    case "web":
      return pick("Web 插件", "Web Plugin");
    case "mcp":
      return pick("MCP 工具", "MCP Tool");
    default:
      return tier;
  }
}

function folderBaseName(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return clean.split("/").filter(Boolean).pop() || clean;
}

export const ProjectSettingsTab: React.FC<ProjectSettingsTabProps> = React.memo(({
  projectId,
  onDeleted,
  tabPanelAnimClass,
}) => {
  const { pick, t } = useI18n();
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);
  const updateProject = useWorkbenchStore((s) => s.updateProject);
  const deleteProject = useWorkbenchStore((s) => s.deleteProject);

  const [data, setData] = useState<ProjectCapabilitiesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [filterQuery, setFilterQuery] = useState("");

  // Inline rename state
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [rulesNoteDraft, setRulesNoteDraft] = useState("");
  const [rulesNoteDirty, setRulesNoteDirty] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // Collapsible sections
  const [openSections, setOpenSections] = useState({
    mcp: true,
    plugins: true,
    skills: true,
    rules: false,
  });

  const toggleSection = (key: keyof typeof openSections) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const fetchCapabilities = useCallback(
    async (silent = false) => {
      if (!projectId) return;
      if (!silent) setLoading(true);
      setErr("");
      try {
        const res = await api.getProjectCapabilities(projectId);
        setData(res);
        setNameDraft(res.project.name || "");
        setRulesNoteDraft(res.project.rules_note || "");
        setRulesNoteDirty(false);
      } catch (e: any) {
        setErr(e?.message || pick("加载项目配置失败", "Failed to load project settings"));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [pick, projectId]
  );

  useEffect(() => {
    setEditingName(false);
    setConfirmRemove(false);
    setFilterQuery("");
    void fetchCapabilities(false);
  }, [fetchCapabilities]);

  const applyPatch = useCallback(
    async (
      key: string,
      patch: Parameters<typeof updateProject>[1],
      successMsg?: string
    ) => {
      setSavingKey(key);
      try {
        const updated = await updateProject(projectId, patch);
        if (!updated) {
          showToast(pick("保存项目配置失败", "Failed to save project settings"), "error");
          return false;
        }
        await fetchCapabilities(true);
        if (successMsg) showToast(successMsg, "ok");
        return true;
      } finally {
        setSavingKey(null);
      }
    },
    [fetchCapabilities, pick, projectId, showToast, updateProject]
  );

  const handleCommitName = async () => {
    const clean = nameDraft.trim();
    if (!clean || clean === data?.project.name) {
      setEditingName(false);
      setNameDraft(data?.project.name || "");
      return;
    }
    const ok = await applyPatch("rename", { name: clean }, pick(`项目已重命名为「${clean}」`, `Project renamed to "${clean}"`));
    if (ok) setEditingName(false);
  };

  const handleAddFolder = () => {
    openFsPicker({
      title: pick("为项目添加文件夹", "Add Folder to Project"),
      mode: "dir",
      initialPath: data?.project.path || undefined,
      onPick: (picked) => {
        const clean = picked.trim();
        if (!clean || !data) return;
        const nextExtra = [...(data.project.extra_folders || []), clean];
        void applyPatch("folders", { extra_folders: nextExtra }, pick("已添加项目文件夹", "Folder added to project"));
      },
    });
  };

  const handleRemoveExtraFolder = (folderPath: string) => {
    if (!data) return;
    const nextExtra = (data.project.extra_folders || []).filter((p) => p !== folderPath);
    void applyPatch("folders", { extra_folders: nextExtra }, pick("已移除附加文件夹", "Extra folder removed"));
  };

  const handleRevealFolder = async (folderPath: string) => {
    try {
      await api.revealLocalPath(folderPath);
    } catch (e: any) {
      showToast(e?.message || pick("无法打开目录", "Unable to open folder"), "error");
    }
  };

  const handleToggleMcp = (name: string, shouldEnable: boolean) => {
    if (!data) return;
    const next = toggleDisabledItem(data.project.disabled_mcp_servers || [], name, shouldEnable);
    void applyPatch(`mcp:${name}`, { disabled_mcp_servers: next });
  };

  const handleToggleSkill = (name: string, shouldEnable: boolean) => {
    if (!data) return;
    const next = toggleDisabledItem(data.project.disabled_skills || [], name, shouldEnable);
    void applyPatch(`skill:${name}`, { disabled_skills: next });
  };

  const handleTogglePlugin = (id: string, shouldEnable: boolean) => {
    if (!data) return;
    const next = toggleDisabledItem(data.project.disabled_plugins || [], id, shouldEnable);
    void applyPatch(`plugin:${id}`, { disabled_plugins: next });
  };

  const handleResetAllOverrides = () => {
    void applyPatch(
      "reset",
      {
        disabled_mcp_servers: [],
        disabled_skills: [],
        disabled_plugins: [],
      },
      pick("已恢复此项目下所有插件、技能与 MCP 为默认启用", "Restored all plugins, skills, and MCP servers to enabled")
    );
  };

  const handleSaveRulesNote = () => {
    void applyPatch("rules_note", { rules_note: rulesNoteDraft }, pick("已保存项目自定义规则", "Saved custom project instructions"));
  };

  const handleDeleteProject = async () => {
    setSavingKey("delete");
    try {
      const ok = await deleteProject(projectId);
      if (ok) {
        showToast(
          pick(
            `已将项目「${data?.project.name || projectId}」移出工作台`,
            `Removed "${data?.project.name || projectId}" from workbench`
          ),
          "ok"
        );
        onDeleted?.();
      } else {
        showToast(pick("移除项目失败", "Failed to remove project"), "error");
      }
    } finally {
      setSavingKey(null);
    }
  };

  const q = filterQuery.trim().toLowerCase();

  const filteredMcps = useMemo(() => {
    if (!data) return [];
    if (!q) return data.mcp_servers;
    return data.mcp_servers.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q)
    );
  }, [data, q]);

  const filteredPlugins = useMemo(() => {
    if (!data) return [];
    if (!q) return data.plugins;
    return data.plugins.filter(
      (p) =>
        p.id.toLowerCase().includes(q) ||
        p.label.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
  }, [data, q]);

  const filteredSkills = useMemo(() => {
    if (!data) return [];
    if (!q) return data.skills;
    return data.skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
    );
  }, [data, q]);

  const filteredRules = useMemo(() => {
    if (!data) return [];
    if (!q) return data.rules;
    return data.rules.filter(
      (r) => r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)
    );
  }, [data, q]);

  if (loading && !data) {
    return (
      <div className="ade-proj-settings-loading">
        <Loader2 size={16} className="spin" />
        <span>{pick("正在读取项目配置与可用能力…", "Loading project settings and capabilities…")}</span>
      </div>
    );
  }

  if (err && !data) {
    return (
      <div className="ade-settings-card" style={{ gap: 10 }}>
        <div style={{ color: "var(--danger)", fontSize: 13 }}>{err}</div>
        <button type="button" className="btn btn-sm" onClick={() => void fetchCapabilities(false)}>
          <RefreshCw size={13} />
          <span>{t("common.retry")}</span>
        </button>
      </div>
    );
  }

  if (!data) return null;

  const { project, folders, budget } = data;
  const segs = computeBudgetSegments(budget);
  const overrideCount =
    (project.disabled_mcp_servers?.length || 0) +
    (project.disabled_skills?.length || 0) +
    (project.disabled_plugins?.length || 0);

  return (
    <div
      key={`panel-project-${projectId}`}
      className={`ade-proj-settings ${tabPanelAnimClass || ""}`}
      data-testid="project-settings-panel"
    >
      {/* Header */}
      <div className="ade-proj-settings-head">
        <div className="ade-proj-settings-title-wrap">
          {editingName ? (
            <div className="ade-proj-rename-row">
              <input
                className="input ade-proj-rename-input"
                value={nameDraft}
                autoFocus
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCommitName();
                  if (e.key === "Escape") {
                    setEditingName(false);
                    setNameDraft(project.name);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={() => void handleCommitName()}
                disabled={savingKey === "rename"}
              >
                <Check size={12} />
                <span>{t("common.save")}</span>
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => {
                  setEditingName(false);
                  setNameDraft(project.name);
                }}
              >
                <X size={12} />
              </button>
            </div>
          ) : (
            <div className="ade-proj-title-line">
              <h2 className="ade-proj-settings-title">{project.name}</h2>
              <button
                type="button"
                className="ade-icon-btn sm"
                title={pick("重命名项目", "Rename project")}
                aria-label={pick("重命名项目", "Rename project")}
                onClick={() => {
                  setNameDraft(project.name);
                  setEditingName(true);
                }}
              >
                <Pencil size={13} />
              </button>
            </div>
          )}
          <p className="ade-proj-settings-sub">
            {pick(
              "管理项目源文件夹，以及仅在此项目中生效的规则、技能、MCP 服务与插件。",
              "Manage source folders, rules, skills, MCP servers, and plugins scoped to this project."
            )}
          </p>
        </div>

        <div className="ade-proj-head-actions">
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("重新扫描项目目录与能力", "Rescan project folders and capabilities")}
            onClick={() => void fetchCapabilities(false)}
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
            <span>{t("common.refresh")}</span>
          </button>
          {confirmRemove ? (
            <div className="ade-proj-confirm-del">
              <span>{pick("仅移出工作台，不删除磁盘文件", "Removes from workbench only; disk files stay intact")}</span>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                onClick={() => void handleDeleteProject()}
                disabled={savingKey === "delete"}
              >
                {pick("确认移出", "Confirm Remove")}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => setConfirmRemove(false)}
              >
                {t("common.cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={pick("从工作台移出此项目（不会删除本地文件）", "Remove from workbench (keeps local files)")}
              onClick={() => setConfirmRemove(true)}
            >
              <Trash2 size={13} />
              <span>{pick("移出", "Remove")}</span>
            </button>
          )}
        </div>
      </div>

      {/* 1. Folders */}
      <section className="ade-proj-block">
        <div className="ade-proj-block-label">{pick("文件夹", "Folders")}</div>
        <div className="ade-proj-folder-card">
          {folders.map((f) => (
            <div key={f.path} className="ade-proj-folder-item">
              <Folder size={14} className="ade-proj-folder-ico" />
              <div className="ade-proj-folder-info">
                <div className="ade-proj-folder-name-row">
                  <span className="ade-proj-folder-name" title={f.path}>
                    {folderBaseName(f.path)}/
                  </span>
                  {f.is_primary && <span className="ade-proj-badge">{pick("主目录", "Primary")}</span>}
                  {f.is_git && (
                    <span className="ade-proj-badge mono">
                      <GitBranch size={10} />
                      <span>Git</span>
                    </span>
                  )}
                  {!f.exists && <span className="ade-proj-badge is-warn">{pick("路径不存在", "Missing")}</span>}
                </div>
                <span className="ade-proj-folder-subpath mono" title={f.path}>
                  {f.path}
                </span>
              </div>
              <div className="ade-proj-folder-ops">
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title={pick("在系统文件管理器中打开", "Reveal in File Explorer")}
                  onClick={() => void handleRevealFolder(f.path)}
                >
                  <FolderOpen size={13} />
                </button>
                {!f.is_primary && (
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    title={pick("移除此附加文件夹", "Remove extra folder")}
                    aria-label={pick(`移除 ${folderBaseName(f.path)}`, `Remove ${folderBaseName(f.path)}`)}
                    onClick={() => handleRemoveExtraFolder(f.path)}
                    disabled={savingKey === "folders"}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>
          ))}
          <button
            type="button"
            className="ade-proj-add-folder-bar"
            data-testid="project-add-folder-btn"
            onClick={handleAddFolder}
            disabled={savingKey === "folders"}
          >
            <Plus size={13} />
            <span>{pick("添加文件夹", "Add Folder")}</span>
          </button>
        </div>
      </section>

      {/* 2. Effective Capabilities & Context Budget Summary */}
      <section className="ade-proj-block">
        <div className="ade-proj-block-label">{pick("项目生效能力与上下文占用", "Active Capabilities & Context Budget")}</div>
        <div className="ade-proj-budget-card">
          <p className="ade-proj-budget-desc">
            {pick(
              "以下估算反映本项目当前启用的规则、技能、MCP 工具与插件的上下文负载。关闭不需要的项可精简上下文并降低干扰，修改后立即在新建会话中生效。",
              "Estimated context footprint of enabled rules, skills, MCP tools, and plugins for this project. Disabling unused items trims context for new threads."
            )}
          </p>

          <div className="ade-proj-budget-meter">
            <div className="ade-proj-budget-meter-head">
              <span>{pick("规则", "Rules")}</span>
              <span className={`mono ${segs.rulesOverBudget ? "is-over" : ""}`}>
                {formatTokenNumber(budget.rules_tokens)} / {formatTokenNumber(budget.rules_budget)} tokens (
                {formatPct((budget.rules_tokens / Math.max(1, budget.rules_budget)) * 100)})
              </span>
            </div>
            <div className="ade-proj-budget-track">
              <div
                className="ade-proj-budget-seg is-rules"
                style={{ width: `${segs.rulesPct}%` }}
              />
            </div>
          </div>

          <div className="ade-proj-budget-meter">
            <div className="ade-proj-budget-meter-head">
              <span>{pick("技能、MCP 与插件", "Skills, MCP & Plugins")}</span>
              <span className={`mono ${segs.otherOverBudget ? "is-over" : ""}`}>
                {formatTokenNumber(budget.other_tokens)} / {formatTokenNumber(budget.other_budget)} tokens (
                {formatPct(segs.otherPct)})
              </span>
            </div>
            <div className="ade-proj-budget-track">
              <div
                className="ade-proj-budget-seg is-skills"
                style={{ width: `${segs.skillsPct}%` }}
              />
              <div
                className="ade-proj-budget-seg is-mcp"
                style={{ width: `${segs.mcpPct}%` }}
              />
              <div
                className="ade-proj-budget-seg is-plugins"
                style={{ width: `${segs.pluginsPct}%` }}
              />
            </div>
          </div>

          <div className="ade-proj-budget-legend">
            <button
              type="button"
              className="ade-proj-legend-row"
              onClick={() => setOpenSections((s) => ({ ...s, rules: !s.rules }))}
            >
              <span className="ade-proj-legend-dot is-rules" />
              <span className="ade-proj-legend-name">{pick("规则", "Rules")}</span>
              <span className="ade-proj-legend-val mono">
                {formatTokenNumber(budget.rules_tokens)} tok · {pick(`${budget.counts.rules} 项`, `${budget.counts.rules} items`)}
              </span>
              <span className="ade-proj-legend-link">
                {openSections.rules ? pick("收起详情", "Collapse") : pick("查看详情", "Details")}
              </span>
            </button>

            <button
              type="button"
              className="ade-proj-legend-row"
              onClick={() => setOpenSections((s) => ({ ...s, skills: !s.skills }))}
            >
              <span className="ade-proj-legend-dot is-skills" />
              <span className="ade-proj-legend-name">{pick("技能", "Skills")}</span>
              <span className="ade-proj-legend-val mono">
                {formatTokenNumber(budget.skills_tokens)} tok · {pick("已启", "On")} {budget.counts.skills_enabled}/
                {budget.counts.skills_total}
              </span>
              <span className="ade-proj-legend-link">
                {openSections.skills ? pick("收起列表", "Collapse") : pick("展开列表", "Expand")}
              </span>
            </button>

            <button
              type="button"
              className="ade-proj-legend-row"
              onClick={() => setOpenSections((s) => ({ ...s, mcp: !s.mcp }))}
            >
              <span className="ade-proj-legend-dot is-mcp" />
              <span className="ade-proj-legend-name">{pick("MCP 服务", "MCP Servers")}</span>
              <span className="ade-proj-legend-val mono">
                {formatTokenNumber(budget.mcp_tokens)} tok · {pick("已启", "On")} {budget.counts.mcp_enabled}/
                {budget.counts.mcp_total}
              </span>
              <span className="ade-proj-legend-link">
                {openSections.mcp ? pick("收起列表", "Collapse") : pick("展开列表", "Expand")}
              </span>
            </button>

            <button
              type="button"
              className="ade-proj-legend-row"
              onClick={() => setOpenSections((s) => ({ ...s, plugins: !s.plugins }))}
            >
              <span className="ade-proj-legend-dot is-plugins" />
              <span className="ade-proj-legend-name">{pick("扩展插件", "Plugins")}</span>
              <span className="ade-proj-legend-val mono">
                {formatTokenNumber(budget.plugins_tokens)} tok · {pick("已启", "On")} {budget.counts.plugins_enabled}/
                {budget.counts.plugins_total}
              </span>
              <span className="ade-proj-legend-link">
                {openSections.plugins ? pick("收起列表", "Collapse") : pick("展开列表", "Expand")}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Filter & Quick Reset Toolbar */}
      <div className="ade-proj-filter-bar">
        <div className="ade-proj-search-box">
          <Search size={13} />
          <input
            type="text"
            placeholder={pick("筛选当前项目的 MCP、插件、技能或规则…", "Filter project MCP servers, plugins, skills, or rules…")}
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
          />
          {filterQuery && (
            <button
              type="button"
              className="ade-proj-search-clear"
              aria-label={pick("清空筛选", "Clear filter")}
              onClick={() => setFilterQuery("")}
            >
              <X size={12} />
            </button>
          )}
        </div>
        {overrideCount > 0 && (
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={handleResetAllOverrides}
            disabled={savingKey === "reset"}
            title={pick("取消所有项目级禁用覆写，恢复全部默认启用", "Clear project-level overrides and re-enable all")}
          >
            <RotateCcw size={12} />
            <span>{pick(`恢复全部启用 (${overrideCount} 项已禁用)`, `Re-enable All (${overrideCount} disabled)`)}</span>
          </button>
        )}
      </div>

      {/* 3. MCP Servers Control */}
      <section className="ade-proj-cap-section">
        <button
          type="button"
          className="ade-proj-cap-head"
          aria-expanded={openSections.mcp}
          onClick={() => toggleSection("mcp")}
        >
          <Server size={14} />
          <span className="ade-proj-cap-title">{pick("MCP 服务", "MCP Servers")}</span>
          <span className="ade-proj-cap-count mono">
            {budget.counts.mcp_enabled}/{budget.counts.mcp_total}
          </span>
          <ChevronDown size={13} className={`ade-proj-cap-chev ${openSections.mcp ? "is-open" : ""}`} />
        </button>

        {openSections.mcp && (
          <div className="ade-proj-cap-list">
            {filteredMcps.length === 0 ? (
              <div className="ade-proj-cap-empty">{pick("没有匹配的 MCP 服务", "No matching MCP servers")}</div>
            ) : (
              filteredMcps.map((srv) => (
                <div
                  key={srv.name}
                  className={`ade-proj-cap-row ${!srv.enabled ? "is-muted" : ""}`}
                  data-testid={`project-mcp-row-${srv.name}`}
                >
                  <div className="ade-proj-cap-main">
                    <div className="ade-proj-cap-name-row">
                      <span className="ade-proj-cap-name" title={srv.label || srv.name}>
                        {srv.label || srv.name}
                      </span>
                      {srv.builtin && <span className="ade-proj-badge is-accent">{pick("内置核心", "Built-in")}</span>}
                      {!srv.builtin && !srv.global_enabled && (
                        <span className="ade-proj-badge">{pick("全局已停用", "Disabled globally")}</span>
                      )}
                      {srv.project_disabled && <span className="ade-proj-badge is-warn">{pick("本项目已停用", "Disabled in project")}</span>}
                      <span className="ade-proj-tok-tag mono">~{srv.estimated_tokens} tok</span>
                    </div>
                    {srv.description ? (
                      <p className="ade-proj-cap-desc">{srv.description}</p>
                    ) : (
                      <p className="ade-proj-cap-desc mono">{srv.command || srv.name}</p>
                    )}
                  </div>
                  <div className="ade-proj-cap-ctrl">
                    {srv.builtin ? (
                      <span className="ade-proj-locked-hint">{pick("常驻", "Always on")}</span>
                    ) : (
                      <label
                        className="ade-switch"
                        title={
                          !srv.global_enabled
                            ? pick("该 MCP 服务已在全局停用，请先在「引擎与插件」启用", "Disabled globally — enable it in Engines & Plugins first")
                            : srv.enabled
                              ? pick("点击在此项目中停用", "Click to disable in this project")
                              : pick("点击在此项目中启用", "Click to enable in this project")
                        }
                      >
                        <input
                          type="checkbox"
                          data-testid={`project-mcp-toggle-${srv.name}`}
                          checked={srv.enabled}
                          disabled={!srv.global_enabled || savingKey === `mcp:${srv.name}`}
                          onChange={(e) => handleToggleMcp(srv.name, e.target.checked)}
                        />
                      </label>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* 4. Plugins Control */}
      <section className="ade-proj-cap-section">
        <button
          type="button"
          className="ade-proj-cap-head"
          aria-expanded={openSections.plugins}
          onClick={() => toggleSection("plugins")}
        >
          <Blocks size={14} />
          <span className="ade-proj-cap-title">{pick("扩展插件", "Plugins")}</span>
          <span className="ade-proj-cap-count mono">
            {budget.counts.plugins_enabled}/{budget.counts.plugins_total}
          </span>
          <ChevronDown
            size={13}
            className={`ade-proj-cap-chev ${openSections.plugins ? "is-open" : ""}`}
          />
        </button>

        {openSections.plugins && (
          <div className="ade-proj-cap-list">
            {filteredPlugins.length === 0 ? (
              <div className="ade-proj-cap-empty">{pick("没有匹配的扩展插件", "No matching plugins")}</div>
            ) : (
              filteredPlugins.map((pl) => (
                <div
                  key={pl.id}
                  className={`ade-proj-cap-row ${!pl.enabled ? "is-muted" : ""}`}
                  data-testid={`project-plugin-row-${pl.id}`}
                >
                  <div className="ade-proj-cap-main">
                    <div className="ade-proj-cap-name-row">
                      <span className="ade-proj-cap-name" title={pl.label}>
                        {pl.label}
                      </span>
                      <span className="ade-proj-badge">{getTierLabel(pl.tier, pick)}</span>
                      {!pl.global_enabled && <span className="ade-proj-badge">{pick("全局已停用", "Disabled globally")}</span>}
                      {pl.project_disabled && <span className="ade-proj-badge is-warn">{pick("本项目已停用", "Disabled in project")}</span>}
                    </div>
                    {pl.description && <p className="ade-proj-cap-desc">{pl.description}</p>}
                  </div>
                  <div className="ade-proj-cap-ctrl">
                    <label
                      className="ade-switch"
                      title={
                        !pl.global_enabled
                          ? pick("该插件已在全局停用，请先在「引擎与插件」中启用", "Disabled globally — enable it in Engines & Plugins first")
                          : pl.enabled
                            ? pick("点击在此项目中停用", "Click to disable in this project")
                            : pick("点击在此项目中启用", "Click to enable in this project")
                      }
                    >
                      <input
                        type="checkbox"
                        data-testid={`project-plugin-toggle-${pl.id}`}
                        checked={pl.enabled}
                        disabled={!pl.global_enabled || savingKey === `plugin:${pl.id}`}
                        onChange={(e) => handleTogglePlugin(pl.id, e.target.checked)}
                      />
                    </label>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* 5. Skills Control */}
      <section className="ade-proj-cap-section">
        <button
          type="button"
          className="ade-proj-cap-head"
          aria-expanded={openSections.skills}
          onClick={() => toggleSection("skills")}
        >
          <Sparkles size={14} />
          <span className="ade-proj-cap-title">{pick("技能", "Skills")}</span>
          <span className="ade-proj-cap-count mono">
            {budget.counts.skills_enabled}/{budget.counts.skills_total}
          </span>
          <ChevronDown
            size={13}
            className={`ade-proj-cap-chev ${openSections.skills ? "is-open" : ""}`}
          />
        </button>

        {openSections.skills && (
          <div className="ade-proj-cap-list">
            {filteredSkills.length === 0 ? (
              <div className="ade-proj-cap-empty">{pick("没有匹配的技能", "No matching skills")}</div>
            ) : (
              filteredSkills.map((sk) => (
                <div
                  key={sk.name}
                  className={`ade-proj-cap-row ${!sk.enabled ? "is-muted" : ""}`}
                  data-testid={`project-skill-row-${sk.name}`}
                >
                  <div className="ade-proj-cap-main">
                    <div className="ade-proj-cap-name-row">
                      <span className="ade-proj-cap-name" title={sk.name}>
                        {sk.name}
                      </span>
                      <span className={`ade-proj-badge ${sk.scope === "project" ? "is-accent" : ""}`}>
                        {sk.scope === "project" ? pick("项目", "Project") : pick("全局", "Global")}
                      </span>
                      <span className="ade-proj-tok-tag mono">~{sk.estimated_tokens} tok</span>
                    </div>
                    {sk.description && <p className="ade-proj-cap-desc">{sk.description}</p>}
                  </div>
                  <div className="ade-proj-cap-ctrl">
                    <label
                      className="ade-switch"
                      title={
                        sk.enabled
                          ? pick("点击在此项目中禁用该技能", "Click to disable this skill in this project")
                          : pick("点击在此项目中启用该技能", "Click to enable this skill in this project")
                      }
                    >
                      <input
                        type="checkbox"
                        data-testid={`project-skill-toggle-${sk.name}`}
                        checked={sk.enabled}
                        disabled={savingKey === `skill:${sk.name}`}
                        onChange={(e) => handleToggleSkill(sk.name, e.target.checked)}
                      />
                    </label>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* 6. Rules & Project Instructions */}
      <section className="ade-proj-cap-section">
        <button
          type="button"
          className="ade-proj-cap-head"
          aria-expanded={openSections.rules}
          onClick={() => toggleSection("rules")}
        >
          <BookOpen size={14} />
          <span className="ade-proj-cap-title">{pick("项目规则与自定义指令", "Project Rules & Custom Instructions")}</span>
          <span className="ade-proj-cap-count mono">{budget.counts.rules}</span>
          <ChevronDown
            size={13}
            className={`ade-proj-cap-chev ${openSections.rules ? "is-open" : ""}`}
          />
        </button>

        {openSections.rules && (
          <div className="ade-proj-rules-body">
            {filteredRules.length > 0 && (
              <div className="ade-proj-cap-list">
                {filteredRules.map((r, idx) => (
                  <div key={`${r.name}-${idx}`} className="ade-proj-cap-row">
                    <div className="ade-proj-cap-main">
                      <div className="ade-proj-cap-name-row">
                        <span className="ade-proj-cap-name">{r.name}</span>
                        <span className="ade-proj-badge">
                          {r.scope === "custom" ? pick("自定义", "Custom") : pick("文件规则", "Rule File")}
                        </span>
                        <span className="ade-proj-tok-tag mono">~{r.estimated_tokens} tok</span>
                      </div>
                      {r.path && (
                        <p className="ade-proj-cap-desc mono" title={r.path}>
                          {r.path}
                        </p>
                      )}
                    </div>
                    {r.path && (
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        title={pick("定位规则文件", "Reveal rule file")}
                        onClick={() => void handleRevealFolder(r.path)}
                      >
                        <FolderOpen size={13} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="ade-proj-note-editor">
              <label htmlFor="ade-proj-rules-note">
                {pick("项目附加指令（注入该项目新建会话上下文）", "Custom Project Instructions (injected into new threads)")}
              </label>
              <textarea
                id="ade-proj-rules-note"
                className="textarea"
                rows={3}
                placeholder={pick(
                  "例如：优先使用本项目 scripts/check.ps1 验证，输出保持中文简洁…",
                  "e.g., Run scripts/check.ps1 before committing and keep replies concise…"
                )}
                value={rulesNoteDraft}
                onChange={(e) => {
                  setRulesNoteDraft(e.target.value);
                  setRulesNoteDirty(true);
                }}
              />
              <div className="ade-proj-note-foot">
                <span className="ade-proj-note-hint">
                  {pick("留空则不额外注入；保存后在该项目新建的会话中自动生效。", "Leave blank for none. Applies automatically to new threads in this project.")}
                </span>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  disabled={!rulesNoteDirty || savingKey === "rules_note"}
                  onClick={handleSaveRulesNote}
                >
                  <Save size={12} />
                  <span>{pick("保存指令", "Save Instructions")}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
});
