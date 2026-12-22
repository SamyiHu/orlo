import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { OrchestratorSection } from "./OrchestratorSection";
import { HarnessProbeCard } from "./HarnessProbeCard";
import { HarnessAvatar } from "./HarnessAvatar";
import { AcpProviderModal } from "./AcpProviderModal";
import { ExternalPluginModal } from "./ExternalPluginModal";
import { SelectPopover } from "./SelectPopover";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import {
  AlertCircle,
  Blocks,
  Check,
  CheckCircle2,
  CircleDot,
  Clock,
  Copy,
  Cpu,
  Edit3,
  ExternalLink,
  Eye,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  LogIn,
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
  Upload,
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
  AuthProviderStatus,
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

  const [showPluginModal, setShowPluginModal] = useState(false);
  const [pluginModalTab, setPluginModalTab] = useState<"import" | "form">("import");
  const [editingPlugin, setEditingPlugin] = useState<PluginInfo | null>(null);
  const [togglingPluginId, setTogglingPluginId] = useState<string | null>(null);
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
  const [showMcpImport, setShowMcpImport] = useState(false);
  const [mcpImportJson, setMcpImportJson] = useState("");
  const [importingMcp, setImportingMcp] = useState(false);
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

  // R1: Unified CLI/ACP Auth Status & Login Launcher
  const [authMap, setAuthMap] = useState<Record<string, AuthProviderStatus>>({});
  const [checkingAuthAll, setCheckingAuthAll] = useState(false);
  const [checkingAuthPid, setCheckingAuthPid] = useState<string | null>(null);
  const [launchingLoginPid, setLaunchingLoginPid] = useState<string | null>(null);
  const authPollTimersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const tid of authPollTimersRef.current) window.clearTimeout(tid);
      authPollTimersRef.current = [];
    };
  }, []);

  const mergeAuthList = (list: AuthProviderStatus[]) => {
    setAuthMap((prev) => {
      const next = { ...prev };
      for (const item of list) {
        next[item.target_id] = item;
        if (item.provider_id) next[item.provider_id] = item;
        if (item.cli_tool) next[item.cli_tool] = item;
      }
      return next;
    });
  };

  const handleRefreshAllAuth = async (silent = false) => {
    setCheckingAuthAll(true);
    try {
      const res = await api.listAuthProviders(true);
      mergeAuthList(res.providers || []);
      if (!silent) showToast(`已刷新 ${(res.providers || []).length} 项引擎登录状态`, "ok");
    } catch (err: any) {
      if (!silent) showToast(err?.message || "检查登录状态失败", "error");
    } finally {
      setCheckingAuthAll(false);
    }
  };

  const handleCheckAuth = async (pid: string, silent = false) => {
    setCheckingAuthPid(pid);
    try {
      const res = await api.checkAuthStatus(pid);
      if ("provider" in res && res.provider) {
        mergeAuthList([res.provider]);
        if (!silent) {
          const st = res.provider.auth_status;
          const label =
            st === "authenticated"
              ? "已登录"
              : st === "mock_ready"
                ? "就绪(Mock)"
                : st === "unauthenticated"
                  ? "未登录"
                  : st === "binary_missing"
                    ? "未安装"
                    : "待验证";
          showToast(`${pid} 登录态：${label}`, st === "authenticated" || st === "mock_ready" ? "ok" : "info");
        }
      }
    } catch (err: any) {
      if (!silent) showToast(err?.message || "检查登录态失败", "error");
    } finally {
      setCheckingAuthPid(null);
    }
  };

  const handleLaunchLogin = async (pid: string) => {
    setLaunchingLoginPid(pid);
    try {
      const res = await api.launchAuthLogin(pid);
      if (res.status) {
        mergeAuthList([res.status]);
      }
      showToast(res.message || `已拉起登录命令：${res.command_preview}`, "ok");
      if (res.mode !== "mock") {
        // Schedule light follow-up status polls after browser/terminal OAuth
        for (const delayMs of [3000, 6000, 12000]) {
          const t = window.setTimeout(() => {
            void handleCheckAuth(pid, true);
          }, delayMs);
          authPollTimersRef.current.push(t);
        }
      }
    } catch (err: any) {
      showToast(err?.message || "拉起登录失败", "error");
    } finally {
      setLaunchingLoginPid(null);
    }
  };

  useEffect(() => {
    if (sectionFilter === "acp") {
      void handleRefreshAllAuth(true);
    }
  }, [sectionFilter]);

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

  const handleImportMcpJson = async () => {
    const clean = mcpImportJson.trim();
    if (!clean) {
      showToast("请先粘贴 MCP JSON 配置", "error");
      return;
    }
    setImportingMcp(true);
    try {
      const res = await api.importMcpServers(clean);
      setMcpServers(res.servers || []);
      setShowMcpImport(false);
      setMcpImportJson("");
      showToast(`已导入 ${res.imported_names.length} 个 MCP 服务（${res.imported_names.join("、")}）`, "ok");
    } catch (err: any) {
      showToast(err?.message || "导入 MCP JSON 失败", "error");
    } finally {
      setImportingMcp(false);
    }
  };

  const handleTogglePlugin = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid || pid === "orlo-runtime") return;
    const nextEnabled = !p.enabled;
    setTogglingPluginId(pid);
    try {
      const res = await api.patchPlugin(pid, { enabled: nextEnabled });
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      showToast(`${p.label || pid} 已${nextEnabled ? "启用" : "停用"}`, "info");
      if (nextEnabled) {
        void load(true);
      }
    } catch (err: any) {
      showToast(err?.message || "切换插件开关失败", "error");
    } finally {
      setTogglingPluginId(null);
    }
  };

  const handleDeletePlugin = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid || pid === "orlo-runtime") return;
    try {
      const res = await api.deletePlugin(pid);
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      showToast(`已删除自定义插件「${p.label || pid}」`, "info");
    } catch (err: any) {
      showToast(err?.message || "删除插件失败", "error");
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
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={checkingAuthAll}
                  data-testid="acp-check-all-auth-btn"
                  onClick={() => void handleRefreshAllAuth(false)}
                >
                  {checkingAuthAll ? <Loader2 size={13} className="spin" /> : <KeyRound size={13} />}
                  <span>检查全部登录状态</span>
                </button>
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
                  const authInfo = authMap[pid];
                  const authState = authInfo?.auth_status || (prov.builtin_mock ? "mock_ready" : "");
                  const authBadgeLabel =
                    authState === "authenticated"
                      ? "已登录"
                      : authState === "mock_ready"
                        ? "就绪(Mock)"
                        : authState === "unauthenticated"
                          ? "未登录"
                          : authState === "binary_missing"
                            ? "未安装"
                            : authState === "unknown"
                              ? "待验证"
                              : "";
                  const authBadgeClass =
                    authState === "authenticated" || authState === "mock_ready"
                      ? "is-ok"
                      : authState === "binary_missing"
                        ? "is-missing"
                        : "is-warn";
                  const isCheckingAuth = checkingAuthPid === pid;
                  const isLaunchingLogin = launchingLoginPid === pid;
                  const loginDisabled = authState === "binary_missing" || isLaunchingLogin;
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
                              {authBadgeLabel && (
                                <span
                                  className={`ade-auth-badge ${authBadgeClass}`}
                                  data-testid={`auth-badge-${pid}`}
                                  title={[authInfo?.account_hint, authInfo?.detail].filter(Boolean).join(" · ") || authBadgeLabel}
                                >
                                  {authBadgeLabel}
                                </span>
                              )}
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
                              disabled={isCheckingAuth}
                              data-testid={`auth-check-btn-${pid}`}
                              onClick={() => void handleCheckAuth(pid)}
                              title="检查 CLI/账号登录状态"
                            >
                              {isCheckingAuth ? <Loader2 size={12} className="spin" /> : <KeyRound size={12} />}
                              <span>检查</span>
                            </button>
                            <button
                              type="button"
                              className="ade-dir-btn"
                              disabled={loginDisabled}
                              data-testid={`auth-login-btn-${pid}`}
                              onClick={() => void handleLaunchLogin(pid)}
                              title={authInfo?.login_command ? `一键拉起登录：${authInfo.login_command}` : "一键拉起交互登录"}
                            >
                              {isLaunchingLogin ? <Loader2 size={12} className="spin" /> : <LogIn size={12} />}
                              <span>登录</span>
                            </button>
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
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="mcp-import-btn"
                  onClick={() => setShowMcpImport(true)}
                >
                  <Upload size={13} />
                  <span>导入 JSON</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => openEditMcp()}
                >
                  <Plus size={13} />
                  <span>添加 MCP</span>
                </button>
              </div>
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

            {showMcpImport &&
              createPortal(
                <div className="modal-backdrop" onClick={() => setShowMcpImport(false)}>
                  <div
                    className="modal-card ade-mcp-modal"
                    role="dialog"
                    aria-modal="true"
                    aria-label="导入 MCP 服务 JSON"
                    data-testid="mcp-import-modal"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="modal-header">
                      <h3>导入 MCP 服务配置（JSON）</h3>
                      <button
                        type="button"
                        className="ade-icon-btn"
                        aria-label="关闭"
                        onClick={() => setShowMcpImport(false)}
                      >
                        <X size={16} />
                      </button>
                    </div>
                    <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}>
                        兼容标准 <span className="mono">{`{"mcpServers": {...}}`}</span>（Claude / Cursor / Codex）以及 <span className="mono">{`{"servers": [...]}`}</span> 格式，导入后可逐项开关。
                      </p>
                      <textarea
                        className="input mono"
                        rows={8}
                        data-testid="mcp-import-json-input"
                        placeholder={`{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]\n    }\n  }\n}`}
                        value={mcpImportJson}
                        onChange={(e) => setMcpImportJson(e.target.value)}
                      />
                      <div className="ade-mcp-form-footer" style={{ justifyContent: "flex-end" }}>
                        <div className="ade-mcp-form-actions">
                          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowMcpImport(false)}>
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={importingMcp || !mcpImportJson.trim()}
                            data-testid="mcp-import-submit-btn"
                            onClick={() => void handleImportMcpJson()}
                          >
                            <Upload size={13} />
                            <span>{importingMcp ? "导入中..." : "导入 MCP"}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>,
                document.body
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
            <div
              className="ade-dir-section-head"
              style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}
            >
              <div>
                <h3>外部工具与硬件插件</h3>
                <p>
                  工作流与日常 Agent 均可通过 MCP / 工具总线调用（{effectivePlugins.filter((x) => x.enabled).length}/{effectivePlugins.length} 已启用 · {onlinePluginsCount} 在线）。
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="plugin-import-btn"
                  onClick={() => {
                    setEditingPlugin(null);
                    setPluginModalTab("import");
                    setShowPluginModal(true);
                  }}
                >
                  <Upload size={13} />
                  <span>导入插件</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="plugin-add-btn"
                  onClick={() => {
                    setEditingPlugin(null);
                    setPluginModalTab("form");
                    setShowPluginModal(true);
                  }}
                >
                  <Plus size={13} />
                  <span>添加插件</span>
                </button>
              </div>
            </div>

            {filteredPlugins.length === 0 ? (
              <div className="ade-dir-empty">没有匹配的外部插件</div>
            ) : (
              <div className="ade-engine-grid">
                {filteredPlugins.map((p) => {
                  const pid = p.tool_id || p.id || "plugin";
                  const isCore = Boolean(p.builtin) || pid === "orlo-runtime";
                  const isEnabled = isCore || Boolean(p.enabled);
                  const st = String(p.live_status || p.status || "CONFIGURED").toUpperCase();
                  const ok = isEnabled && (st === "ONLINE" || st === "READY");
                  const detailText = !isEnabled
                    ? "已停用"
                    : p.probe_detail || p.detail || p.description || "已注册插件";
                  const urlLabel = p.web_url ? p.web_url.replace(/^https?:\/\//, "") : "";
                  const metaText = [
                    p.latency_ms != null && isEnabled && !detailText.includes(`${p.latency_ms}ms`) ? `${p.latency_ms}ms` : "",
                    urlLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const uiCapable = isPluginUiCapable(p);
                  const inDock = uiCapable ? resolveDockVisible(p, dockVisibleMap) : false;
                  const inBubble = uiCapable ? resolveBubbleEnabled(p, bubbleEnabledMap) : false;
                  return (
                    <div key={pid} className="ade-dir-item-wrap">
                      <div className={`ade-engine-card ${isEnabled ? "" : "is-muted"}`} data-testid={`plugin-card-${pid}`}>
                        <div className="ade-engine-card-top">
                          <div className={`ade-dir-icon ${getPluginTone(pid, ok)}`}>
                            <PluginGlyph pluginId={pid} size={18} />
                          </div>
                          <div className="ade-dir-body">
                            <div className="ade-dir-title-row">
                              <span className="ade-dir-name" title={p.label || pid}>{p.label || pid}</span>
                              <span
                                className={`ade-dir-dot ${ok ? "online" : isEnabled ? "warn" : ""}`}
                                title={isEnabled ? st : "DISABLED"}
                              />
                              {p.has_mcp && <span className="ade-dir-tag mono">MCP</span>}
                              {p.is_custom && <span className="ade-dir-tag">自定义</span>}
                            </div>
                            <div className="ade-dir-desc" title={p.description || detailText}>
                              {detailText}
                            </div>
                          </div>
                          <div style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {isCore ? (
                              <span className="ade-dir-tag accent">核心内置</span>
                            ) : (
                              <label
                                className="ade-switch"
                                title={isEnabled ? "已启用，点击停用" : "已停用，点击启用"}
                              >
                                <input
                                  type="checkbox"
                                  data-testid={`plugin-toggle-${pid}`}
                                  checked={isEnabled}
                                  disabled={togglingPluginId === pid}
                                  onChange={() => void handleTogglePlugin(p)}
                                />
                              </label>
                            )}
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
                            {uiCapable && isEnabled && (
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
                            {!isCore && (
                              <button
                                type="button"
                                className="ade-dir-icon-btn"
                                title="配置插件参数"
                                data-testid={`plugin-edit-${pid}`}
                                onClick={() => {
                                  setEditingPlugin(p);
                                  setPluginModalTab("form");
                                  setShowPluginModal(true);
                                }}
                              >
                                <Edit3 size={13} />
                              </button>
                            )}
                            {p.is_custom && !isCore && (
                              <button
                                type="button"
                                className="ade-dir-icon-btn danger"
                                title="删除自定义插件"
                                data-testid={`plugin-delete-${pid}`}
                                onClick={() => void handleDeletePlugin(p)}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                            {pid === "serialkit" && isEnabled && !ok && (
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
                            {(uiCapable || p.web_url) && isEnabled && (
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

            <ExternalPluginModal
              open={showPluginModal}
              initialTab={pluginModalTab}
              editing={editingPlugin}
              onClose={() => {
                setShowPluginModal(false);
                setEditingPlugin(null);
              }}
              onMutated={(nextPlugins, toastMsg) => {
                if (Array.isArray(nextPlugins) && nextPlugins.length > 0) {
                  setPlugins(nextPlugins);
                }
                void refreshOverview();
                showToast(toastMsg, "ok");
                void load(true);
              }}
            />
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
  const overview = useRunStore((s) => s.overview);
  const [items, setItems] = useState<ProposalRecord[]>([]);
  const [treeHash, setTreeHash] = useState<string>("");
  const [treeComponentCount, setTreeComponentCount] = useState<number>(0);
  const [autoEvolve, setAutoEvolve] = useState<boolean>(false);
  const [evolveTrigger, setEvolveTrigger] = useState<"on_failure" | "always">("on_failure");
  const [verifierCmd, setVerifierCmd] = useState<string>("");
  const [savingEvo, setSavingEvo] = useState<boolean>(false);

  const load = async () => {
    try {
      const [propsList, treeRes, settingsRes] = await Promise.all([
        api.listProposals(),
        api.getHarnessTree().catch(() => null),
        api.getSettings().catch(() => null),
      ]);
      setItems(propsList);
      if (treeRes?.tree_hash) {
        setTreeHash(String(treeRes.tree_hash));
        setTreeComponentCount(Object.keys(treeRes.components || {}).length);
      }
      const he = (settingsRes as any)?.app?.harness_evolution || (settingsRes as any)?.harness_evolution;
      if (he) {
        setAutoEvolve(Boolean(he.auto_enabled));
        setEvolveTrigger(he.trigger === "always" ? "always" : "on_failure");
        setVerifierCmd(typeof he.verifier_cmd === "string" ? he.verifier_cmd : "");
      }
    } catch {
      // non-fatal
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const saveEvoConfig = async (patch: {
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
      showToast("已保存 Harness² 演化配置", "ok");
    } catch (err: any) {
      showToast(err?.message || "保存配置失败", "error");
    } finally {
      setSavingEvo(false);
    }
  };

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

  const activeDefaultPid =
    overview?.default_provider_id ||
    overview?.acp_providers?.find((p) => p.available && !p.builtin_mock)?.provider_id ||
    "mock-acp";

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">进化提案 · Harness²</h2>
            <p className="ade-clean-subtitle">
              隔离沙箱对比探测产出的提示词、规则与 Playbook 改进会在此预览 Diff，经 L2 人工批准后才会写入正式资产（共 {items.length} 项）。
            </p>
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void load()}>
            <RefreshCw size={13} />
            <span>刷新</span>
          </button>
        </div>

        {/* Compact Harness2 Status, Auto-Trigger & Objective Verifier Control Bar */}
        <div className="ade-harness2-bar" data-testid="harness2-control-bar">
          <div className="ade-harness2-bar-top">
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
              <span className="badge badge-violet mono">Harness²</span>
              {treeHash && (
                <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }} title={treeHash}>
                  Tree {treeHash.slice(0, 12)} · {treeComponentCount} 组件
                </span>
              )}
              <span className="mono" style={{ fontSize: 11.5, color: "var(--text-subtle)" }}>
                引擎：{activeDefaultPid}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <SelectPopover
                size="xs"
                value={evolveTrigger}
                minMenuWidth={150}
                options={[
                  { value: "on_failure", label: "仅失败/异常时探测" },
                  { value: "always", label: "每次运行结束探测" },
                ]}
                onChange={(val) => void saveEvoConfig({ trigger: val === "always" ? "always" : "on_failure" })}
              />
              <label
                className="ade-switch"
                title="开启后，工作流运行结束时自动在隔离沙箱跑一次 Propose–Probe–Compose，产出待审提案（仍需人工批准才落盘）"
              >
                <input
                  type="checkbox"
                  data-testid="harness2-auto-toggle"
                  checked={autoEvolve}
                  disabled={savingEvo}
                  onChange={(e) => void saveEvoConfig({ auto_enabled: e.target.checked })}
                />
                <span style={{ fontSize: 12 }}>运行后自动探测</span>
              </label>
            </div>
          </div>
          <div className="ade-harness2-verifier-row">
            <span style={{ fontSize: 11.5, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
              客观 Verifier 命令（可选）：
            </span>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 180, height: 28, fontSize: 11.5 }}
              data-testid="harness2-verifier-input"
              placeholder="如 cargo test / pytest / npm run build（沙箱重跑后按真实退出码硬打分，留空则按步骤状态打分）"
              value={verifierCmd}
              onChange={(e) => setVerifierCmd(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              disabled={savingEvo}
              data-testid="harness2-save-verifier-btn"
              onClick={() => void saveEvoConfig({ verifier_cmd: verifierCmd })}
            >
              保存
            </button>
          </div>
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
          {items.map((p) => {
            const comparison = p.payload?.comparison;
            const rawDiff =
              p.diff_preview ||
              (typeof p.payload?.diff_preview === "string" ? p.payload.diff_preview : "") ||
              (p.payload && !comparison ? JSON.stringify(p.payload, null, 2) : "");
            return (
              <div key={p.proposal_id} className="info-card">
                <div className="ade-card-top">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <span style={{ fontWeight: 600 }}>{p.title}</span>
                    {p.kind === "harness_upgrade" && (
                      <span className="badge badge-violet mono">Harness²</span>
                    )}
                    {p.target_file && (
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                        {p.target_file}
                      </span>
                    )}
                  </div>
                  <span className={`badge ${p.status === "PENDING" ? "badge-amber" : "badge-emerald"}`}>
                    {p.status}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{p.rationale}</div>
                {comparison ? (
                  <HarnessProbeCard
                    comparison={comparison}
                    keptBase={false}
                  />
                ) : rawDiff ? (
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
                    {rawDiff}
                  </pre>
                ) : null}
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
            );
          })}
        </div>
        )}
      </div>
    </div>
  );
};

const LOCK_TTL_OPTIONS = [
  { value: "600", label: "10 分钟", subtitle: "短时调试 / 临时互斥" },
  { value: "1800", label: "30 分钟", subtitle: "常规任务 / 维护窗口（推荐）" },
  { value: "3600", label: "1 小时", subtitle: "较长构建或独占测试" },
  { value: "14400", label: "4 小时", subtitle: "半天环境维护锁" },
  { value: "86400", label: "24 小时", subtitle: "全天隔离锁定" },
];

const LOCK_PRESETS = [
  { label: "环境 env:staging", value: "env:staging", reason: "测试环境维护 / 防并发部署" },
  { label: "分支 repo:main", value: "repo:main", reason: "主干分支发布窗口独占" },
  { label: "端口 port:8080", value: "port:8080", reason: "本地服务调试端口占用" },
  { label: "设备 device:node-01", value: "device:node-01", reason: "外部设备或实验台独占" },
  { label: "配额 quota:external-api", value: "quota:external-api", reason: "外部限流槽位串行控制" },
];

function classifyResourceLock(resource: string): { label: string; cls: string } {
  const lower = String(resource || "").toLowerCase();
  if (lower.includes("env:") || lower.includes("stage") || lower.includes("prod") || lower.includes("deploy")) {
    return { label: "运行环境", cls: "badge-violet" };
  }
  if (lower.includes("repo:") || lower.includes("branch:") || lower.includes("git:") || lower.includes("worktree")) {
    return { label: "仓库/分支", cls: "badge-accent" };
  }
  if (lower.includes("port:") || lower.includes("device:") || lower.includes("usb") || lower.includes("com")) {
    return { label: "端口/设备", cls: "badge-cyan" };
  }
  if (lower.includes("quota:") || lower.includes("api:") || lower.includes("slot:")) {
    return { label: "配额槽位", cls: "badge-teal" };
  }
  if (lower.includes("file:") || lower.includes("dir:") || lower.includes("build:")) {
    return { label: "目录/产物", cls: "badge-emerald" };
  }
  return { label: "独占资源", cls: "" };
}

function formatRemainingSec(sec: number): string {
  if (sec <= 0) return "已到期";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export const LocksView: React.FC = () => {
  const overview = useRunStore((s) => s.overview);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const selectRun = useRunStore((s) => s.selectRun);
  const showToast = useRunStore((s) => s.showToast);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);

  const locks = overview?.locks || [];
  const [search, setSearch] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "workflow" | "manual" | "expiring">("all");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyResource, setBusyResource] = useState<string | null>(null);
  const [pruning, setPruning] = useState(false);

  // Acquire / Reserve Lock modal
  const [acquireOpen, setAcquireOpen] = useState(false);
  const [newResource, setNewResource] = useState("");
  const [newReason, setNewReason] = useState("维护窗口 / 手动预占");
  const [newTtl, setNewTtl] = useState("1800");
  const [newForce, setNewForce] = useState(false);
  const [acquireStatus, setAcquireStatus] = useState<MorphButtonStatus>("idle");

  useEffect(() => {
    if (locks.length === 0) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [locks.length]);

  useEffect(() => {
    if (!acquireOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover")) return;
        setAcquireOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [acquireOpen]);

  const enriched = useMemo(() => {
    return locks.map((lk) => {
      const owner = lk.owner_run_id || lk.run_id || "unknown";
      const isManual = owner === "manual" || owner.startsWith("manual:");
      const acqMs = lk.acquired_at ? Date.parse(lk.acquired_at) : NaN;
      const expMs = lk.expires_at ? Date.parse(lk.expires_at) : NaN;
      const remainingSec = Number.isFinite(expMs) ? Math.max(0, Math.round((expMs - nowMs) / 1000)) : null;
      const totalSec = Number.isFinite(expMs) && Number.isFinite(acqMs) ? Math.max(1, (expMs - acqMs) / 1000) : null;
      const pct = remainingSec !== null && totalSec !== null ? Math.max(0, Math.min(100, (remainingSec / totalSec) * 100)) : 100;
      const isExpiring = remainingSec !== null && remainingSec <= 300;
      const cat = classifyResourceLock(lk.resource);
      return { lk, owner, isManual, remainingSec, pct, isExpiring, cat };
    });
  }, [locks, nowMs]);

  const counts = useMemo(() => {
    let manual = 0;
    let workflow = 0;
    let expiring = 0;
    for (const item of enriched) {
      if (item.isManual) manual += 1;
      else workflow += 1;
      if (item.isExpiring) expiring += 1;
    }
    return { total: enriched.length, manual, workflow, expiring };
  }, [enriched]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched.filter((item) => {
      if (filterTab === "manual" && !item.isManual) return false;
      if (filterTab === "workflow" && item.isManual) return false;
      if (filterTab === "expiring" && !item.isExpiring) return false;
      if (!q) return true;
      return (
        item.lk.resource.toLowerCase().includes(q) ||
        item.owner.toLowerCase().includes(q) ||
        (item.lk.step_id || "").toLowerCase().includes(q) ||
        item.cat.label.toLowerCase().includes(q)
      );
    });
  }, [enriched, filterTab, search]);

  const handleRelease = async (resource: string) => {
    setBusyResource(resource);
    try {
      await api.releaseLock(resource);
      showToast(`已释放资源锁 ${resource}`, "ok");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "释放失败", "error");
    } finally {
      setBusyResource(null);
    }
  };

  const handleRenew = async (resource: string) => {
    setBusyResource(resource);
    try {
      await api.renewLock(resource, 1800);
      showToast(`已为 ${resource} 续期 30 分钟`, "ok");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "续期失败", "error");
    } finally {
      setBusyResource(null);
    }
  };

  const handlePrune = async () => {
    setPruning(true);
    try {
      const res = await api.pruneLocks();
      showToast(res.pruned > 0 ? `已清理 ${res.pruned} 条过期锁` : "当前无已过期资源锁", res.pruned > 0 ? "ok" : "info");
      void refreshOverview();
    } catch (err: any) {
      showToast(err?.message || "清理过期锁失败", "error");
    } finally {
      setPruning(false);
    }
  };

  const handleAcquireSubmit = async () => {
    const resName = newResource.trim();
    if (!resName) {
      showToast("请输入要锁定的资源标识（例如 env:staging 或 repo:main）", "error");
      return;
    }
    setAcquireStatus("loading");
    try {
      const res = await api.acquireLock({
        resource: resName,
        owner: "manual",
        reason: newReason.trim() || "手动预占 / 维护窗口",
        ttl_seconds: Number(newTtl) || 1800,
        force: newForce,
      });
      if (res.acquired) {
        setAcquireStatus("done");
        showToast(`已锁定资源 ${resName}`, "ok");
        void refreshOverview();
        window.setTimeout(() => {
          setAcquireStatus("idle");
          setAcquireOpen(false);
          setNewResource("");
          setNewForce(false);
        }, 650);
      } else {
        setAcquireStatus("idle");
        showToast(res.error || "资源已被占用，可勾选强制接管", "error");
      }
    } catch (err: any) {
      setAcquireStatus("idle");
      showToast(err?.message || "创建预占锁失败", "error");
    }
  };

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        <div className="ade-clean-head" style={{ alignItems: "center" }}>
          <div style={{ flex: "1 1 360px", minWidth: 0 }}>
            <h2 className="ade-clean-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Lock size={19} style={{ color: "var(--accent)" }} />
              <span>资源锁治理</span>
            </h2>
            <p className="ade-clean-subtitle">
              协调跨工作流与多任务对独占资源（环境、端口/设备、分支目录或配额槽位）的互斥访问，支持预占、续期与释放。
            </p>
          </div>
          <div className="ade-clean-actions" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={pruning}
              onClick={() => void handlePrune()}
            >
              {pruning ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
              <span>清理过期</span>
            </button>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void refreshOverview()}>
              <RefreshCw size={13} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              data-testid="locks-acquire-open-btn"
              onClick={() => {
                setAcquireStatus("idle");
                setAcquireOpen(true);
              }}
            >
              <Plus size={13} />
              <span>新建预占锁</span>
            </button>
          </div>
        </div>

        {/* KPI Overview Strip */}
        <div className="bot-kpi-strip cols-4">
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">活跃资源锁</span>
            <div className="bot-kpi-value mono">
              <span className={`dot ${counts.total > 0 ? "online" : ""}`} />
              <strong>{counts.total}</strong>
              <span className="bot-kpi-sub">项独占受控</span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">工作流持有</span>
            <div className="bot-kpi-value mono">
              <strong>{counts.workflow}</strong>
              <span className="bot-kpi-sub">自动并发互斥</span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">手动预占维护</span>
            <div className="bot-kpi-value mono">
              <strong>{counts.manual}</strong>
              <span className="bot-kpi-sub">人工锁定窗口</span>
            </div>
          </div>
          <div className="bot-kpi-card">
            <span className="bot-kpi-label">即将到期</span>
            <div className="bot-kpi-value mono">
              <strong style={counts.expiring > 0 ? { color: "var(--amber)" } : undefined}>{counts.expiring}</strong>
              <span className="bot-kpi-sub">&lt; 5 分钟内过期</span>
            </div>
          </div>
        </div>

        {/* Filter & Search Bar */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <SlidingIndicatorTrack activeKey={filterTab} className="ade-pill-tabs">
            {([
              { id: "all", label: `全部 (${counts.total})` },
              { id: "workflow", label: `工作流 (${counts.workflow})` },
              { id: "manual", label: `手动预占 (${counts.manual})` },
              { id: "expiring", label: `临期 (${counts.expiring})` },
            ] as const).map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`ade-pill-tab ${filterTab === tab.id ? "active" : ""}`}
                onClick={() => setFilterTab(tab.id)}
              >
                <span>{tab.label}</span>
              </button>
            ))}
          </SlidingIndicatorTrack>

          <div style={{ position: "relative", minWidth: 220, flex: "0 1 280px" }}>
            <Search
              size={13}
              style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-subtle)", pointerEvents: "none" }}
            />
            <input
              type="text"
              className="input"
              style={{ paddingLeft: 30, height: 32 }}
              placeholder="搜索资源标识、持有者或原因..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="bot-empty-panel">
            <Unlock size={18} style={{ color: "var(--text-muted)", marginBottom: 4 }} />
            <div className="bot-empty-title">
              {locks.length === 0 ? "当前无活动资源锁" : "无匹配筛选条件的资源锁"}
            </div>
            <div className="bot-empty-desc">
              {locks.length === 0
                ? "所有受控独占资源（运行环境、仓库分支、端口/设备或外部配额槽位）均空闲可用；如需独占维护窗口，可点击右上角「新建预占锁」。"
                : "请调整筛选标签或搜索关键词。"}
            </div>
          </div>
        ) : (
          <div className="card-grid">
            {filtered.map(({ lk, owner, isManual, remainingSec, pct, isExpiring, cat }) => {
              const isBusy = busyResource === lk.resource;
              return (
                <div key={lk.resource} className="info-card ade-lock-card wf-blur-in" data-testid={`lock-card-${lk.resource}`}>
                  <div className="ade-card-top" style={{ gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                      <Lock size={13} style={{ color: isExpiring ? "var(--amber)" : "var(--accent)", flexShrink: 0 }} />
                      <span
                        className="mono"
                        style={{
                          fontWeight: 600,
                          fontSize: 13,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={lk.resource}
                      >
                        {lk.resource}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                      <span className={`badge ${cat.cls}`} style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                        {cat.label}
                      </span>
                      <span
                        className={`badge ${isManual ? "badge-amber" : "badge-emerald"}`}
                        style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                      >
                        {isManual ? "手动预占" : "工作流"}
                      </span>
                    </div>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--text-secondary)" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={owner}>
                        持有者：{owner}
                      </span>
                      {remainingSec !== null && (
                        <span
                          className="mono"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: 11.5,
                            flexShrink: 0,
                            color: remainingSec <= 0 ? "var(--danger)" : isExpiring ? "var(--amber)" : "var(--text-muted)",
                          }}
                        >
                          <Clock size={11} />
                          <span>{remainingSec <= 0 ? "已到期" : `剩余 ${formatRemainingSec(remainingSec)}`}</span>
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={lk.step_id}>
                      步骤 / 原因：{lk.step_id || "-"}
                    </div>
                  </div>

                  {remainingSec !== null && (
                    <div className="ade-lock-ttl-bar" aria-hidden="true">
                      <div
                        className={`ade-lock-ttl-fill ${remainingSec <= 0 ? "is-expired" : isExpiring ? "is-warn" : ""}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: 2 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      {!isManual && lk.run_id && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => {
                            void selectRun(lk.run_id);
                            setActiveTab("history");
                          }}
                        >
                          <ExternalLink size={11} />
                          <span>查看运行</span>
                        </button>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        disabled={isBusy}
                        onClick={() => void handleRenew(lk.resource)}
                      >
                        <Clock size={11} />
                        <span>续期 +30m</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-tinted"
                        disabled={isBusy}
                        onClick={() => void handleRelease(lk.resource)}
                      >
                        <Unlock size={11} />
                        <span>强制释放</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Acquire / Reserve Lock Modal */}
        {acquireOpen &&
          createPortal(
            <div className="ade-prog-modal-backdrop" onClick={() => setAcquireOpen(false)}>
              <div className="ade-prog-modal" style={{ width: 500 }} data-testid="acquire-lock-modal" onClick={(e) => e.stopPropagation()}>
                <div className="ade-prog-section-head">
                  <strong style={{ fontSize: 15 }}>新建独占资源预占锁</strong>
                  <button type="button" className="btn btn-xs btn-ghost" onClick={() => setAcquireOpen(false)}>
                    <X size={14} />
                  </button>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>快速填入常见资源模板：</span>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {LOCK_PRESETS.map((p) => (
                      <button
                        key={p.value}
                        type="button"
                        className="btn btn-xs btn-secondary"
                        onClick={() => {
                          setNewResource(p.value);
                          setNewReason(p.reason);
                        }}
                      >
                        <span className="mono">{p.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                  <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>资源标识（全局唯一键）</span>
                  <input
                    className="input mono"
                    data-testid="acquire-lock-resource-input"
                    placeholder="例如：env:staging / repo:main / port:8080 / quota:build"
                    value={newResource}
                    onChange={(e) => setNewResource(e.target.value)}
                  />
                </label>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 160px", gap: 10 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>锁定用途 / 备注</span>
                    <input
                      className="input"
                      placeholder="说明为何锁定该资源..."
                      value={newReason}
                      onChange={(e) => setNewReason(e.target.value)}
                    />
                  </label>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>自动过期租约</span>
                    <SelectPopover
                      value={newTtl}
                      options={LOCK_TTL_OPTIONS}
                      onChange={(val) => setNewTtl(val)}
                      size="md"
                      minMenuWidth={200}
                      ariaLabel="自动过期租约"
                      testId="acquire-lock-ttl-select"
                    />
                  </div>
                </div>

                <label className="ade-prog-proj-check">
                  <input
                    type="checkbox"
                    checked={newForce}
                    onChange={(e) => setNewForce(e.target.checked)}
                  />
                  <span>若该资源已被其他任务占用，强制接管锁所有权</span>
                </label>

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => setAcquireOpen(false)}>
                    取消
                  </button>
                  <MorphActionButton
                    status={acquireStatus}
                    idleLabel="立即锁定"
                    loadingLabel="锁定中…"
                    doneLabel="已锁定"
                    idleIcon={<Lock size={13} />}
                    className="btn btn-sm btn-primary"
                    disabled={!newResource.trim()}
                    testId="acquire-lock-submit-btn"
                    onClick={() => void handleAcquireSubmit()}
                  />
                </div>
              </div>
            </div>,
            document.body
          )}
      </div>
    </div>
  );
};
