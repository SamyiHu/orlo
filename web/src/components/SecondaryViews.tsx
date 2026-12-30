import React, { useEffect, useMemo, useRef, useState } from "react";
import { OrchestratorSection } from "./OrchestratorSection";
import { HarnessAvatar } from "./HarnessAvatar";
import { AcpProviderModal } from "./AcpProviderModal";
import { ExternalPluginModal } from "./ExternalPluginModal";
import {
  PluginInstallModal,
  PluginMarketplaceSection,
  PluginMarketplaceSourcesModal,
  PluginScaffoldModal,
} from "./PluginHubModals";
import { ModalDialog } from "./ModalDialog";
import { SelectPopover } from "./SelectPopover";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import { resolveProviderDisplayName } from "../utils/providerIdentity";
import { useI18n } from "../i18n";
import {
  AlertCircle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  CircleDot,
  Copy,
  Cpu,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  Globe,
  KeyRound,
  LayoutGrid,
  Loader2,
  LogIn,
  MessageSquare,
  Package,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { makePluginWorkbenchTab, useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import {
  isPluginHeaderCapable,
  isPluginSplitPaneCapable,
  isPluginUiCapable,
  resolveBubbleEnabled,
  resolveDockVisible,
  resolveHeaderVisible,
  resolveSplitPaneEnabled,
  resolveWorkbenchVisible,
  usePluginUiStore,
} from "../stores/pluginUiStore";
import { openPluginFloatingWindow } from "./PluginDockBar";
import { PluginGlyph } from "./PluginMiniWidget";
import type {
  AcpProviderInfo,
  AcpProviderTestResult,
  AcpProviderUpsertPayload,
  AuthProviderStatus,
  MarketplaceCatalogItem,
  McpServerConfig,
  PluginInfo,
  SkillInfo,
} from "../types";

export const PluginsView: React.FC = () => {
  const { t, isEn, pick } = useI18n();
  const overview = useRunStore((s) => s.overview);
  const showToast = useRunStore((s) => s.showToast);
  const refreshOverview = useRunStore((s) => s.refreshOverview);
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const openWindow = useWindowStore((s) => s.openWindow);
  const dockVisibleMap = usePluginUiStore((s) => s.dockVisible);
  const headerVisibleMap = usePluginUiStore((s) => s.headerVisible);
  const bubbleEnabledMap = usePluginUiStore((s) => s.bubbleEnabled);
  const setDockVisible = usePluginUiStore((s) => s.setDockVisible);
  const setHeaderVisible = usePluginUiStore((s) => s.setHeaderVisible);
  const setBubbleEnabled = usePluginUiStore((s) => s.setBubbleEnabled);
  const preferredProviderId = useWorkbenchStore((s) => s.preferredProviderId);
  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const setSelectedProjectId = useWorkbenchStore((s) => s.setSelectedProjectId);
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
  const [pluginsSubTab, setPluginsSubTab] = useState<"installed" | "marketplace">("installed");
  const [marketplaceItems, setMarketplaceItems] = useState<MarketplaceCatalogItem[]>([]);
  const [marketplaceSources, setMarketplaceSources] = useState<string[]>([]);
  const [loadingMarketplace, setLoadingMarketplace] = useState(false);
  const [installingMarketId, setInstallingMarketId] = useState<string | null>(null);
  const [checkingPluginUpdates, setCheckingPluginUpdates] = useState(false);
  const [updatingPluginId, setUpdatingPluginId] = useState<string | null>(null);
  const [packingPluginId, setPackingPluginId] = useState<string | null>(null);
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [showScaffoldModal, setShowScaffoldModal] = useState(false);
  const [showMarketSourcesModal, setShowMarketSourcesModal] = useState(false);
  const [togglingPluginId, setTogglingPluginId] = useState<string | null>(null);
  const [togglingWorkbenchId, setTogglingWorkbenchId] = useState<string | null>(null);
  const [togglingSurfaceKey, setTogglingSurfaceKey] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [sectionFilter, setSectionFilter] = useState<"acp" | "orchestrator" | "mcp" | "skills" | "plugins">("acp");
  const pageScrollRef = useRef<HTMLDivElement | null>(null);
  const switchSection = (next: "acp" | "orchestrator" | "mcp" | "skills" | "plugins") => {
    setSectionFilter(next);
    pageScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };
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

  const handleRefreshAllAuth = async (silent = false, forceRefresh = true) => {
    setCheckingAuthAll(true);
    try {
      const res = await api.listAuthProviders(forceRefresh);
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
      void handleRefreshAllAuth(true, false);
    } else if (sectionFilter === "plugins" && marketplaceItems.length === 0) {
      void loadMarketplace(false);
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
      if (!nextEnabled && usePluginUiStore.getState().activeSplitPluginId === pid) {
        usePluginUiStore.getState().closePluginSplitPane();
      }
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

  const handleTogglePluginWorkbench = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid || pid === "orlo-runtime" || p.builtin) return;
    const currentlyVisible = resolveWorkbenchVisible(p);
    const nextVisible = !currentlyVisible;
    const existingSurface = Array.isArray(p.ui?.surface)
      ? [...p.ui.surface]
      : isPluginUiCapable(p)
        ? (["dock", "floating", "inline"] as const)
        : (["floating"] as const);
    const withoutWb = existingSurface.filter((s) => s !== "workbench");
    const nextSurface = nextVisible ? [...withoutWb, "workbench" as const] : withoutWb;
    setTogglingWorkbenchId(pid);
    try {
      const res = await api.patchPlugin(pid, {
        ui: {
          ...(p.ui || {}),
          surface: nextSurface,
          workbench_enabled: nextVisible,
        },
      });
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      showToast(
        nextVisible
          ? `已将「${p.label || pid}」挂载为左侧一级工作台`
          : `已从左侧工作台隐藏「${p.label || pid}」`,
        "info"
      );
    } catch (err: any) {
      showToast(err?.message || "切换工作台挂载状态失败", "error");
    } finally {
      setTogglingWorkbenchId(null);
    }
  };

  const handleTogglePluginHeader = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid || pid === "orlo-runtime" || p.builtin) return;
    const currentlyVisible = resolveHeaderVisible(p, headerVisibleMap);
    const nextVisible = !currentlyVisible;
    const existingSurface = Array.isArray(p.ui?.surface)
      ? [...p.ui.surface]
      : isPluginUiCapable(p)
        ? (["dock", "floating", "inline"] as const)
        : (["floating"] as const);
    const withoutHeader = existingSurface.filter((s) => s !== "header");
    const nextSurface = nextVisible ? [...withoutHeader, "header" as const] : withoutHeader;
    setHeaderVisible(pid, nextVisible);
    setTogglingSurfaceKey(`header:${pid}`);
    try {
      const res = await api.patchPlugin(pid, {
        ui: {
          ...(p.ui || {}),
          surface: nextSurface,
          header_enabled: nextVisible,
        },
      });
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      showToast(
        nextVisible
          ? `已将「${p.label || pid}」加入对话顶栏`
          : `已从对话顶栏隐藏「${p.label || pid}」`,
        "info"
      );
    } catch (err: any) {
      setHeaderVisible(pid, currentlyVisible);
      showToast(err?.message || "切换顶栏显示失败", "error");
    } finally {
      setTogglingSurfaceKey(null);
    }
  };

  const handleTogglePluginSplitPane = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid || pid === "orlo-runtime" || p.builtin) return;
    const currentlyEnabled = resolveSplitPaneEnabled(p);
    const nextEnabled = !currentlyEnabled;
    const existingSurface = Array.isArray(p.ui?.surface)
      ? [...p.ui.surface]
      : isPluginUiCapable(p)
        ? (["dock", "floating", "inline"] as const)
        : (["floating"] as const);
    const withoutSplit = existingSurface.filter((s) => s !== "split_pane");
    const nextSurface = nextEnabled ? [...withoutSplit, "split_pane" as const] : withoutSplit;
    setTogglingSurfaceKey(`split:${pid}`);
    try {
      const res = await api.patchPlugin(pid, {
        ui: {
          ...(p.ui || {}),
          surface: nextSurface,
          split_pane_enabled: nextEnabled,
        },
      });
      if (!nextEnabled && usePluginUiStore.getState().activeSplitPluginId === pid) {
        usePluginUiStore.getState().closePluginSplitPane();
      }
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      showToast(
        nextEnabled
          ? `已为「${p.label || pid}」开启右侧分栏支持`
          : `已关闭「${p.label || pid}」右侧分栏支持`,
        "info"
      );
    } catch (err: any) {
      showToast(err?.message || "切换分栏状态失败", "error");
    } finally {
      setTogglingSurfaceKey(null);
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
      if (usePluginUiStore.getState().activeSplitPluginId === pid) {
        usePluginUiStore.getState().closePluginSplitPane();
      }
      void refreshOverview();
      void load(false);
      void loadMarketplace(false);
      showToast(pick(`已卸载插件「${p.label || pid}」`, `Uninstalled plugin "${p.label || pid}"`), "info");
    } catch (err: any) {
      showToast(err?.message || pick("卸载插件失败", "Failed to uninstall plugin"), "error");
    }
  };

  const loadMarketplace = async (forceRefresh = false) => {
    setLoadingMarketplace(true);
    try {
      const res = await api.getPluginMarketplace(forceRefresh);
      setMarketplaceItems(res.plugins || []);
      setMarketplaceSources(res.sources || []);
    } catch (err: any) {
      if (forceRefresh) {
        showToast(err?.message || pick("刷新插件市场失败", "Failed to refresh plugin marketplace"), "error");
      }
    } finally {
      setLoadingMarketplace(false);
    }
  };

  const handleInstallFromMarket = async (item: MarketplaceCatalogItem) => {
    const src = item.download_url || item.repo || "";
    if (!src) {
      showToast(pick("该目录条目缺少仓库或下载链接", "Catalog entry is missing repository or download URL"), "error");
      return;
    }
    setInstallingMarketId(item.id);
    try {
      const res = await api.installPlugin({
        source: src,
        version: item.download_url ? item.version || undefined : undefined,
        sha256: item.sha256 || undefined,
        asset_pattern: item.asset_pattern || undefined,
        companion_asset_pattern: item.companion_asset_pattern || undefined,
        plugin_overlay: item.plugin_overlay || undefined,
        expected_id: item.id,
        enable: true,
      });
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      void load(true);
      void loadMarketplace(false);
      showToast(
        pick(
          `已安装「${item.name || item.id}」${res.version ? ` (v${res.version})` : ""}`,
          `Installed "${item.name_en || item.name || item.id}"${res.version ? ` (v${res.version})` : ""}`
        ),
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || pick("从市场安装失败", "Failed to install from marketplace"), "error");
    } finally {
      setInstallingMarketId(null);
    }
  };

  const handleCheckPluginUpdates = async () => {
    setCheckingPluginUpdates(true);
    try {
      const res = await api.checkPluginUpdates();
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void loadMarketplace(false);
      if (res.checked === 0) {
        showToast(
          pick("当前暂无从 GitHub 安装的托管插件", "No GitHub-managed plugins installed yet"),
          "info"
        );
      } else if (res.updates_available > 0) {
        showToast(
          pick(
            `检测到 ${res.updates_available} 个插件有新版本可升级`,
            `${res.updates_available} plugin update(s) available`
          ),
          "ok"
        );
      } else {
        showToast(
          pick(`已检查 ${res.checked} 个插件，均为最新版本`, `Checked ${res.checked} plugin(s); all up to date`),
          "ok"
        );
      }
    } catch (err: any) {
      showToast(err?.message || pick("检查插件更新失败", "Failed to check plugin updates"), "error");
    } finally {
      setCheckingPluginUpdates(false);
    }
  };

  const handleUpgradeInstalledPlugin = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    if (!pid) return;
    setUpdatingPluginId(pid);
    try {
      const res = await api.updatePlugin(pid);
      if (Array.isArray(res.plugins)) {
        setPlugins(res.plugins);
      }
      void refreshOverview();
      void load(true);
      void loadMarketplace(false);
      showToast(
        pick(
          `已将「${p.label || pid}」升级至 v${res.version || "latest"}`,
          `Upgraded "${p.label || pid}" to v${res.version || "latest"}`
        ),
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || pick("升级插件失败", "Failed to upgrade plugin"), "error");
    } finally {
      setUpdatingPluginId(null);
    }
  };

  const handlePackInstalledPlugin = async (p: PluginInfo) => {
    const pid = p.tool_id || p.id || "";
    const instDir = p.install_meta?.install_dir;
    if (!pid || !instDir) return;
    setPackingPluginId(pid);
    try {
      const res = await api.packPlugin(instDir);
      void navigator.clipboard?.writeText(res.zip_path);
      showToast(
        pick(
          `已打包 ${res.zip_path}（路径已复制，SHA-256: ${res.sha256.slice(0, 12)}…）`,
          `Packed ${res.zip_path} (path copied, SHA-256: ${res.sha256.slice(0, 12)}…)`
        ),
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || pick("打包插件失败", "Failed to package plugin"), "error");
    } finally {
      setPackingPluginId(null);
    }
  };

  const handleDevelopPluginInChat = async (pid: string, projectId?: string | null, openSplit = false) => {
    await refreshOverview();
    const targetProject = projectId || `plugin-${pid}`;
    setSelectedProjectId(targetProject);
    startNewThreadDraft();
    if (openSplit) {
      usePluginUiStore.getState().openPluginSplitPane(pid);
    }
    setActiveTab("threads");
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

  const realProviders = providers.filter(
    (p) => !String(p.provider_id || p.id || "").toLowerCase().includes("mock")
  );
  const readyRealProvidersCount = realProviders.filter((p) => p.available).length;
  const hasMockProvider = providers.length > realProviders.length;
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
    <div className="secondary-view" ref={pageScrollRef}>
      <div className="ade-page-container">
        {/* Minimalist Clean Header */}
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">{t("plugins.title")}</h2>
          </div>
          <div className="ade-clean-actions">
            <SlidingIndicatorTrack activeKey={sectionFilter} className="ade-pill-tabs" role="tablist" ariaLabel={t("plugins.title")}>
              <button
                type="button"
                role="tab"
                aria-selected={sectionFilter === "acp"}
                className={`ade-pill-tab ${sectionFilter === "acp" ? "active" : ""}`}
                onClick={() => switchSection("acp")}
              >
                <span>{pick("ACP 引擎", "ACP Engines")}</span>
                {queryLower && filteredProviders.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredProviders.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sectionFilter === "orchestrator"}
                className={`ade-pill-tab ${sectionFilter === "orchestrator" ? "active" : ""}`}
                onClick={() => switchSection("orchestrator")}
              >
                <span>{pick("模型编排", "Orchestrator")}</span>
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
                role="tab"
                aria-selected={sectionFilter === "mcp"}
                className={`ade-pill-tab ${sectionFilter === "mcp" ? "active" : ""}`}
                onClick={() => switchSection("mcp")}
              >
                <span>{pick("MCP 服务", "MCP Servers")}</span>
                {queryLower && filteredMcpServers.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredMcpServers.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sectionFilter === "skills"}
                className={`ade-pill-tab ${sectionFilter === "skills" ? "active" : ""}`}
                onClick={() => switchSection("skills")}
              >
                <span>{pick("本地 Skill", "Local Skills")}</span>
                {queryLower && filteredSkills.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredSkills.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sectionFilter === "plugins"}
                className={`ade-pill-tab ${sectionFilter === "plugins" ? "active" : ""}`}
                onClick={() => switchSection("plugins")}
              >
                <span>{pick("外部插件", "Plugins")}</span>
                {queryLower && filteredPlugins.length > 0 && (
                  <span className="badge badge-accent mono" style={{ height: 16, padding: "0 5px", fontSize: 10 }}>
                    {filteredPlugins.length}
                  </span>
                )}
              </button>
            </SlidingIndicatorTrack>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={probing}
              onClick={() => void load(true)}
            >
              <RefreshCw size={13} className={probing ? "spin" : ""} />
              <span>{probing ? pick("检测中...", "Probing…") : pick("检测状态", "Probe Status")}</span>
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
            placeholder={pick(
              "搜索 ACP 引擎、模型编排、MCP 服务、本地 Skill 或外部插件...",
              "Search ACP engines, orchestration, MCP servers, skills, or plugins…"
            )}
          />
          {searchQuery && (
            <button
              type="button"
              className="ade-search-clear"
              onClick={() => setSearchQuery("")}
              title={pick("清空搜索", "Clear search")}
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
              style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}
            >
              <div style={{ flex: "1 1 320px", minWidth: 0 }}>
                <h3>本地 AI 引擎</h3>
                <p>
                  接入并管理本机已安装的 AI 引擎（{readyRealProvidersCount}/{realProviders.length} 真实引擎可用{hasMockProvider ? " · 另含内置 Mock" : ""}），支持一键检查登录状态与切换默认引擎。
                </p>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "nowrap", flexShrink: 0, alignItems: "center" }}>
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
                            <HarnessAvatar providerId={pid} icon={prov.icon} size={20} />
                          </div>
                          <div className="ade-dir-body">
                            <div className="ade-dir-title-row">
                              <span className="ade-dir-name" title={`${resolveProviderDisplayName(pid, [prov], isEn)} (${pid})`}>
                                {resolveProviderDisplayName(pid, [prov], isEn)}
                              </span>
                              <span className="ade-dir-tag mono" style={{ opacity: 0.78 }}>{pid}</span>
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

            <ModalDialog
              open={showMcpImport}
              onClose={() => setShowMcpImport(false)}
              ariaLabel="导入 MCP 服务 JSON"
              testId="mcp-import-modal"
            >
              <div className="modal-card ade-mcp-modal">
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
            </ModalDialog>

            <ModalDialog
              open={showMcpForm}
              onClose={() => setShowMcpForm(false)}
              ariaLabel="MCP 服务配置"
              testId="mcp-form-modal"
            >
              <div className="modal-card ade-mcp-modal">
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
            </ModalDialog>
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

        {/* Section 2: External Tool / Hardware Plugins & Marketplace */}
        {sectionFilter === "plugins" && (
          <section className="ade-dir-section">
            <div
              className="ade-dir-section-head"
              style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}
            >
              <div style={{ flex: "1 1 280px", minWidth: 0 }}>
                <h3>{pick("外部工具与硬件插件", "External Tools & Hardware Plugins")}</h3>
                <p>
                  {pick(
                    `支持 UI 面板 + MCP 工具 + SKILL.md 三位一体按需安装（${effectivePlugins.filter((x) => x.enabled).length}/${effectivePlugins.length} 已启用 · ${onlinePluginsCount} 在线）。`,
                    `Install UI panels, MCP servers, and bundled SKILL.md packages on demand (${effectivePlugins.filter((x) => x.enabled).length}/${effectivePlugins.length} enabled · ${onlinePluginsCount} online).`
                  )}
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flexShrink: 0 }}>
                <SlidingIndicatorTrack
                  activeKey={pluginsSubTab}
                  className="ade-pill-tabs"
                  role="tablist"
                  ariaLabel={pick("插件视图切换", "Plugin view tabs")}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pluginsSubTab === "installed"}
                    data-testid="plugins-subtab-installed"
                    className={`ade-pill-tab ${pluginsSubTab === "installed" ? "active" : ""}`}
                    onClick={() => setPluginsSubTab("installed")}
                  >
                    <span>
                      {pick("已安装", "Installed")} ({effectivePlugins.length})
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={pluginsSubTab === "marketplace"}
                    data-testid="plugins-subtab-marketplace"
                    className={`ade-pill-tab ${pluginsSubTab === "marketplace" ? "active" : ""}`}
                    onClick={() => {
                      setPluginsSubTab("marketplace");
                      if (marketplaceItems.length === 0) {
                        void loadMarketplace(false);
                      }
                    }}
                  >
                    <span>
                      {pick("插件市场", "Marketplace")}
                      {marketplaceItems.length > 0 ? ` (${marketplaceItems.length})` : ""}
                    </span>
                  </button>
                </SlidingIndicatorTrack>

                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={checkingPluginUpdates}
                  data-testid="plugin-check-updates-btn"
                  onClick={() => void handleCheckPluginUpdates()}
                >
                  {checkingPluginUpdates ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                  <span>{pick("检查更新", "Check Updates")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="plugin-scaffold-open-btn"
                  onClick={() => setShowScaffoldModal(true)}
                >
                  <Wand2 size={13} />
                  <span>{pick("创建模板", "Create Template")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  data-testid="plugin-import-btn"
                  onClick={() => {
                    setEditingPlugin(null);
                    setPluginModalTab("form");
                    setShowPluginModal(true);
                  }}
                >
                  <Plus size={13} />
                  <span>{pick("手动配置", "Manual Setup")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  data-testid="plugin-install-open-btn"
                  onClick={() => setShowInstallModal(true)}
                >
                  <Download size={13} />
                  <span>{pick("安装插件包", "Install Package")}</span>
                </button>
              </div>
            </div>

            {pluginsSubTab === "marketplace" ? (
              <PluginMarketplaceSection
                items={marketplaceItems}
                loading={loadingMarketplace}
                searchQuery={searchQuery}
                installingId={installingMarketId}
                onRefresh={() => void loadMarketplace(true)}
                onOpenSourcesModal={() => setShowMarketSourcesModal(true)}
                onOpenDirectInstall={() => setShowInstallModal(true)}
                onInstallItem={(item) => void handleInstallFromMarket(item)}
              />
            ) : filteredPlugins.length === 0 ? (
              <div className="ade-dir-empty">{pick("没有匹配的已安装插件", "No matching installed plugins")}</div>
            ) : (
              <div className="ade-engine-grid">
                {filteredPlugins.map((p) => {
                  const pid = p.tool_id || p.id || "plugin";
                  const isCore = Boolean(p.builtin) || pid === "orlo-runtime";
                  const isEnabled = isCore || Boolean(p.enabled);
                  const st = String(p.live_status || p.status || "CONFIGURED").toUpperCase();
                  const ok = isEnabled && (st === "ONLINE" || st === "READY");
                  const rawDetail = p.probe_detail || p.detail || p.description || "";
                  const localizedRawDetail =
                    rawDetail === "原生模块就绪"
                      ? pick("原生模块就绪", "Native module ready")
                      : rawDetail === "核心工作流运行时就绪"
                        ? pick("核心工作流运行时就绪", "Core workflow runtime ready")
                        : rawDetail === "未配置访问地址"
                          ? pick("未配置访问地址", "Endpoint not configured")
                          : rawDetail === "本地桥接脚本就绪"
                            ? pick("本地桥接脚本就绪", "Local bridge script ready")
                            : rawDetail;
                  const detailText = !isEnabled
                    ? pick("已停用", "Disabled")
                    : localizedRawDetail || pick("已注册插件", "Registered plugin");
                  const urlLabel = isCore
                    ? typeof window !== "undefined"
                      ? window.location.host
                      : ""
                    : p.web_url
                      ? p.web_url.replace(/^https?:\/\//, "")
                      : "";
                  const srcKind = p.install_meta?.source_kind || "";
                  const srcRepo = p.install_meta?.repo || "";
                  const metaText = [
                    p.latency_ms != null && isEnabled && !detailText.includes(`${p.latency_ms}ms`) ? `${p.latency_ms}ms` : "",
                    srcRepo || urlLabel,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const verText = (p.version || p.install_meta?.version || "").replace(/^v/, "");
                  const bundledSkills = Array.isArray(p.bundled_skills) ? p.bundled_skills : [];
                  const hasUpdate = Boolean(p.install_meta?.update_available && p.install_meta?.latest_version);
                  const isLocalDev = srcKind === "scaffold" || srcKind === "local_dir";
                  const uiCapable = isPluginUiCapable(p);
                  const inDock = uiCapable ? resolveDockVisible(p, dockVisibleMap) : false;
                  const inHeader = !isCore && isEnabled ? resolveHeaderVisible(p, headerVisibleMap) : false;
                  const inSplitPane = !isCore && isEnabled ? resolveSplitPaneEnabled(p) : false;
                  const inBubble = uiCapable ? resolveBubbleEnabled(p, bubbleEnabledMap) : false;
                  const inWorkbench = !isCore ? resolveWorkbenchVisible(p) : false;
                  const canToggleWorkbench = !isCore && isEnabled && (uiCapable || Boolean(p.has_client_bundle));
                  const canToggleHeader =
                    !isCore &&
                    isEnabled &&
                    (isPluginHeaderCapable(p) || uiCapable || Boolean(p.has_client_bundle));
                  const canToggleSplit =
                    !isCore &&
                    isEnabled &&
                    (isPluginSplitPaneCapable(p) || Boolean(p.has_client_bundle) || Boolean(p.web_url));
                  return (
                    <div key={pid} className="ade-dir-item-wrap">
                      <div className={`ade-engine-card ${isEnabled ? "" : "is-muted"}`} data-testid={`plugin-card-${pid}`}>
                        <div className="ade-engine-card-top">
                          <div className={`ade-dir-icon ${getPluginTone(pid, ok)}`}>
                            <PluginGlyph plugin={p} pluginId={pid} size={18} />
                          </div>
                          <div className="ade-dir-body">
                            <div className="ade-dir-title-row">
                              <span className="ade-dir-name" title={p.label || pid}>{p.label || pid}</span>
                              <span
                                className={`ade-dir-dot ${ok ? "online" : isEnabled ? "warn" : ""}`}
                                title={isEnabled ? st : "DISABLED"}
                              />
                              {verText && (
                                <span className="ade-dir-tag mono" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                                  v{verText}
                                </span>
                              )}
                              {p.has_mcp && (
                                <span className="ade-dir-tag mono" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                                  MCP
                                </span>
                              )}
                              {srcKind === "github" && (
                                <span className="ade-dir-tag cyan" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                                  GitHub
                                </span>
                              )}
                              {isLocalDev && (
                                <span className="ade-dir-tag violet" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                                  {pick("本地开发", "Local Dev")}
                                </span>
                              )}
                              {bundledSkills.length > 0 && (
                                <button
                                  type="button"
                                  className="ade-dir-tag emerald"
                                  style={{
                                    whiteSpace: "nowrap",
                                    flexShrink: 0,
                                    lineHeight: 1,
                                    cursor: "pointer",
                                    border: "none",
                                  }}
                                  title={pick(
                                    `已挂载随包 Skill：${bundledSkills.join(", ")}（点击查看）`,
                                    `Bundled Skill(s): ${bundledSkills.join(", ")} (click to inspect)`
                                  )}
                                  onClick={() => {
                                    setSearchQuery(bundledSkills[0]);
                                    switchSection("skills");
                                  }}
                                >
                                  Skill · {bundledSkills.length}
                                </button>
                              )}
                              {p.is_custom && !srcKind && (
                                <span className="ade-dir-tag" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                                  {pick("自定义", "Custom")}
                                </span>
                              )}
                            </div>
                            <div className="ade-dir-desc" title={p.description || detailText}>
                              {detailText}
                            </div>
                          </div>
                          <div style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {isCore ? (
                              <span className="ade-dir-tag accent" style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}>
                                {pick("核心内置", "Core Built-in")}
                              </span>
                            ) : (
                              <label
                                className="ade-switch"
                                title={isEnabled ? pick("已启用，点击停用", "Enabled — click to disable") : pick("已停用，点击启用", "Disabled — click to enable")}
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
                                {p.has_bridge ? pick("本地桥接", "Local Bridge") : pid}
                              </span>
                            )}
                          </div>
                          <div className="ade-dir-actions">
                            {((uiCapable && isEnabled) || canToggleWorkbench || canToggleHeader || canToggleSplit) && (
                              <div
                                className="ade-surface-toggle-group"
                                role="group"
                                aria-label={pick("插件承载表面多选开关", "Plugin UI surface toggles")}
                              >
                                {canToggleWorkbench && (
                                  <button
                                    type="button"
                                    className={`ade-dir-ghost-toggle ${inWorkbench ? "active" : ""}`}
                                    style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                                    aria-pressed={inWorkbench}
                                    data-testid={`plugin-workbench-toggle-${pid}`}
                                    disabled={togglingWorkbenchId === pid}
                                    title={
                                      inWorkbench
                                        ? pick("已挂载为左侧一级工作台，点击取消", "Mounted in left sidebar — click to hide")
                                        : pick("挂载为左侧一级工作台", "Mount in left sidebar")
                                    }
                                    onClick={() => void handleTogglePluginWorkbench(p)}
                                  >
                                    {pick("工作台", "Workbench")}
                                  </button>
                                )}
                                {canToggleHeader && (
                                  <button
                                    type="button"
                                    className={`ade-dir-ghost-toggle ${inHeader ? "active" : ""}`}
                                    style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                                    aria-pressed={inHeader}
                                    data-testid={`plugin-header-toggle-${pid}`}
                                    disabled={togglingSurfaceKey === `header:${pid}`}
                                    title={
                                      inHeader
                                        ? pick("已显示在对话顶栏，点击隐藏", "Shown in chat header — click to hide")
                                        : pick("显示在对话顶栏", "Show in chat header")
                                    }
                                    onClick={() => void handleTogglePluginHeader(p)}
                                  >
                                    {pick("顶栏", "Header")}
                                  </button>
                                )}
                                {canToggleSplit && (
                                  <button
                                    type="button"
                                    className={`ade-dir-ghost-toggle ${inSplitPane ? "active" : ""}`}
                                    style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                                    aria-pressed={inSplitPane}
                                    data-testid={`plugin-split-toggle-${pid}`}
                                    disabled={togglingSurfaceKey === `split:${pid}`}
                                    title={
                                      inSplitPane
                                        ? pick("已开启右侧分栏打开能力，点击关闭", "Right split-pane enabled — click to disable")
                                        : pick("开启右侧分栏打开能力", "Enable right split-pane")
                                    }
                                    onClick={() => void handleTogglePluginSplitPane(p)}
                                  >
                                    {pick("分栏", "Split")}
                                  </button>
                                )}
                                {uiCapable && isEnabled && (
                                  <>
                                    <button
                                      type="button"
                                      className={`ade-dir-ghost-toggle ${inDock ? "active" : ""}`}
                                      style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                                      aria-pressed={inDock}
                                      title={
                                        inDock
                                          ? pick("已显示在对话底栏，点击隐藏", "Shown in bottom dock — click to hide")
                                          : pick("显示在对话底栏", "Show in bottom dock")
                                      }
                                      onClick={() => {
                                        setDockVisible(pid, !inDock);
                                        showToast(
                                          !inDock
                                            ? pick(`已将「${p.label || pid}」加入对话底栏`, `Added "${p.label || pid}" to bottom dock`)
                                            : pick(`已从对话底栏隐藏「${p.label || pid}」`, `Hidden "${p.label || pid}" from bottom dock`),
                                          "info"
                                        );
                                      }}
                                    >
                                      {pick("底栏", "Dock")}
                                    </button>
                                    <button
                                      type="button"
                                      className={`ade-dir-ghost-toggle ${inBubble ? "active" : ""}`}
                                      style={{ whiteSpace: "nowrap", flexShrink: 0, lineHeight: 1 }}
                                      aria-pressed={inBubble}
                                      title={
                                        inBubble
                                          ? pick("已开启桌面悬浮球，点击关闭", "Floating orb enabled — click to disable")
                                          : pick("开启三态悬浮球", "Enable floating orb")
                                      }
                                      onClick={() => {
                                        setBubbleEnabled(pid, !inBubble);
                                        showToast(
                                          !inBubble
                                            ? pick(`已开启「${p.label || pid}」悬浮球`, `Enabled "${p.label || pid}" floating orb`)
                                            : pick(`已关闭「${p.label || pid}」悬浮球`, `Disabled "${p.label || pid}" floating orb`),
                                          "info"
                                        );
                                      }}
                                    >
                                      {pick("浮球", "Orb")}
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                            {hasUpdate && !isCore && (
                              <button
                                type="button"
                                className="ade-dir-btn primary"
                                disabled={updatingPluginId === pid}
                                data-testid={`plugin-upgrade-${pid}`}
                                onClick={() => void handleUpgradeInstalledPlugin(p)}
                              >
                                {updatingPluginId === pid ? <Loader2 size={12} className="spin" /> : <ArrowUpCircle size={12} />}
                                <span>
                                  {pick(
                                    `升级 v${String(p.install_meta?.latest_version || "").replace(/^v/, "")}`,
                                    `Update v${String(p.install_meta?.latest_version || "").replace(/^v/, "")}`
                                  )}
                                </span>
                              </button>
                            )}
                            {isLocalDev && !isCore && p.install_meta?.install_dir && (
                              <>
                                <button
                                  type="button"
                                  className="ade-dir-btn"
                                  disabled={packingPluginId === pid}
                                  data-testid={`plugin-pack-${pid}`}
                                  title={pick("打包为可发布的 .zip 压缩包并生成 SHA-256", "Pack into distributable .zip with SHA-256")}
                                  onClick={() => void handlePackInstalledPlugin(p)}
                                >
                                  {packingPluginId === pid ? <Loader2 size={12} className="spin" /> : <Package size={12} />}
                                  <span>{pick("打包", "Pack")}</span>
                                </button>
                                <button
                                  type="button"
                                  className="ade-dir-btn"
                                  data-testid={`plugin-dev-chat-${pid}`}
                                  title={pick("在对话中打开该插件工程让 AI 继续开发", "Open plugin project in Chat to iterate with AI")}
                                  onClick={() => void handleDevelopPluginInChat(pid, null, Boolean(p.has_client_bundle))}
                                >
                                  <MessageSquare size={12} />
                                  <span>{pick("AI 开发", "AI Dev")}</span>
                                </button>
                              </>
                            )}
                            {!isCore && (
                              <button
                                type="button"
                                className="ade-dir-icon-btn"
                                title={pick("配置插件参数", "Configure plugin")}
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
                                title={pick("卸载插件", "Uninstall plugin")}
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
                                <span>{startingSk ? pick("启动中", "Starting…") : pick("启动", "Start")}</span>
                              </button>
                            )}
                            {!isCore && isEnabled && inWorkbench && (
                              <button
                                type="button"
                                className="ade-dir-btn primary"
                                data-testid={`plugin-open-workbench-${pid}`}
                                style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                                title={pick(
                                  `进入「${p.ui?.nav_label || p.label || pid}」全屏工作台`,
                                  `Open "${p.ui?.nav_label || p.label || pid}" full workbench`
                                )}
                                onClick={() => setActiveTab(makePluginWorkbenchTab(pid))}
                              >
                                <LayoutGrid size={12} />
                                <span>{pick("进入工作台", "Workbench")}</span>
                              </button>
                            )}
                            {!isCore && (uiCapable || p.web_url) && isEnabled && (
                              <button
                                type="button"
                                className="ade-dir-btn"
                                title={pick(`在悬浮窗打开 ${p.label || pid}`, `Open ${p.label || pid} in floating window`)}
                                onClick={() => openPluginFloatingWindow(p)}
                              >
                                <Globe size={12} />
                                <span>{p.has_client_bundle ? pick("编辑器", "Panel") : pick("打开", "Open")}</span>
                              </button>
                            )}
                            {!isCore && p.web_url && (
                              <a
                                href={p.web_url}
                                target="_blank"
                                rel="noreferrer"
                                className="ade-dir-icon-btn"
                                title={pick("在外部浏览器打开", "Open in external browser")}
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
                void loadMarketplace(false);
              }}
            />

            <PluginInstallModal
              open={showInstallModal}
              onClose={() => setShowInstallModal(false)}
              onInstalled={(nextPlugins, toastMsg) => {
                if (Array.isArray(nextPlugins) && nextPlugins.length > 0) {
                  setPlugins(nextPlugins);
                }
                setPluginsSubTab("installed");
                void refreshOverview();
                showToast(toastMsg, "ok");
                void load(true);
                void loadMarketplace(false);
              }}
            />

            <PluginScaffoldModal
              open={showScaffoldModal}
              onClose={() => setShowScaffoldModal(false)}
              onScaffolded={({ pluginId, label: pLabel, targetDir, projectId, plugins: nextPlugins, openInChat }) => {
                if (Array.isArray(nextPlugins) && nextPlugins.length > 0) {
                  setPlugins(nextPlugins);
                }
                setPluginsSubTab("installed");
                showToast(
                  pick(
                    `已生成插件工程「${pLabel}」(${targetDir})`,
                    `Created plugin project "${pLabel}" (${targetDir})`
                  ),
                  "ok"
                );
                void load(true);
                if (openInChat) {
                  void handleDevelopPluginInChat(pluginId, projectId, true);
                } else {
                  void refreshOverview();
                }
              }}
            />

            <PluginMarketplaceSourcesModal
              open={showMarketSourcesModal}
              sources={marketplaceSources}
              onClose={() => setShowMarketSourcesModal(false)}
              onSaved={({ items, sources }) => {
                setMarketplaceItems(items);
                setMarketplaceSources(sources);
              }}
            />
          </section>
        )}

        {/* Section 3: Recent Tool Calls */}
        {sectionFilter === "plugins" && (
          <section className="ade-dir-section">
            <div className="ade-dir-section-head">
              <h3>{pick("最近工具调用", "Recent Tool Calls")}</h3>
              <p>
                {pick(
                  `记录最近通过插件与工具总线执行的调用明细（共 ${recentCalls.length} 条）。`,
                  `Recent tool invocations executed across plugins and the tool bus (${recentCalls.length} total).`
                )}
              </p>
            </div>
            {recentCalls.length === 0 ? (
              <div className="ade-dir-empty">{pick("暂无工具调用记录", "No recent tool calls")}</div>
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
                        {c.status === "SUCCEEDED" ? pick("成功", "OK") : c.status}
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

export { LocksView } from "../features/settings/LocksView";
