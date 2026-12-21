import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { OrchestratorSection } from "./OrchestratorSection";
import { HarnessAvatar } from "./HarnessAvatar";
import { AcpProviderModal } from "./AcpProviderModal";
import {
  AlertCircle,
  Blocks,
  Check,
  CheckCircle2,
  CircleDot,
  Copy,
  Cpu,
  Edit3,
  ExternalLink,
  Eye,
  Globe,
  Loader2,
  Lock,
  MessageSquare,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import {
  isPluginUiCapable,
  resolveBubbleEnabled,
  resolveDockVisible,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { openPluginFloatingWindow } from "./PluginDockBar";
import { PluginGlyph } from "./PluginMiniWidget";
import type {
  AcpProviderInfo,
  AcpProviderTestResult,
  AcpProviderUpsertPayload,
  McpServerConfig,
  PluginInfo,
  ProposalRecord,
  SkillInfo,
} from "../types";

export const PluginsView: React.FC = () => {
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const openWindow = useWindowStore((s) => s.openWindow);
  const dockVisibleMap = usePluginUiStore((s) => s.dockVisible);
  const bubbleEnabledMap = usePluginUiStore((s) => s.bubbleEnabled);
  const setDockVisible = usePluginUiStore((s) => s.setDockVisible);
  const setBubbleEnabled = usePluginUiStore((s) => s.setBubbleEnabled);
  const preferredProviderId = useWorkbenchStore((s) => s.preferredProviderId);
  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const startNewThreadDraft = useWorkbenchStore((s) => s.startNewThreadDraft);

  const [plugins, setPlugins] = useState<PluginInfo[]>(() => overview?.plugins || []);
  const [recentCalls, setRecentCalls] = useState<any[]>([]);
  const [probing, setProbing] = useState(false);
  const [startingSk, setStartingSk] = useState(false);
  const [savingDefaultPid, setSavingDefaultPid] = useState<string | null>(null);

  const [testingPid, setTestingPid] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AcpProviderTestResult>>({});
  const [showProviderModal, setShowProviderModal] = useState(false);
  const [editingProvider, setEditingProvider] = useState<AcpProviderInfo | null>(null);
  const [savingProvider, setSavingProvider] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [sectionFilter, setSectionFilter] = useState<"acp" | "orchestrator" | "mcp" | "skills" | "plugins">("acp");
  const [orchMatchCount, setOrchMatchCount] = useState<number>(0);
  const [orchProfilesMeta, setOrchProfilesMeta] = useState<Array<{
    id: string;
    name: string;
    mode: string;
    description?: string;
    roles?: Record<string, { provider_id: string; model?: string }>;
  }>>([]);

  // Custom MCP Server Management
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [showMcpForm, setShowMcpForm] = useState(false);
  const [mcpFormMode, setMcpFormMode] = useState<"create" | "edit" | "view">("create");
  const [mcpFormName, setMcpFormName] = useState("");
  const [mcpFormLabel, setMcpFormLabel] = useState("");
  const [mcpFormCmd, setMcpFormCmd] = useState("");
  const [mcpFormArgs, setMcpFormArgs] = useState("");
  const [mcpFormEnv, setMcpFormEnv] = useState("");
  const [mcpFormDesc, setMcpFormDesc] = useState("");
  const [savingMcp, setSavingMcp] = useState(false);

  // Local Skills Catalog & Preview
  const [skillsList, setSkillsList] = useState<SkillInfo[]>([]);
  const [expandedSkill, setExpandedSkill] = useState<string | null>(null);
  const [skillContentMap, setSkillContentMap] = useState<Record<string, string>>({});
  const [loadingSkill, setLoadingSkill] = useState<string | null>(null);

  const providers = overview?.acp_providers || [];
  const effectivePlugins = plugins.length > 0 ? plugins : overview?.plugins || [];

  const queryLower = searchQuery.trim().toLowerCase();
  const filteredProviders = useMemo(() => {
    if (!queryLower) return providers;
    return providers.filter((p) => {
      const hay = `${p.provider_id || ""} ${p.id || ""} ${p.label || ""} ${p.name || ""} ${p.description || ""} ${p.command || ""}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [providers, queryLower]);

  const filteredMcpServers = useMemo(() => {
    if (!queryLower) return mcpServers;
    return mcpServers.filter((s) => {
      const hay = `${s.name} ${s.label} ${s.description} ${s.command} ${(s.args || []).join(" ")}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [mcpServers, queryLower]);

  const filteredSkills = useMemo(() => {
    if (!queryLower) return skillsList;
    return skillsList.filter((sk) => {
      const hay = `${sk.name} ${sk.description} ${sk.source}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [skillsList, queryLower]);

  const filteredPlugins = useMemo(() => {
    if (!queryLower) return effectivePlugins;
    return effectivePlugins.filter((p) => {
      const hay = `${p.tool_id || ""} ${p.id || ""} ${p.label || ""} ${p.description || ""} ${p.probe_detail || ""} ${p.web_url || ""}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [effectivePlugins, queryLower]);

  useEffect(() => {
    if (plugins.length === 0 && overview?.plugins && overview.plugins.length > 0) {
      setPlugins(overview.plugins);
    }
  }, [overview?.plugins, plugins.length]);

  const load = async (probe = true) => {
    setProbing(true);
    try {
      const [res, mcpRes, skRes, orchRes] = await Promise.all([
        api.listPlugins(probe),
        api.listMcpServers().catch(() => ({ servers: [] })),
        api.listSkills().catch(() => ({ skills: [] })),
        api.getOrchestratorCatalog().catch(() => ({ profiles: [] })),
      ]);
      if (Array.isArray(res.plugins) && res.plugins.length > 0) {
        setPlugins(res.plugins);
      }
      setRecentCalls(res.recent_calls || []);
      if (Array.isArray(mcpRes.servers)) setMcpServers(mcpRes.servers);
      if (Array.isArray(skRes.skills)) setSkillsList(skRes.skills);
      if (Array.isArray(orchRes.profiles)) setOrchProfilesMeta(orchRes.profiles);
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "插件探活失败，已展示缓存列表", "error");
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    void load(true);
  }, []);

  useEffect(() => {
    if (!showMcpForm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowMcpForm(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showMcpForm]);

  const openEditMcp = (srv?: McpServerConfig) => {
    if (srv) {
      setMcpFormMode(srv.builtin ? "view" : "edit");
      setMcpFormName(srv.name);
      setMcpFormLabel(srv.label || srv.name);
      setMcpFormCmd(srv.command || "");
      setMcpFormArgs((srv.args || []).join("\n"));
      setMcpFormEnv(
        Object.entries(srv.env || {})
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")
      );
      setMcpFormDesc(srv.description || "");
    } else {
      setMcpFormMode("create");
      setMcpFormName("");
      setMcpFormLabel("");
      setMcpFormCmd("");
      setMcpFormArgs("");
      setMcpFormEnv("");
      setMcpFormDesc("");
    }
    setShowMcpForm(true);
  };

  const handleSaveMcp = async () => {
    const name = mcpFormName.trim();
    const command = mcpFormCmd.trim();
    if (!name || !command) {
      showToast("请填写 MCP 服务 ID 和启动命令", "error");
      return;
    }
    const args = mcpFormArgs
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const env: Record<string, string> = {};
    for (const line of mcpFormEnv.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
    setSavingMcp(true);
    try {
      const res = await api.upsertMcpServer({
        name,
        label: mcpFormLabel.trim() || name,
        description: mcpFormDesc.trim(),
        command,
        args,
        env,
        enabled: true,
      });
      setMcpServers(res.servers || []);
      setShowMcpForm(false);
      showToast(`已保存 MCP「${mcpFormLabel.trim() || name}」，新会话将自动挂载`, "ok");
    } catch (err: any) {
      showToast(err?.message || "保存 MCP 失败", "error");
    } finally {
      setSavingMcp(false);
    }
  };

  const handleToggleMcp = async (srv: McpServerConfig) => {
    try {
      const res = await api.patchMcpServer(srv.name, { enabled: !srv.enabled });
      setMcpServers(res.servers || []);
      showToast(`${srv.label || srv.name} 已${!srv.enabled ? "启用" : "停用"}`, "info");
    } catch (err: any) {
      showToast(err?.message || "更新状态失败", "error");
    }
  };

  const handleDeleteMcp = async (srv: McpServerConfig) => {
    try {
      const res = await api.deleteMcpServer(srv.name);
      setMcpServers(res.servers || []);
      showToast(`已删除 MCP「${srv.label || srv.name}」`, "info");
    } catch (err: any) {
      showToast(err?.message || "删除失败", "error");
    }
  };

  const handleToggleSkillPreview = async (name: string) => {
    if (expandedSkill === name) {
      setExpandedSkill(null);
      return;
    }
    setExpandedSkill(name);
    if (skillContentMap[name]) return;
    setLoadingSkill(name);
    try {
      const detail = await api.getSkillDetail(name);
      setSkillContentMap((prev) => ({ ...prev, [name]: detail.content || "（空文件）" }));
    } catch (err: any) {
      showToast(err?.message || `读取 ${name} 失败`, "error");
    } finally {
      setLoadingSkill(null);
    }
  };

  const handleSetDefaultProvider = async (pid: string) => {
    setSavingDefaultPid(pid);
    try {
      setPreferredProviderId(pid);
      await api.updateSettings({ general: { default_provider_id: pid } });
      showToast(`已将 ${pid} 设为默认 ACP 引擎`, "ok");
    } catch (err: any) {
      showToast(err?.message || "保存默认引擎失败", "error");
    } finally {
      setSavingDefaultPid(null);
    }
  };

  const handleSaveProvider = async (payload: AcpProviderUpsertPayload, testAfterSave: boolean) => {
    setSavingProvider(true);
    try {
      await api.upsertAcpProvider(payload);
      await refreshOverview();
      setShowProviderModal(false);
      setEditingProvider(null);
      showToast(
        `已保存${payload.transport === "cli" ? " CLI 直连" : " ACP "}引擎「${payload.label || payload.provider_id}」`,
        "ok"
      );
      if (testAfterSave) {
        void handleTestProvider(payload.provider_id);
      }
    } catch (err: any) {
      showToast(err?.message || "保存引擎配置失败", "error");
    } finally {
      setSavingProvider(false);
    }
  };

  const handleToggleProvider = async (prov: AcpProviderInfo) => {
    const pid = prov.provider_id || prov.id || "";
    if (!pid) return;
    try {
      await api.patchAcpProvider(pid, { enabled: prov.enabled === false });
      await refreshOverview();
      showToast(`${prov.label || pid} 已${prov.enabled === false ? "启用" : "停用"}`, "info");
    } catch (err: any) {
      showToast(err?.message || "切换启用状态失败", "error");
    }
  };

  const handleDeleteProvider = async (prov: AcpProviderInfo) => {
    const pid = prov.provider_id || prov.id || "";
    if (!pid) return;
    try {
      await api.deleteAcpProvider(pid);
      await refreshOverview();
      showToast(
        prov.source === "override" ? `已恢复内置引擎「${pid}」默认配置` : `已删除自定义引擎「${pid}」`,
        "info"
      );
    } catch (err: any) {
      showToast(err?.message || "删除引擎失败", "error");
    }
  };

  const handleTestProvider = async (pid: string) => {
    setTestingPid(pid);
    try {
      const res = await api.testAcpProvider(pid);
      setTestResults((prev) => ({ ...prev, [pid]: res }));
      if (res.ok) {
        showToast(`${pid} 握手正常 (${res.latency_ms}ms)`, "ok");
      } else {
        showToast(`${pid} 连接失败：${res.error || "未知错误"}`, "error");
      }
    } catch (err: any) {
      const msg = err?.message || "测试请求失败";
      setTestResults((prev) => ({
        ...prev,
        [pid]: { ok: false, provider_id: pid, latency_ms: 0, error: msg },
      }));
      showToast(msg, "error");
    } finally {
      setTestingPid(null);
    }
  };

  const handleStartSerialkit = async () => {
    setStartingSk(true);
    try {
      await api.startSerialkit();
      showToast("SerialKit Hub 已启动", "ok");
      await load(true);
    } catch (err: any) {
      showToast(err?.message || "启动失败", "error");
    } finally {
      setStartingSk(false);
    }
  };

  const readyProvidersCount = providers.filter((p) => p.available).length;
  const onlinePluginsCount = effectivePlugins.filter((p) => {
    const st = String(p.live_status || p.status || "").toUpperCase();
    return st === "ONLINE" || st === "READY";
  }).length;

  const getProviderTone = (pid: string) => {
    if (pid.includes("agy")) return "tone-blue";
    if (pid.includes("dsh")) return "tone-violet";
    if (pid.includes("trae")) return "tone-emerald";
    if (pid.includes("codebuddy") || pid.includes("workbuddy")) return "tone-cyan";
    if (pid.includes("opencode")) return "tone-emerald";
    if (pid.includes("claude")) return "tone-amber";
    return "tone-slate";
  };

  const getPluginTone = (pid: string, ok: boolean) => {
    if (!ok) return "tone-amber";
    if (pid.includes("serial")) return "tone-cyan";
    if (pid.includes("visio")) return "tone-violet";
    if (pid.includes("mcu")) return "tone-emerald";
    return "tone-blue";
  };

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        {/* Minimalist Clean Header */}
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">引擎与插件</h2>
          </div>
          <div className="ade-clean-actions">
            <div className="ade-pill-tabs">
              <button
                type="button"
                className={`ade-pill-tab ${sectionFilter === "acp" ? "active" : ""}`}
                onClick={() => setSectionFilter("acp")}
              >
                <span>ACP 引擎</span>
                {queryLower && filteredProviders.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredProviders.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                className={`ade-pill-tab ${sectionFilter === "orchestrator" ? "active" : ""}`}
                onClick={() => setSectionFilter("orchestrator")}
              >
                <span>模型编排</span>
                {queryLower && (() => {
                  const cnt =
                    sectionFilter === "orchestrator"
                      ? orchMatchCount
                      : orchProfilesMeta.filter((prof) => {
                          const roleHay = Object.entries(prof.roles || {})
                            .map(([rn, rc]) => `${rn} ${rc.provider_id} ${rc.model || ""}`)
                            .join(" ");
                          return `${prof.name} ${prof.id} ${prof.mode} ${prof.description || ""} ${roleHay}`
                            .toLowerCase()
                            .includes(queryLower);
                        }).length;
                  return cnt > 0 ? (
                    <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                      {cnt}
                    </span>
                  ) : null;
                })()}
              </button>
              <button
                type="button"
                className={`ade-pill-tab ${sectionFilter === "mcp" ? "active" : ""}`}
                onClick={() => setSectionFilter("mcp")}
              >
                <span>MCP 服务</span>
                {queryLower && filteredMcpServers.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredMcpServers.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                className={`ade-pill-tab ${sectionFilter === "skills" ? "active" : ""}`}
                onClick={() => setSectionFilter("skills")}
              >
                <span>本地 Skill</span>
                {queryLower && filteredSkills.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredSkills.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                className={`ade-pill-tab ${sectionFilter === "plugins" ? "active" : ""}`}
                onClick={() => setSectionFilter("plugins")}
              >
                <span>外部插件</span>
                {queryLower && filteredPlugins.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredPlugins.length}
                  </span>
                )}
              </button>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={probing}
              onClick={() => void load(true)}
            >
              <RefreshCw size={13} className={probing ? "spin" : ""} />
              <span>{probing ? "探活中..." : "探活"}</span>
            </button>
          </div>
        </div>

        {/* Full-Width Pill Search Bar */}
        <div
          className="ade-search-pill"
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            e.currentTarget.querySelector("input")?.focus();
          }}
        >
          <Search size={14} className="ade-search-pill-icon" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索 ACP 引擎、模型编排、MCP 服务、本地 Skill 或外部插件..."
          />
          {searchQuery && (
            <button
              type="button"
              className="ade-search-clear"
              onClick={() => setSearchQuery("")}
              title="清空搜索"
            >
              <X size={13} />
            </button>
          )}
        </div>

        {/* Section 1: ACP Agent Engines & Direct CLI Bindings */}
        {sectionFilter === "acp" && (
          <section className="ade-dir-section">
            <div
              className="ade-dir-section-head"
              style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}
            >
              <div>
                <h3>Agent 引擎与 CLI 绑定</h3>
                <p>
                  支持标准 ACP 协议与直接调用本地 CLI（{readyProvidersCount}/{providers.length} 就绪），可随时新建绑定、零 Token 探测与切换默认引擎。
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  setEditingProvider(null);
                  setShowProviderModal(true);
                }}
              >
                <Plus size={13} />
                <span>新建引擎 / CLI</span>
              </button>
            </div>

            {filteredProviders.length === 0 ? (
              <div className="ade-dir-empty">没有匹配的 ACP / CLI 引擎</div>
            ) : (
              <div className="ade-engine-grid">
                {filteredProviders.map((prov) => {
                  const pid = prov.provider_id || prov.id || "acp";
                  const avail = Boolean(prov.available);
                  const isCli = prov.transport === "cli";
                  const isTesting = testingPid === pid;
                  const tr = testResults[pid];
                  const activeDefault = preferredProviderId || overview?.default_provider_id || "";
                  const isDefault = activeDefault === pid;
                  const canDeleteOrReset = prov.source === "custom" || prov.source === "override";
                  const cmdPreview = [prov.command, ...(prov.args || [])].filter(Boolean).join(" ");
                  return (
                    <div key={pid} className="ade-dir-item-wrap">
                      <div className={`ade-engine-card ${avail ? "" : "is-muted"}`}>
                        <div className="ade-engine-card-top">
                          <div className={`ade-dir-icon ${avail ? getProviderTone(pid) : "tone-slate"}`}>
                            <HarnessAvatar providerId={pid} size={20} />
                          </div>
                          <div className="ade-dir-body">
                            <div className="ade-dir-title-row">
                              <span className="ade-dir-name">{prov.label || prov.name || pid}</span>
                              <span
                                className={`ade-dir-dot ${avail ? "online" : ""}`}
                                title={avail ? "已就绪" : prov.enabled === false ? "已停用" : "未检测到命令"}
                              />
                              <span className={`ade-dir-tag mono ${isCli ? "violet" : ""}`}>
                                {isCli ? "CLI 直连" : prov.builtin_mock ? "内置模拟" : "ACP"}
                              </span>
                              {prov.source === "custom" && <span className="ade-dir-tag cyan">自定义</span>}
                              {prov.source === "override" && <span className="ade-dir-tag">已覆写</span>}
                              {isDefault && <span className="ade-dir-tag accent">默认</span>}
                            </div>
                            <div
                              className="ade-dir-desc"
                              title={cmdPreview ? `${prov.description || ""} (${cmdPreview})` : prov.description || pid}
                            >
                              {prov.description || (cmdPreview ? `命令: ${cmdPreview}` : "本地 ACP / CLI 引擎")}
                            </div>
                          </div>
                        </div>

                        <div className="ade-engine-card-foot">
                          <div className="ade-engine-card-meta">
                            <label
                              className="ade-switch"
                              title={prov.enabled !== false ? "已启用，点击停用" : "已停用，点击启用"}
                            >
                              <input
                                type="checkbox"
                                checked={prov.enabled !== false}
                                onChange={() => void handleToggleProvider(prov)}
                              />
                            </label>
                            <button
                              type="button"
                              className="ade-dir-icon-btn"
                              title="编辑引擎配置"
                              onClick={() => {
                                setEditingProvider(prov);
                                setShowProviderModal(true);
                              }}
                            >
                              <Edit3 size={13} />
                            </button>
                            {canDeleteOrReset && (
                              <button
                                type="button"
                                className="ade-dir-icon-btn danger"
                                title={prov.source === "override" ? "恢复内置默认配置" : "删除自定义引擎"}
                                onClick={() => void handleDeleteProvider(prov)}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                            {cmdPreview && (
                              <span className="ade-engine-cmd mono" title={cmdPreview}>
                                {cmdPreview}
                              </span>
                            )}
                          </div>

                          <div className="ade-dir-actions">
                            <button
                              type="button"
                              className="ade-dir-btn"
                              disabled={!avail || testingPid !== null}
                              onClick={() => void handleTestProvider(pid)}
                              title={isCli ? "检测 CLI 可用性与版本" : "一键零 Token 握手测试"}
                            >
                              {isTesting ? <Loader2 size={12} className="spin" /> : <Plug size={12} />}
                              <span>{isTesting ? "测速中" : "测试"}</span>
                            </button>
                            {avail && !isDefault && (
                              <button
                                type="button"
                                className="ade-dir-btn"
                                disabled={savingDefaultPid === pid}
                                onClick={() => void handleSetDefaultProvider(pid)}
                                title="设为默认引擎"
                              >
                                <Check size={12} />
                                <span>默认</span>
                              </button>
                            )}
                            {avail && (
                              <button
                                type="button"
                                className="ade-dir-btn primary"
                                onClick={() => {
                                  setPreferredProviderId(pid);
                                  startNewThreadDraft();
                                  setActiveTab("threads");
                                }}
                                title="使用该引擎发起新会话"
                              >
                                <MessageSquare size={12} />
                                <span>对话</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      {tr && (
                        <div className={`ade-dir-diag ${tr.ok ? "ok" : "err"}`}>
                          {tr.ok ? (
                            <>
                              <CheckCircle2 size={12} />
                              <span className="mono">
                                {tr.transport === "cli" ? "CLI 就绪" : "握手通过"} {tr.latency_ms}ms
                                {tr.pooled ? " · 常驻池" : ""}
                                {tr.agent_info?.version ? ` · ${tr.agent_info.version}` : ""}
                              </span>
                            </>
                          ) : (
                            <>
                              <AlertCircle size={12} />
                              <span className="mono" title={tr.error}>
                                连接异常 ({tr.latency_ms}ms)：{tr.error}
                              </span>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <AcpProviderModal
              open={showProviderModal}
              editing={editingProvider}
              saving={savingProvider}
              onClose={() => {
                setShowProviderModal(false);
                setEditingProvider(null);
              }}
              onSave={handleSaveProvider}
            />
          </section>
        )}

        {/* Section 1.2: Multi-ACP Model Orchestrator */}
        {sectionFilter === "orchestrator" && (
          <OrchestratorSection
            searchQuery={searchQuery}
            onClearSearch={() => setSearchQuery("")}
            onMatchCountChange={setOrchMatchCount}
          />
        )}

        {/* Section 1.5: MCP Servers (Auto-injected into all ACP sessions) */}
        {sectionFilter === "mcp" && (
          <section className="ade-dir-section">
            <div
              className="ade-dir-section-head"
              style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}
            >
              <div>
                <h3>MCP 服务</h3>
                <p>
                  已启用的 Stdio MCP 服务（{mcpServers.filter((s) => s.enabled).length}/{mcpServers.length} 启用）会在新建或重连日常对话时自动透传挂载给 ACP Agent。
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => openEditMcp()}
              >
                <Plus size={13} />
                <span>添加 MCP</span>
              </button>
            </div>

            {filteredMcpServers.length === 0 ? (
              <div className="ade-dir-empty">暂无匹配的 MCP 服务</div>
            ) : (
              <div className="ade-dir-grid">
                {filteredMcpServers.map((srv) => {
                  const cmdLine = `${srv.command} ${(srv.args || []).join(" ")}`.trim();
                  const isCustom = srv.source === "custom";
                  return (
                    <div key={srv.name} className="ade-dir-item-wrap">
                      <div className={`ade-dir-item ${srv.enabled ? "" : "is-muted"}`}>
                        <div className={`ade-dir-icon ${srv.builtin ? "tone-blue" : srv.enabled ? "tone-emerald" : "tone-slate"}`}>
                          <Server size={16} />
                        </div>
                        <div className="ade-dir-body">
                          <div className="ade-dir-title-row">
                            <span className="ade-dir-name">{srv.label || srv.name}</span>
                            <span className={`ade-dir-dot ${srv.enabled ? "online" : ""}`} />
                            {srv.builtin ? (
                              <span className="ade-dir-tag accent">内置 · 自动挂载</span>
                            ) : (
                              <span className="ade-dir-tag mono">{srv.name}</span>
                            )}
                          </div>
                          <div className="ade-dir-desc" title={cmdLine}>
                            {srv.description ? `${srv.description} · ` : ""}
                            <span className="mono">{cmdLine}</span>
                          </div>
                        </div>
                        <div className="ade-dir-actions">
                          {!srv.builtin ? (
                            <>
                              <button
                                type="button"
                                className="ade-dir-icon-btn"
                                title="配置 MCP 服务"
                                onClick={() => openEditMcp(srv)}
                              >
                                <Edit3 size={14} />
                              </button>
                              {isCustom && (
                                <button
                                  type="button"
                                  className="ade-dir-icon-btn danger"
                                  title="删除 MCP"
                                  onClick={() => void handleDeleteMcp(srv)}
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                              <label
                                className="ade-switch"
                                title={srv.enabled ? "已启用，点击停用" : "已停用，点击启用自动挂载"}
                              >
                                <input
                                  type="checkbox"
                                  checked={srv.enabled}
                                  onChange={() => void handleToggleMcp(srv)}
                                />
                              </label>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              title="查看内置 MCP 挂载参数"
                              onClick={() => openEditMcp(srv)}
                            >
                              <Eye size={12} />
                              <span>查看配置</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {showMcpForm &&
              createPortal(
                <div
                  className="modal-backdrop"
                  onClick={() => setShowMcpForm(false)}
                >
                  <div
                    className="modal-card ade-mcp-modal"
                    role="dialog"
                    aria-modal="true"
                    aria-label="MCP 服务配置"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="modal-header">
                      <h3>
                        {mcpFormMode === "view"
                          ? `查看内置 MCP 配置 · ${mcpFormLabel || mcpFormName}`
                          : mcpFormMode === "edit"
                            ? `配置 MCP 服务 · ${mcpFormLabel || mcpFormName}`
                            : "添加自定义 MCP 服务"}
                      </h3>
                      <button
                        type="button"
                        className="ade-icon-btn"
                        aria-label="关闭"
                        onClick={() => setShowMcpForm(false)}
                      >
                        <X size={16} />
                      </button>
                    </div>

                    <div className="modal-body">
                      <div className="ade-mcp-form-grid">
                        <label className="ade-mcp-field">
                          <span>服务 ID（唯一英文标识）</span>
                          <input
                            className="input mono"
                            placeholder="如 filesystem / github / postgres"
                            value={mcpFormName}
                            readOnly={mcpFormMode !== "create"}
                            onChange={(e) => setMcpFormName(e.target.value)}
                          />
                        </label>
                        <label className="ade-mcp-field">
                          <span>显示名称</span>
                          <input
                            className="input"
                            placeholder="如 本地文件系统 MCP"
                            value={mcpFormLabel}
                            readOnly={mcpFormMode === "view"}
                            onChange={(e) => setMcpFormLabel(e.target.value)}
                          />
                        </label>
                        <label className="ade-mcp-field">
                          <span>启动命令（command）</span>
                          <input
                            className="input mono"
                            placeholder="如 npx / uvx / python"
                            value={mcpFormCmd}
                            readOnly={mcpFormMode === "view"}
                            onChange={(e) => setMcpFormCmd(e.target.value)}
                          />
                        </label>
                        <label className="ade-mcp-field">
                          <span>简介说明</span>
                          <input
                            className="input"
                            placeholder="可选：简要说明提供的工具能力"
                            value={mcpFormDesc}
                            readOnly={mcpFormMode === "view"}
                            onChange={(e) => setMcpFormDesc(e.target.value)}
                          />
                        </label>
                        <label className="ade-mcp-field">
                          <span>命令参数（每行一个 arg）</span>
                          <textarea
                            className="input mono"
                            rows={3}
                            placeholder={"-y\n@modelcontextprotocol/server-filesystem\nC:\\Projects\\workspace"}
                            value={mcpFormArgs}
                            readOnly={mcpFormMode === "view"}
                            onChange={(e) => setMcpFormArgs(e.target.value)}
                          />
                        </label>
                        <label className="ade-mcp-field">
                          <span>环境变量（每行 KEY=VALUE，可选）</span>
                          <textarea
                            className="input mono"
                            rows={3}
                            placeholder={"API_KEY=xxx\nNODE_ENV=production"}
                            value={mcpFormEnv}
                            readOnly={mcpFormMode === "view"}
                            onChange={(e) => setMcpFormEnv(e.target.value)}
                          />
                        </label>
                      </div>

                      <div className="ade-mcp-form-footer">
                        {mcpFormMode === "view" && (
                          <span className="ade-mcp-readonly-hint">
                            内置核心 MCP 由应用自动托管，参数为只读。
                          </span>
                        )}
                        <div className="ade-mcp-form-actions">
                          {mcpFormMode === "view" ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-secondary"
                                onClick={() => {
                                  const fullCmd = [
                                    mcpFormCmd.trim(),
                                    ...mcpFormArgs
                                      .split(/\r?\n/)
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  ]
                                    .filter(Boolean)
                                    .join(" ");
                                  void navigator.clipboard.writeText(fullCmd);
                                  showToast("已复制启动命令", "ok");
                                }}
                              >
                                <Copy size={13} />
                                <span>复制启动命令</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                onClick={() => setShowMcpForm(false)}
                              >
                                关闭
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-secondary"
                                onClick={() => setShowMcpForm(false)}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={savingMcp}
                                onClick={() => void handleSaveMcp()}
                              >
                                {savingMcp ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                                <span>保存并启用</span>
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>,
                document.body
              )}
          </section>
        )}

        {/* Section 1.8: Local Skills Catalog */}
        {sectionFilter === "skills" && (
          <section className="ade-dir-section">
            <div className="ade-dir-section-head">
              <h3>本地 Skill 目录</h3>
              <p>
                已自动发现 {skillsList.length} 个本地技能（来自 knowledge/skills、.agents/skills 及本机用户目录），在对话输入框键入 <code>@</code> 或在画布节点中均可直接挂载。
              </p>
            </div>

            {filteredSkills.length === 0 ? (
              <div className="ade-dir-empty">没有匹配的本地 Skill</div>
            ) : (
              <div className="ade-dir-grid">
                {filteredSkills.map((sk) => {
                  const isOpen = expandedSkill === sk.name;
                  return (
                    <div key={`${sk.source}:${sk.name}`} className={`ade-dir-item-wrap ${isOpen ? "is-expanded" : ""}`}>
                      <div className="ade-dir-item">
                        <div className="ade-dir-icon tone-violet">
                          <Sparkles size={16} />
                        </div>
                        <div className="ade-dir-body">
                          <div className="ade-dir-title-row">
                            <span className="ade-dir-name">{sk.name}</span>
                            <span className="ade-dir-tag mono">{sk.source}</span>
                          </div>
                          <div className="ade-dir-desc" title={sk.description || sk.skill_file}>
                            {sk.description || sk.skill_file}
                          </div>
                        </div>
                        <div className="ade-dir-actions">
                          <button
                            type="button"
                            className="ade-dir-btn"
                            title="查看 SKILL.md 详情"
                            onClick={() => void handleToggleSkillPreview(sk.name)}
                          >
                            {loadingSkill === sk.name ? <Loader2 size={12} className="spin" /> : <Eye size={12} />}
                            <span>{isOpen ? "收起" : "预览"}</span>
                          </button>
                          <button
                            type="button"
                            className="ade-dir-btn"
                            title="复制 @挂载指令到剪贴板"
                            onClick={() => {
                              void navigator.clipboard?.writeText(`@${sk.name} `);
                              showToast(`已复制 @${sk.name}，在对话输入框粘贴即可挂载`, "ok");
                            }}
                          >
                            <Copy size={12} />
                            <span>@挂载</span>
                          </button>
                        </div>
                      </div>
                      {isOpen && (
                        <pre className="mono ade-skill-preview">
                          {skillContentMap[sk.name] || "正在读取 SKILL.md..."}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 2: External Tool / Hardware Plugins */}
        {sectionFilter === "plugins" && (
          <section className="ade-dir-section">
            <div className="ade-dir-section-head">
              <h3>外部工具与硬件插件</h3>
              <p>
                工作流与日常 Agent 均可通过 MCP / 工具总线调用（{onlinePluginsCount}/{effectivePlugins.length} 在线）。
              </p>
            </div>

            {filteredPlugins.length === 0 ? (
              <div className="ade-dir-empty">没有匹配的外部插件</div>
            ) : (
              <div className="ade-engine-grid">
                {filteredPlugins.map((p) => {
                  const pid = p.tool_id || p.id || "plugin";
                  const st = String(p.live_status || p.status || "CONFIGURED").toUpperCase();
                  const ok = st === "ONLINE" || st === "READY";
                  const detailText = p.probe_detail || p.detail || p.description || "已注册插件";
                  const urlLabel = p.web_url ? p.web_url.replace(/^https?:\/\//, "") : "";
                  const metaText = [
                    p.latency_ms != null && !detailText.includes(`${p.latency_ms}ms`) ? `${p.latency_ms}ms` : "",
                    urlLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const uiCapable = isPluginUiCapable(p);
                  const inDock = uiCapable ? resolveDockVisible(p, dockVisibleMap) : false;
                  const inBubble = uiCapable ? resolveBubbleEnabled(p, bubbleEnabledMap) : false;
                  return (
                    <div key={pid} className="ade-dir-item-wrap">
                      <div className="ade-engine-card">
                        <div className="ade-engine-card-top">
                          <div className={`ade-dir-icon ${getPluginTone(pid, ok)}`}>
                            <PluginGlyph pluginId={pid} size={18} />
                          </div>
                          <div className="ade-dir-body">
                            <div className="ade-dir-title-row">
                              <span className="ade-dir-name">{p.label || pid}</span>
                              <span
                                className={`ade-dir-dot ${ok ? "online" : "warn"}`}
                                title={st}
                              />
                              {p.has_mcp && <span className="ade-dir-tag mono">MCP</span>}
                            </div>
                            <div className="ade-dir-desc" title={detailText}>
                              {detailText}
                            </div>
                          </div>
                        </div>

                        <div className="ade-engine-card-foot">
                          <div className="ade-engine-card-meta">
                            {metaText ? (
                              <span className="ade-engine-cmd mono" title={metaText}>
                                {metaText}
                              </span>
                            ) : (
                              <span className="ade-engine-cmd mono">
                                {p.has_bridge ? "本地桥接" : pid}
                              </span>
                            )}
                          </div>
                          <div className="ade-dir-actions">
                            {uiCapable && (
                              <>
                                <button
                                  type="button"
                                  className={`ade-dir-ghost-toggle ${inDock ? "active" : ""}`}
                                  title={inDock ? "已显示在对话底栏，点击隐藏" : "显示在对话底栏"}
                                  onClick={() => {
                                    setDockVisible(pid, !inDock);
                                    showToast(
                                      !inDock
                                        ? `已将「${p.label || pid}」加入对话底栏`
                                        : `已从对话底栏隐藏「${p.label || pid}」`,
                                      "info"
                                    );
                                  }}
                                >
                                  底栏
                                </button>
                                <button
                                  type="button"
                                  className={`ade-dir-ghost-toggle ${inBubble ? "active" : ""}`}
                                  title={inBubble ? "已开启桌面悬浮球，点击关闭" : "开启三态悬浮球"}
                                  onClick={() => {
                                    setBubbleEnabled(pid, !inBubble);
                                    showToast(
                                      !inBubble
                                        ? `已开启「${p.label || pid}」悬浮球`
                                        : `已关闭「${p.label || pid}」悬浮球`,
                                      "info"
                                    );
                                  }}
                                >
                                  浮球
                                </button>
                              </>
                            )}
                            {pid === "serialkit" && !ok && (
                              <button
                                type="button"
                                className="ade-dir-btn primary"
                                disabled={startingSk}
                                onClick={() => void handleStartSerialkit()}
                              >
                                <Play size={12} />
                                <span>{startingSk ? "启动中" : "启动"}</span>
                              </button>
                            )}
                            {(uiCapable || p.web_url) && (
                              <button
                                type="button"
                                className="ade-dir-btn"
                                title={`在悬浮窗打开 ${p.label || pid}`}
                                onClick={() => openPluginFloatingWindow(p)}
                              >
                                <Globe size={12} />
                                <span>{p.has_client_bundle ? "编辑器" : "打开"}</span>
                              </button>
                            )}
                            {p.web_url && (
                              <a
                                href={p.web_url}
                                target="_blank"
                                rel="noreferrer"
                                className="ade-dir-icon-btn"
                                title="在外部浏览器打开"
                              >
                                <ExternalLink size={13} />
                              </a>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 3: Recent Tool Calls */}
        {sectionFilter === "plugins" && (
          <section className="ade-dir-section">
            <div className="ade-dir-section-head">
              <h3>最近工具调用</h3>
              <p>记录最近通过插件与工具总线执行的调用明细（共 {recentCalls.length} 条）。</p>
            </div>
            {recentCalls.length === 0 ? (
              <div className="ade-dir-empty">暂无工具调用记录</div>
            ) : (
              <div className="ade-dir-calls-list">
                {recentCalls.slice(0, 20).map((c, idx) => (
                  <div key={c.call_id || idx} className="ade-dir-call-row">
                    <span className="mono" style={{ fontWeight: 500 }}>
                      {c.tool_id}.{c.action}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <span className="mono" style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                        {c.run_id} / {c.step_id}
                      </span>
                      <span className={`ade-dir-tag ${c.status === "OK" || c.status === "SUCCEEDED" ? "emerald" : "danger"}`}>
                        {c.status === "SUCCEEDED" ? "成功" : c.status}
                      </span>
                      <span className="mono" style={{ color: "var(--text-subtle)", fontSize: 11.5 }}>
                        {c.duration_ms}ms
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
};

export const ProposalsView: React.FC = () => {
  const showToast = useRunStore((s) => s.showToast);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const [items, setItems] = useState<ProposalRecord[]>([]);

  const load = async () => {
    try {
      setItems(await api.listProposals());
    } catch {
      // non-fatal
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleReview = async (id: string, accept: boolean) => {
    try {
      await api.reviewProposal(id, accept);
      showToast(accept ? "已批准并应用提案" : "已拒绝提案", "ok");
      await load();
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "审核失败", "error");
    }
  };

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">知识进化提案</h2>
            <p className="ade-clean-subtitle">
              运行结束后提炼的新排障经验与规则补丁会在此预览 Diff，经你批准后才会写入 <code>knowledge/</code>（共 {items.length} 项）。
            </p>
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void load()}>
            <RefreshCw size={13} />
            <span>刷新</span>
          </button>
        </div>

        {items.length === 0 ? (
          <div className="bot-empty-panel">
            <Sparkles size={18} style={{ color: "var(--text-muted)", marginBottom: 4 }} />
            <div className="bot-empty-title">暂无知识进化提案</div>
            <div className="bot-empty-desc">
              当工作流或 AI 在排障中提炼出新的 Playbook 建议时，待审 Diff 会显示在这里。
            </div>
          </div>
        ) : (
        <div className="ade-list-stack">
          {items.map((p) => (
            <div key={p.proposal_id} className="info-card">
              <div className="ade-card-top">
                <span style={{ fontWeight: 600 }}>{p.title}</span>
                <span className={`badge ${p.status === "PENDING" ? "badge-amber" : "badge-emerald"}`}>
                  {p.status}
                </span>
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{p.rationale}</div>
              {p.diff_preview && (
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 9,
                    borderRadius: "var(--radius-card)",
                    background: "var(--bg-code)",
                    fontSize: 11.5,
                    overflowX: "auto",
                  }}
                >
                  {p.diff_preview}
                </pre>
              )}
              {p.status === "PENDING" && (
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger-tinted"
                    onClick={() => void handleReview(p.proposal_id, false)}
                  >
                    <X size={13} />
                    <span>拒绝</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleReview(p.proposal_id, true)}
                  >
                    <Check size={13} />
                    <span>批准写入</span>
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
        )}
      </div>
    </div>
  );
};

export const LocksView: React.FC = () => {
  const overview = useRunStore((s) => s.overview);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const showToast = useRunStore((s) => s.showToast);

  const locks = overview?.locks || [];

  const handleRelease = async (resource: string) => {
    try {
      await api.releaseLock(resource);
      showToast(`已释放锁 ${resource}`, "ok");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "释放失败", "error");
    }
  };

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">资源锁</h2>
            <p className="ade-clean-subtitle">
              防止多个工作流同时争抢同一串口（COM）或烧录器，异常中断时可在此手动解锁（当前 {locks.length} 个）。
            </p>
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void refreshOverview()}>
            <RefreshCw size={13} />
            <span>刷新</span>
          </button>
        </div>

        {locks.length === 0 ? (
          <div className="bot-empty-panel">
            <Unlock size={18} style={{ color: "var(--text-muted)", marginBottom: 4 }} />
            <div className="bot-empty-title">当前无活动互斥锁</div>
            <div className="bot-empty-desc">所有硬件端口与独占资源均处于空闲可用状态。</div>
          </div>
        ) : (
        <div className="card-grid">
          {locks.map((lk) => (
            <div key={lk.resource} className="info-card">
              <div className="ade-card-top">
                <span className="mono" style={{ fontWeight: 600 }}>
                  {lk.resource}
                </span>
                <button
                  type="button"
                  className="btn btn-xs btn-danger-tinted"
                  onClick={() => void handleRelease(lk.resource)}
                >
                  <Unlock size={12} />
                  <span>强制释放</span>
                </button>
              </div>
              <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                {lk.run_id} / {lk.step_id}
              </div>
            </div>
          ))}
        </div>
        )}
      </div>
    </div>
  );
};
