import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import {
  Check,
  Gauge,
  ImagePlus,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { HarnessAvatar } from "./HarnessAvatar";
import { ModalDialog } from "./ModalDialog";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { localizeOrchestratorProfile, useI18n } from "../i18n";
import {
  fileToProviderIconDataUrl,
  resolveProviderDisplayName,
} from "../utils/providerIdentity";
import {
  ORCHESTRATOR_ICON_OPTIONS,
  OrchestratorProfileIcon,
  getOrchestratorModeMeta,
  resolveOrchestratorIconKey,
} from "../utils/orchestratorIcons";
import {
  buildEffortSelectOptions,
  flattenModelOption,
  formatEffortMeta,
  formatRawModelId,
  isEffortConfigOption,
  normalizeEffortValue,
  resolveModelDisplay,
} from "../utils/orchestratorFormat";
import type {
  OrchestratorCatalog,
  OrchestratorGroupBinding,
  OrchestratorProfile,
  OrchestratorRoleBinding,
  SwarmBoardPolicy,
} from "../types";

/*
 * Refactoring UI Constraint Brief:
 * - Content hierarchy:
 *   Primary: Selected preset title + structured Subagent Routing Matrix (Role | Engine | Model | Thinking Effort | Permission).
 *   Secondary: Compact uniform Preset Selector Rail (icon, title, default pill, subagent count, unique engine stack) + hairline telemetry strip.
 *   Tertiary: Profile ID, swarm board guardrails/queue metrics, subtle tooltips.
 * - Action hierarchy: At most ONE .btn-primary per panel ("设为默认" when inactive; "编辑配置" when already default).
 * - Tokens: All surfaces, radii, borders, and semantic colors strictly inherit tokens.css (--surface-card, --surface-rail,
 *   --border, --border-subtle, --radius-card, --radius-control, --radius-chip, --accent, --emerald, --amber, --violet, --cyan).
 * - Visual bans honored: Zero thick colored border-left stripes, zero native <select>, balanced headings, nowrap badges.
 */

const BUILTIN_ROLE_PRESETS = [
  "planner",
  "researcher",
  "coder",
  "backend",
  "frontend",
  "browser",
  "reviewer",
  "verifier",
] as const;

const ROLE_ORDER = [
  "planner",
  "researcher",
  "coder",
  "backend",
  "frontend",
  "browser",
  "reviewer",
  "verifier",
];

const DEFAULT_BOARD_POLICY: SwarmBoardPolicy = {
  max_members: 6,
  max_wakeups_total: 24,
  max_wakeups_per_member: 6,
  max_ping_pong_pair: 3,
  wall_clock_sec: 600,
  auto_worktree_for_writers: true,
  allow_peer_mentions: true,
};

const ROLE_LABELS: Record<string, string> = {
  planner: "规划 / 架构",
  coder: "编码 / 实现",
  researcher: "检索 / 调研",
  reviewer: "只读审阅",
  backend: "后端施工",
  frontend: "前端施工",
  browser: "极速浏览器代理",
  verifier: "独立只读验收",
};

const ROLE_META: Record<string, { short: string; tone: string }> = {
  planner: { short: "规划", tone: "role-violet" },
  researcher: { short: "检索", tone: "role-cyan" },
  coder: { short: "编码", tone: "role-amber" },
  backend: { short: "后端", tone: "role-amber" },
  frontend: { short: "前端", tone: "role-cyan" },
  browser: { short: "浏览器", tone: "role-cyan" },
  reviewer: { short: "审阅", tone: "role-emerald" },
  verifier: { short: "验收", tone: "role-emerald" },
};

const WRITABLE_BUILTIN_ROLES = new Set(["coder", "backend", "frontend", "browser"]);
const HIGH_EFFORT_BUILTIN_ROLES = new Set(["planner", "coder", "backend", "frontend", "reviewer", "verifier"]);

function getModeMeta(mode: string) {
  return getOrchestratorModeMeta(mode);
}

function getRoleMeta(role: string): { short: string; tone: string } {
  return ROLE_META[role] || { short: role, tone: "role-slate" };
}

function sortRoleEntries(
  entries: Array<[string, OrchestratorRoleBinding]>
): Array<[string, OrchestratorRoleBinding]> {
  return [...entries].sort(([a], [b]) => {
    const ia = ROLE_ORDER.indexOf(a);
    const ib = ROLE_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

function EffortBars({ level }: { level: number }) {
  return (
    <span className="orch-effort-bars" aria-hidden="true">
      {[1, 2, 3, 4].map((step) => {
        const active =
          level === 0 ? false : level >= 5 ? true : level === 1 ? step === 1 : step <= Math.min(4, level);
        return <span key={step} className={`orch-effort-bar ${active ? "is-on" : ""}`} />;
      })}
    </span>
  );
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
  const { locale, isEn, pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const overviewProviders = useRunStore((s) => s.overview?.acp_providers || []);
  const defaultOverviewPid = useRunStore((s) => s.overview?.default_provider_id || "");
  const [catalog, setCatalog] = useState<OrchestratorCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [multiAgentApproval, setMultiAgentApproval] = useState<boolean>(true);
  const [togglingApproval, setTogglingApproval] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string>("");

  // Editor modal state
  const [editing, setEditing] = useState<OrchestratorProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const [newRoleId, setNewRoleId] = useState("");
  const [newRoleLabel, setNewRoleLabel] = useState("");
  const [newGroupName, setNewGroupName] = useState("");
  const [probedModelOptions, setProbedModelOptions] = useState<Record<string, any>>({});
  const [probedEffortOptions, setProbedEffortOptions] = useState<Record<string, any>>({});
  const [probingProviders, setProbingProviders] = useState<Record<string, boolean>>({});
  const autoProbedRef = React.useRef<Set<string>>(new Set());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getOrchestratorCatalog();
      setCatalog(res);
      if (typeof res.multi_agent_approval_enabled === "boolean") {
        setMultiAgentApproval(res.multi_agent_approval_enabled);
      }
      setSelectedProfileId((prev) => {
        const list = res.profiles || [];
        if (prev && list.some((p) => p.id === prev)) return prev;
        if (res.default_profile && list.some((p) => p.id === res.default_profile)) {
          return res.default_profile;
        }
        return list[0]?.id || "";
      });
    } catch {
      // Ignore if backend not restarted yet
    } finally {
      setLoading(false);
    }
  }, []);

  const handleToggleMultiAgentApproval = async (nextVal: boolean) => {
    setTogglingApproval(true);
    setMultiAgentApproval(nextVal);
    try {
      await api.updateSettings({ general: { multi_agent_approval_enabled: nextVal } });
      showToast(
        nextVal
          ? "已开启多 Agent 审批开关 (Beta)：委派子任务前需人工确认"
          : "已关闭多 Agent 审批开关 (Beta)：允许主会话自动委派（仍受隐私模式与关键确认保护）",
        "ok"
      );
      await load();
    } catch (err: any) {
      setMultiAgentApproval(!nextVal);
      showToast(err?.message || "更新多 Agent 审批开关失败", "error");
    } finally {
      setTogglingApproval(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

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
      if (selectedProfileId === profileId) {
        setSelectedProfileId("");
      }
      await load();
    } catch (err: any) {
      showToast(err?.message || "删除失败", "error");
    }
  };

  const profiles = catalog?.profiles || [];
  const providers = useMemo<OrchestratorCatalog["providers"]>(() => {
    if (Array.isArray(catalog?.providers) && catalog.providers.length > 0) {
      return catalog.providers;
    }
    return overviewProviders.map((p) => ({
      provider_id: p.provider_id,
      label: p.label || p.provider_id,
      available: Boolean(p.available),
      is_default: p.provider_id === defaultOverviewPid,
      default_model: null,
      model_config_option: null,
      effort_config_option: null,
      modes: ["triage", "dev"],
    }));
  }, [catalog?.providers, overviewProviders, defaultOverviewPid]);

  const preferredProviders = useMemo(() => {
    const readyReal = providers.filter((p) => p.available && p.provider_id !== "mock-acp");
    if (readyReal.length > 0) return readyReal;
    const anyReal = providers.filter((p) => p.provider_id !== "mock-acp");
    return anyReal.length > 0 ? anyReal : providers;
  }, [providers]);

  const modeSelectOptions = useMemo<SelectOption[]>(
    () => [
      {
        value: "single",
        label: "单引擎直连",
        subtitle: "由当前会话 ACP 引擎直接执行",
        icon: <OrchestratorProfileIcon mode="single" size={13} />,
        statusDot: "none",
      },
      {
        value: "lead_worker",
        label: "主从委派",
        subtitle: "主控规划统筹，子任务委派执行",
        icon: <OrchestratorProfileIcon mode="lead_worker" size={13} />,
        statusDot: "none",
      },
      {
        value: "builder_reviewer",
        label: "写审分离",
        subtitle: "编码与只读审阅交由不同引擎",
        icon: <OrchestratorProfileIcon mode="builder_reviewer" size={13} />,
        statusDot: "none",
      },
      {
        value: "role_router",
        label: "多角色路由",
        subtitle: "按角色自动路由给目标 ACP 引擎",
        icon: <OrchestratorProfileIcon mode="role_router" size={13} />,
        statusDot: "none",
      },
      {
        value: "swarm_board",
        label: "异构蜂群协作",
        subtitle: "共享留言板 + @mention 休眠唤醒 + 写角色自动隔离 Worktree",
        icon: <OrchestratorProfileIcon mode="swarm_board" size={13} />,
        statusDot: "none",
      },
    ],
    []
  );

  const supervisionSelectOptions = useMemo<SelectOption[]>(
    () => [
      { value: "triage", label: "只读 (triage)", shortLabel: "只读", subtitle: "仅检索分析，不修改工作区文件", statusDot: "none" },
      { value: "dev", label: "可写 (dev)", shortLabel: "可写", subtitle: "允许编辑工作区文件与执行命令", statusDot: "none" },
    ],
    []
  );

  const buildProviderOptions = useCallback(
    (currentPid: string): SelectOption[] => {
      const list: SelectOption[] = [];
      if (currentPid && !providers.some((p) => p.provider_id === currentPid)) {
        const fallbackFriendly = resolveProviderDisplayName(currentPid, overviewProviders, isEn);
        list.push({
          value: currentPid,
          label: fallbackFriendly,
          shortLabel: fallbackFriendly,
          subtitle: `${currentPid} · 自定义/未登记引擎`,
          icon: <HarnessAvatar providerId={currentPid} size={13.5} />,
          statusDot: "none",
        });
      }
      for (const p of providers) {
        const display = resolveProviderDisplayName(p.provider_id, providers, isEn);
        list.push({
          value: p.provider_id,
          label: display,
          shortLabel: display,
          subtitle: p.provider_id,
          icon: <HarnessAvatar providerId={p.provider_id} icon={p.icon} size={13.5} />,
          badge: p.available === false ? "未就绪" : undefined,
          statusDot: "none",
        });
      }
      return list;
    },
    [isEn, overviewProviders, providers]
  );

  const openNew = () => {
    const firstPid = preferredProviders[0]?.provider_id || "agy-acp";
    const secondPid = preferredProviders[1]?.provider_id || firstPid;
    setNewRoleId("");
    setNewRoleLabel("");
    setNewGroupName("");
    setEditing({
      id: `custom_${Date.now().toString(36).slice(-4)}`,
      name: "自定义多 ACP 编排",
      mode: "role_router",
      description: "支持任意自定义角色、分组并发队列（最高 128+ 任务）与 Warm 进程复用。",
      max_tasks_per_turn: 32,
      max_concurrency: 4,
      warm_pool: true,
      roles: {
        planner: { label: "规划架构", provider_id: firstPid, model: "", effort: "high", supervision_mode: "triage" },
        coder: { label: "编码实现", provider_id: secondPid, model: "", effort: "high", supervision_mode: "dev" },
        reviewer: { label: "只读审阅", provider_id: firstPid, model: "", effort: "high", supervision_mode: "triage" },
      },
      groups: [],
      system_instruction:
        "可按角色或分组调用 orlo_acp_delegate / orlo_acp_fanout，或在对话中用 @角色 / @组名 / /swarm 显式并发派发。",
    });
  };

  const getProviderModelConfig = useCallback(
    (pid: string): any => {
      if (probedModelOptions[pid]) return probedModelOptions[pid];
      const hit = providers.find((p) => p.provider_id === pid);
      return hit?.model_config_option || null;
    },
    [probedModelOptions, providers]
  );

  const getProviderEffortConfig = useCallback(
    (pid: string): any => {
      if (probedEffortOptions[pid]) return probedEffortOptions[pid];
      const hit = providers.find((p) => p.provider_id === pid);
      return hit?.effort_config_option || null;
    },
    [probedEffortOptions, providers]
  );

  const probeProviderModels = useCallback(
    async (pid: string, silent = false) => {
      const clean = (pid || "").trim();
      if (!clean || probingProviders[clean]) return;
      setProbingProviders((prev) => ({ ...prev, [clean]: true }));
      try {
        const res: any = await api.testAcpProvider(clean);
        const opts = Array.isArray(res?.config_options) ? res.config_options : [];
        const modelOpt = opts.find(
          (o: any) =>
            (o?.id === "model" || o?.category === "model") &&
            Array.isArray(o?.options) &&
            o.options.length > 0
        );
        const effortOpt = opts.find((o: any) => isEffortConfigOption(o));
        if (modelOpt) {
          setProbedModelOptions((prev) => ({ ...prev, [clean]: modelOpt }));
        }
        if (effortOpt) {
          setProbedEffortOptions((prev) => ({ ...prev, [clean]: effortOpt }));
        }
        if (modelOpt || effortOpt) {
          if (!silent) {
            const parts = [modelOpt ? "模型" : "", effortOpt ? "思考强度" : ""].filter(Boolean);
            showToast(`已更新「${clean}」可用${parts.join("与")}列表`, "ok");
          }
        } else if (!silent) {
          showToast(
            res?.ok ? `「${clean}」未返回可选模型或思考档位，将使用默认项` : res?.error || `探测「${clean}」配置失败`,
            res?.ok ? "info" : "error"
          );
        }
      } catch (err: any) {
        if (!silent) showToast(err?.message || `探测「${clean}」配置失败`, "error");
      } finally {
        setProbingProviders((prev) => ({ ...prev, [clean]: false }));
      }
    },
    [probingProviders, showToast]
  );

  const buildModelOptions = useCallback(
    (providerId: string, currentModel: string, roleName?: string): SelectOption[] => {
      const { flat, labelCounts } = flattenModelOption(getProviderModelConfig(providerId));
      const out: SelectOption[] = [
        {
          value: "",
          label: "引擎默认模型",
          shortLabel: "引擎默认",
          subtitle: "留空，使用目标引擎当前默认模型",
          statusDot: "none",
        },
      ];
      const cleanCur = (currentModel || "").trim();
      if (roleName === "browser" || cleanCur.toLowerCase() === "auto:flash") {
        out.push({
          value: "auto:flash",
          label: "自动匹配极速 Flash 模型",
          shortLabel: "自动 Flash",
          subtitle: "由当前引擎自动选择最快的 Flash 模型与最低思考深度",
          statusDot: "none",
        });
      }
      for (const it of flat) {
        const isDup = (labelCounts.get(it.label) || 0) > 1;
        const rawFmt = formatRawModelId(it.value);
        const sourceTag = it.group || (rawFmt.detail || (it.value !== it.label ? it.value : ""));
        out.push({
          value: it.value,
          label: it.label,
          shortLabel: isDup && it.group ? `${it.label} (${it.group})` : it.label,
          subtitle:
            it.description ||
            (sourceTag && sourceTag !== it.label ? sourceTag : undefined),
          badge: isDup && it.group ? it.group : undefined,
          group: it.group,
          statusDot: "none",
        });
      }
      if (
        cleanCur &&
        cleanCur.toLowerCase() !== "auto:flash" &&
        !flat.some((it) => it.value === cleanCur)
      ) {
        const formatted = formatRawModelId(cleanCur);
        out.push({
          value: cleanCur,
          label: formatted.label,
          shortLabel: formatted.label,
          subtitle: formatted.detail
            ? `${formatted.detail} · 已保存配置（可点刷新探测）`
            : "已保存配置（点击右侧刷新可探测最新模型）",
          statusDot: "none",
        });
      }
      return out;
    },
    [getProviderModelConfig]
  );

  const buildEffortOptionsForProvider = useCallback(
    (providerId: string, currentEffort?: string, roleName?: string): SelectOption[] => {
      const effOpt = getProviderEffortConfig(providerId);
      return buildEffortSelectOptions(effOpt, currentEffort, roleName).map((it) => ({
        value: it.value,
        label: it.label,
        shortLabel: it.shortLabel,
        subtitle: it.subtitle,
        badge: it.badge,
        group: it.group,
        statusDot: "none",
      }));
    },
    [getProviderEffortConfig]
  );

  // Silently probe uncached available providers once when the editor opens
  useEffect(() => {
    if (!editing) return;
    const rolePids = Object.values(editing.roles || {}).map((r) => r.provider_id);
    const groupPids = (editing.groups || []).map((g) => g.provider_id);
    const uniquePids = Array.from(new Set([...rolePids, ...groupPids].filter(Boolean)));
    for (const pid of uniquePids) {
      if (autoProbedRef.current.has(pid)) continue;
      if (getProviderModelConfig(pid) && getProviderEffortConfig(pid)) continue;
      const info = providers.find((p) => p.provider_id === pid);
      if (info && info.available === false) continue;
      autoProbedRef.current.add(pid);
      void probeProviderModels(pid, true);
    }
  }, [editing, providers, getProviderModelConfig, getProviderEffortConfig, probeProviderModels]);

  const updateRoleField = (roleName: string, field: keyof OrchestratorRoleBinding, val: any) => {
    if (!editing) return;
    const prev = editing.roles?.[roleName] || {
      provider_id: preferredProviders[0]?.provider_id || "agy-acp",
      model: "",
      effort: "",
      supervision_mode: "triage",
    };
    let nextRole: OrchestratorRoleBinding = { ...prev, [field]: val };
    if (field === "provider_id" && val !== prev.provider_id) {
      const nextPid = String(val);
      const { flat } = flattenModelOption(getProviderModelConfig(nextPid));
      const keepAutoFlash = (prev.model || "").trim().toLowerCase() === "auto:flash";
      if (!keepAutoFlash && prev.model && (flat.length === 0 || !flat.some((it) => it.value === prev.model))) {
        nextRole = { ...nextRole, model: "" };
      }
      if (!autoProbedRef.current.has(nextPid) && (!getProviderModelConfig(nextPid) || !getProviderEffortConfig(nextPid))) {
        const info = providers.find((p) => p.provider_id === nextPid);
        if (!info || info.available !== false) {
          autoProbedRef.current.add(nextPid);
          void probeProviderModels(nextPid, true);
        }
      }
    }
    setEditing({
      ...editing,
      roles: {
        ...editing.roles,
        [roleName]: nextRole,
      },
    });
  };

  const addPresetRole = (roleName: string) => {
    if (!editing || editing.roles?.[roleName]) return;
    const defaultPid = preferredProviders[0]?.provider_id || "agy-acp";
    const nextBinding: OrchestratorRoleBinding =
      roleName === "browser"
        ? {
            label: "浏览器",
            provider_id: defaultPid,
            model: "auto:flash",
            effort: "low",
            supervision_mode: "dev",
            warm_pool: true,
          }
        : {
            label: getRoleMeta(roleName).short,
            provider_id: defaultPid,
            model: "",
            effort: HIGH_EFFORT_BUILTIN_ROLES.has(roleName) ? "high" : "",
            supervision_mode: WRITABLE_BUILTIN_ROLES.has(roleName) ? "dev" : "triage",
          };
    setEditing({
      ...editing,
      roles: {
        ...(editing.roles || {}),
        [roleName]: nextBinding,
      },
    });
  };

  const addCustomRole = () => {
    if (!editing) return;
    const raw = newRoleId.trim().replace(/\s+/g, "_");
    if (!raw) {
      showToast("请输入自定义角色 ID（如 security / tester / worker_a）", "error");
      return;
    }
    if (editing.roles?.[raw]) {
      showToast(`角色「${raw}」已存在`, "info");
      return;
    }
    setEditing({
      ...editing,
      roles: {
        ...(editing.roles || {}),
        [raw]: {
          label: newRoleLabel.trim() || raw,
          provider_id: preferredProviders[0]?.provider_id || "agy-acp",
          model: "",
          effort: "",
          supervision_mode: "triage",
          warm_pool: true,
        },
      },
    });
    setNewRoleId("");
    setNewRoleLabel("");
  };

  const removeRole = (roleName: string) => {
    if (!editing) return;
    const next = { ...(editing.roles || {}) };
    delete next[roleName];
    setEditing({ ...editing, roles: next });
  };

  const addGroup = () => {
    if (!editing) return;
    const existing = editing.groups || [];
    const idx = existing.length + 1;
    const gname = newGroupName.trim() || `并行组 ${idx}`;
    const gid = `grp_${idx}_${Date.now().toString(36).slice(-3)}`;
    const nextGroup: OrchestratorGroupBinding = {
      id: gid,
      name: gname,
      provider_id: preferredProviders[0]?.provider_id || "agy-acp",
      model: "",
      effort: "",
      supervision_mode: "triage",
      max_instances: 32,
      max_concurrency: 4,
      warm_pool: true,
    };
    setEditing({ ...editing, groups: [...existing, nextGroup] });
    setNewGroupName("");
  };

  const updateGroupField = (gid: string, field: keyof OrchestratorGroupBinding, val: any) => {
    if (!editing) return;
    const next = (editing.groups || []).map((g) => {
      if (g.id !== gid) return g;
      const updated: OrchestratorGroupBinding = { ...g, [field]: val };
      if (field === "provider_id" && val !== g.provider_id) {
        const nextPid = String(val);
        const { flat } = flattenModelOption(getProviderModelConfig(nextPid));
        if (g.model && (flat.length === 0 || !flat.some((it) => it.value === g.model))) {
          updated.model = "";
        }
      }
      return updated;
    });
    setEditing({ ...editing, groups: next });
  };

  const removeGroup = (gid: string) => {
    if (!editing) return;
    setEditing({ ...editing, groups: (editing.groups || []).filter((g) => g.id !== gid) });
  };

  const updateBoardPolicyField = <K extends keyof SwarmBoardPolicy>(
    field: K,
    val: SwarmBoardPolicy[K]
  ) => {
    if (!editing) return;
    const prev: SwarmBoardPolicy = {
      ...DEFAULT_BOARD_POLICY,
      ...(editing.board_policy || {}),
    };
    setEditing({
      ...editing,
      board_policy: {
        ...prev,
        [field]: val,
      },
    });
  };

  const toggleRoleEnabled = (roleName: string) => {
    if (!editing) return;
    if (editing.roles?.[roleName]) {
      removeRole(roleName);
    } else {
      addPresetRole(roleName);
    }
  };

  const handleSave = async () => {
    if (!editing || !editing.id.trim()) return;
    const savedId = editing.id.trim();
    setSaving(true);
    try {
      await api.upsertOrchestratorProfile(savedId, editing);
      showToast(`已保存编排预设「${editing.name}」`, "ok");
      setEditing(null);
      setSelectedProfileId(savedId);
      await load();
    } catch (err: any) {
      showToast(err?.message || "保存预设失败", "error");
    } finally {
      setSaving(false);
    }
  };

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
        .map(([rn, rc]) => {
          const eff = formatEffortMeta(rc.effort, getProviderEffortConfig(rc.provider_id));
          const mdl = resolveModelDisplay(rc.model, getProviderModelConfig(rc.provider_id));
          return `${rn} ${rc.label || ""} ${getRoleMeta(rn).short} ${rc.provider_id} ${rc.model || ""} ${mdl.label} ${rc.effort || ""} ${eff.shortLabel}`;
        })
        .join(" ");
      const locProf = localizeOrchestratorProfile(prof, locale);
      const hay = `${prof.name} ${locProf.name} ${prof.id} ${prof.mode} ${modeLabel} ${prof.description || ""} ${locProf.description} ${roleHay}`.toLowerCase();
      return hay.includes(queryLower);
    });
  }, [profiles, queryLower, locale, getProviderEffortConfig, getProviderModelConfig]);

  useEffect(() => {
    onMatchCountChange?.(filteredProfiles.length);
  }, [filteredProfiles.length, onMatchCountChange]);

  const activeProfile = useMemo(() => {
    if (filteredProfiles.length === 0) return null;
    const hit = filteredProfiles.find((p) => p.id === selectedProfileId);
    if (hit) return hit;
    const defHit = filteredProfiles.find((p) => p.id === catalog?.default_profile);
    return defHit || filteredProfiles[0];
  }, [filteredProfiles, selectedProfileId, catalog?.default_profile]);

  const orchIconUploadRef = useRef<HTMLInputElement | null>(null);

  const handleUploadOrchIcon = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !editing) return;
    try {
      const dataUrl = await fileToProviderIconDataUrl(file);
      setEditing({ ...editing, icon: dataUrl });
    } catch (err: any) {
      showToast(err?.message || pick("上传图标失败", "Failed to upload icon"), "error");
    }
  };

  const renderRoleEditorRow = (
    rname: string,
    cfg: OrchestratorRoleBinding,
    opts?: { allowRemove?: boolean }
  ) => {
    const rmeta = getRoleMeta(rname);
    const effValue = normalizeEffortValue(cfg.effort);
    const effMeta = formatEffortMeta(effValue, getProviderEffortConfig(cfg.provider_id));
    const displayLabel = ROLE_LABELS[rname] || cfg.label || rname;
    return (
      <div key={rname} className="orch-flat-row" data-testid={`orch-editor-role-${rname}`}>
        <div className="orch-flat-role-cell" title={`${displayLabel} (@${rname})`}>
          <span className={`orch-route-role ${rmeta.tone}`}>
            {cfg.label || rmeta.short}
          </span>
          <div className="orch-flat-role-copy">
            <span className="orch-editor-role-label">{displayLabel}</span>
            <code className="orch-editor-role-id mono">@{rname}</code>
          </div>
        </div>

        <SelectPopover
          size="sm"
          testId={`orch-role-provider-${rname}`}
          value={cfg.provider_id}
          options={buildProviderOptions(cfg.provider_id)}
          minMenuWidth={220}
          maxMenuWidth={320}
          leadingIcon={<HarnessAvatar providerId={cfg.provider_id} size={13} />}
          ariaLabel={`${rname} 目标执行引擎`}
          onChange={(val) => updateRoleField(rname, "provider_id", val)}
        />

        <div className="orch-model-picker-wrap">
          <SelectPopover
            size="sm"
            testId={`orch-role-model-${rname}`}
            value={cfg.model || ""}
            options={buildModelOptions(cfg.provider_id, cfg.model || "", rname)}
            minMenuWidth={240}
            maxMenuWidth={360}
            placeholder="引擎默认"
            ariaLabel={`${rname} 目标模型`}
            onChange={(val) => updateRoleField(rname, "model", val)}
          />
          <button
            type="button"
            className="orch-model-refresh-btn"
            data-testid={`orch-role-model-refresh-${rname}`}
            title="探测该引擎最新可用模型与思考强度"
            aria-label={`刷新 ${cfg.provider_id} 模型与思考强度列表`}
            disabled={Boolean(probingProviders[cfg.provider_id])}
            onClick={() => void probeProviderModels(cfg.provider_id, false)}
          >
            <RefreshCw
              size={11.5}
              className={probingProviders[cfg.provider_id] ? "spin" : ""}
            />
          </button>
        </div>

        <SelectPopover
          size="sm"
          testId={`orch-role-effort-${rname}`}
          value={effValue}
          options={buildEffortOptionsForProvider(cfg.provider_id, effValue, rname)}
          minMenuWidth={210}
          maxMenuWidth={300}
          leadingIcon={<EffortBars level={effMeta.level} />}
          placeholder="引擎默认"
          title={`思考强度：${effMeta.label}`}
          ariaLabel={`${rname} 思考强度`}
          onChange={(val) => updateRoleField(rname, "effort", val)}
        />

        <SelectPopover
          size="sm"
          testId={`orch-role-mode-${rname}`}
          value={cfg.supervision_mode || "triage"}
          options={supervisionSelectOptions}
          minMenuWidth={180}
          maxMenuWidth={240}
          ariaLabel={`${rname} 权限模式`}
          onChange={(val) => updateRoleField(rname, "supervision_mode", val)}
        />

        <div className="orch-flat-act-cell">
          {opts?.allowRemove !== false && (
            <button
              type="button"
              className="ade-dir-icon-btn danger"
              title={`停用并移除角色 @${rname}`}
              aria-label={`移除角色 ${rname}`}
              onClick={() => removeRole(rname)}
            >
              <X size={12.5} />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <section className="ade-dir-section orch-stage-host">
      <div className="ade-dir-section-head orch-section-head">
        <div className="orch-section-head-copy">
          <h3>多 ACP 模型编排器</h3>
          <p>
            按角色在多个本机 ACP 引擎间协同规划、编码与只读审阅（共 {profiles.length} 套预设
            {defaultProfile ? ` · 默认：${defaultProfile.name}` : ""}）。
          </p>
        </div>
        <div className="orch-section-head-actions">
          <label
            className="ade-switch"
            style={{
              padding: "4px 11px 4px 6px",
              borderRadius: 999,
              border: "1px solid var(--border)",
              background: "var(--surface-card, var(--bg-card))",
              gap: 7,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
            title="开启后（默认），主会话发起多子任务委派前会先征求确认；不影响隐私模式与关键节点确认"
          >
            <input
              type="checkbox"
              checked={multiAgentApproval}
              disabled={togglingApproval}
              data-testid="orch-multi-agent-approval-toggle"
              onChange={(e) => void handleToggleMultiAgentApproval(e.target.checked)}
            />
            <span style={{ fontSize: "var(--text-xs)", color: "var(--text)" }}>多 Agent 审批</span>
            <span className="ade-beta-badge">Beta</span>
          </label>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            style={{ whiteSpace: "nowrap", flexShrink: 0 }}
            onClick={openNew}
          >
            <Plus size={13} />
            <span>新建编排预设</span>
          </button>
        </div>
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
        <div className="orch-workbench" data-testid="orch-workbench">
          {/* Left Preset Rail: Uniform compact height regardless of how many subagents a preset has */}
          <div className="orch-preset-rail" role="listbox" aria-label="编排预设列表">
            {filteredProfiles.map((prof) => {
              const isDefault = catalog?.default_profile === prof.id;
              const isSelected = activeProfile?.id === prof.id;
              const roleEntries = sortRoleEntries(Object.entries(prof.roles || {}));
              const groupCount = prof.groups?.length || 0;
              const modeMeta = getModeMeta(prof.mode);
              const uniqueProviders = Array.from(
                new Set([
                  ...roleEntries.map(([, rc]) => rc.provider_id),
                  ...(prof.groups || []).map((g) => g.provider_id),
                ].filter(Boolean))
              );

              return (
                <button
                  key={prof.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-testid={`orch-card-${prof.id}`}
                  className={`orch-preset-item ${isSelected ? "is-selected" : ""} ${isDefault ? "is-default" : ""}`}
                  onClick={() => setSelectedProfileId(prof.id)}
                >
                  <span className={`orch-mode-icon is-compact ${modeMeta.tone}`} aria-hidden="true">
                    <OrchestratorProfileIcon icon={prof.icon} mode={prof.mode} size={15} />
                  </span>
                  <div className="orch-preset-main">
                    <div className="orch-preset-top">
                      <span
                        className="orch-preset-name"
                        title={localizeOrchestratorProfile(prof, locale).name}
                      >
                        {localizeOrchestratorProfile(prof, locale).name}
                      </span>
                      {isDefault && (
                        <span className="orch-rail-default-pill" title="当前默认编排预设">
                          <span className="orch-active-dot" aria-hidden="true" />
                          <span>默认</span>
                        </span>
                      )}
                    </div>
                    <div className="orch-preset-meta">
                      <span className="orch-preset-meta-text">
                        <span>{modeMeta.label}</span>
                        <span className="orch-sub-dot" aria-hidden="true">·</span>
                        <span>
                          {roleEntries.length > 0 ? `${roleEntries.length} 子代理` : "直连"}
                          {groupCount > 0 ? ` · ${groupCount} 组` : ""}
                        </span>
                      </span>
                      {uniqueProviders.length > 0 && (
                        <span className="orch-avatar-stack" aria-hidden="true">
                          {uniqueProviders.slice(0, 4).map((pid) => (
                            <span key={pid} className="orch-avatar-chip" title={getProviderLabel(pid)}>
                              <HarnessAvatar providerId={pid} size={13} />
                            </span>
                          ))}
                          {uniqueProviders.length > 4 && (
                            <span className="orch-avatar-more">+{uniqueProviders.length - 4}</span>
                          )}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right Detail Stage: Scales cleanly to 0, 4, 8, or 16+ subagents with dedicated Thinking Effort column */}
          {activeProfile && (() => {
            const prof = activeProfile;
            const isDefault = catalog?.default_profile === prof.id;
            const roleEntries = sortRoleEntries(Object.entries(prof.roles || {}));
            const groups = prof.groups || [];
            const modeMeta = getModeMeta(prof.mode);
            const writableCount = roleEntries.filter(([, rc]) => rc.supervision_mode === "dev").length;
            const readonlyCount = roleEntries.length - writableCount;
            const uniqueProviders = Array.from(
              new Set([
                ...roleEntries.map(([, rc]) => rc.provider_id),
                ...groups.map((g) => g.provider_id),
              ].filter(Boolean))
            );

            const locProf = localizeOrchestratorProfile(prof, locale);
            return (
              <div className="orch-detail-panel" data-testid={`orch-detail-${prof.id}`}>
                <div className="orch-detail-head">
                  <div className="orch-detail-identity">
                    <span className={`orch-mode-icon ${modeMeta.tone}`} aria-hidden="true">
                      <OrchestratorProfileIcon icon={prof.icon} mode={prof.mode} size={17} />
                    </span>
                    <div className="orch-detail-title-wrap">
                      <h4 className="orch-detail-title">{locProf.name}</h4>
                      <div className="orch-detail-sub">
                        <span className="orch-mode-tag">{modeMeta.label}</span>
                        <span className="orch-sub-dot" aria-hidden="true">·</span>
                        <code className="orch-card-id mono">{prof.id}</code>
                        {prof.auto_review_on_diff && (
                          <>
                            <span className="orch-sub-dot" aria-hidden="true">·</span>
                            <span className="orch-auto-tag">Diff 自动审阅</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="orch-detail-actions">
                    {isDefault ? (
                      <span className="orch-active-pill">
                        <span className="orch-active-dot" aria-hidden="true" />
                        <span>默认生效</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        data-testid={`orch-set-default-${prof.id}`}
                        title="设为新建会话默认编排模式"
                        onClick={() => void handleSetDefault(prof.id)}
                      >
                        <Check size={13} />
                        <span>设为默认</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`btn btn-sm ${isDefault ? "btn-primary" : "btn-secondary"}`}
                      data-testid={`orch-edit-btn-${prof.id}`}
                      title="编辑角色路由与思考强度"
                      onClick={() => setEditing(JSON.parse(JSON.stringify(prof)))}
                    >
                      <Pencil size={12.5} />
                      <span>{isDefault ? "编辑配置" : "编辑"}</span>
                    </button>
                    {prof.id !== "single" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost orch-del-btn"
                        title="删除预设"
                        aria-label={`删除预设 ${prof.name}`}
                        onClick={() => void handleDelete(prof.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {locProf.description && <p className="orch-detail-desc">{locProf.description}</p>}

                {/* Hairline-divided tabular-nums telemetry strip */}
                <div className="orch-telemetry-strip">
                  <div className="orch-tele-cell">
                    <span className="orch-tele-label">子代理规模</span>
                    <span className="orch-tele-value">
                      {roleEntries.length > 0 ? (
                        <>
                          <strong>{roleEntries.length}</strong>
                          <span className="orch-tele-sub">
                            {writableCount} 写 / {readonlyCount} 读
                            {groups.length > 0 ? ` · ${groups.length} 组` : ""}
                          </span>
                        </>
                      ) : (
                        <span className="orch-tele-sub">单引擎直连</span>
                      )}
                    </span>
                  </div>

                  <div className="orch-tele-cell">
                    <span className="orch-tele-label">协作引擎</span>
                    <span className="orch-tele-value">
                      {uniqueProviders.length > 0 ? (
                        <span className="orch-tele-providers">
                          {uniqueProviders.map((pid) => (
                            <span key={pid} className="orch-tele-prov-pill" title={`${getProviderLabel(pid)} (${pid})`}>
                              <HarnessAvatar providerId={pid} size={12} />
                              <span>{resolveProviderDisplayName(pid, providers, isEn)}</span>
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="orch-tele-sub">跟随主会话</span>
                      )}
                    </span>
                  </div>

                  <div className="orch-tele-cell">
                    <span className="orch-tele-label">
                      {prof.mode === "swarm_board" ? "蜂群护栏" : "调度策略"}
                    </span>
                    <span className="orch-tele-value">
                      {prof.mode === "swarm_board" ? (
                        <span
                          className="orch-tele-policy mono"
                          data-testid={`orch-board-policy-chip-${prof.id}`}
                          title="异构蜂群硬护栏：成员上限 · 总唤醒上限 · 乒乓互@上限"
                        >
                          成员 ≤{prof.board_policy?.max_members ?? DEFAULT_BOARD_POLICY.max_members} · 唤醒 ≤
                          {prof.board_policy?.max_wakeups_total ?? DEFAULT_BOARD_POLICY.max_wakeups_total} · 乒乓 ≤
                          {prof.board_policy?.max_ping_pong_pair ?? DEFAULT_BOARD_POLICY.max_ping_pong_pair}
                        </span>
                      ) : prof.mode !== "single" ? (
                        <span className="orch-tele-policy mono">
                          {pick(`队列 ${prof.max_tasks_per_turn || 32} · 并发 ${prof.max_concurrency || 4}`, `Queue ${prof.max_tasks_per_turn || 32} · Concurrency ${prof.max_concurrency || 4}`)}
                          {prof.warm_pool !== false ? pick(" · 常驻热池", " · Warm") : ""}
                        </span>
                      ) : (
                        <span className="orch-tele-sub">零委派开销</span>
                      )}
                    </span>
                  </div>
                </div>

                {/* Subagent Routing Matrix */}
                <div className="orch-matrix-section">
                  <div className="orch-matrix-bar">
                    <span className="orch-matrix-title" id={`orch-matrix-heading-${prof.id}`}>
                      <SlidersHorizontal size={12.5} aria-hidden="true" />
                      <span>子代理路由表</span>
                      <span className="orch-count-chip mono">{roleEntries.length}</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      onClick={() => setEditing(JSON.parse(JSON.stringify(prof)))}
                    >
                      <Plus size={12} />
                      <span>管理角色</span>
                    </button>
                  </div>

                  {roleEntries.length > 0 ? (
                    <div
                      className="orch-matrix-scroll"
                      role="region"
                      aria-labelledby={`orch-matrix-heading-${prof.id}`}
                      tabIndex={0}
                    >
                      <table className="orch-matrix">
                        <caption className="sr-only">
                          {prof.name} 的子代理角色路由、模型、思考强度与权限配置
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">子代理角色</th>
                            <th scope="col">ACP 引擎</th>
                            <th scope="col">模型</th>
                            <th scope="col">思考强度</th>
                            <th scope="col" className="is-right">权限</th>
                          </tr>
                        </thead>
                        <tbody>
                          {roleEntries.map(([rname, rcfg]) => {
                            const rmeta = getRoleMeta(rname);
                            const isWritable = rcfg.supervision_mode === "dev";
                            const pLabel = getProviderLabel(rcfg.provider_id);
                            const modelDisp = resolveModelDisplay(
                              rcfg.model,
                              getProviderModelConfig(rcfg.provider_id)
                            );
                            const effMeta = formatEffortMeta(
                              rcfg.effort,
                              getProviderEffortConfig(rcfg.provider_id)
                            );
                            return (
                              <tr key={rname} data-testid={`orch-matrix-row-${rname}`}>
                                <td data-label="子代理角色">
                                  <div className="orch-cell-role">
                                    <span className={`orch-route-role ${rmeta.tone}`}>
                                      {rcfg.label || rmeta.short}
                                    </span>
                                    <span className="orch-cell-role-id mono" title={ROLE_LABELS[rname] || rname}>
                                      @{rname}
                                    </span>
                                  </div>
                                </td>
                                <td data-label="执行引擎">
                                  <div className="orch-cell-provider" title={`${pLabel} (${rcfg.provider_id})`}>
                                    <HarnessAvatar
                                      providerId={rcfg.provider_id}
                                      size={14}
                                      className="orch-route-avatar"
                                    />
                                    <span className="orch-route-provider">
                                      {resolveProviderDisplayName(rcfg.provider_id, providers, isEn)}
                                    </span>
                                  </div>
                                </td>
                                <td data-label="模型">
                                  <span
                                    className={`orch-cell-model mono ${
                                      modelDisp.isDefault
                                        ? "is-default"
                                        : modelDisp.isAutoFlash
                                        ? "is-flash"
                                        : ""
                                    }`}
                                    title={modelDisp.detail || modelDisp.label}
                                  >
                                    {modelDisp.label}
                                  </span>
                                </td>
                                <td data-label="思考强度">
                                  <span
                                    className={`orch-effort-chip ${effMeta.tone}`}
                                    data-testid={`orch-matrix-effort-${rname}`}
                                    title={`思考强度：${effMeta.label}`}
                                  >
                                    <EffortBars level={effMeta.level} />
                                    <span>{effMeta.shortLabel}</span>
                                  </span>
                                </td>
                                <td data-label="权限" className="is-right">
                                  <span className={`orch-perm-chip ${isWritable ? "writable" : "readonly"}`}>
                                    {isWritable ? "可写" : "只读"}
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="orch-direct-bar">
                      <Zap size={13} className="orch-direct-icon" aria-hidden="true" />
                      <span className="orch-direct-text">
                        由当前会话所选 ACP 引擎直连执行；如需快速浏览器子代理可在编辑中按需开启。
                      </span>
                      <span className="orch-direct-badge">零委派开销</span>
                    </div>
                  )}
                </div>

                {/* Optional Swarm Groups Summary */}
                {groups.length > 0 && (
                  <div className="orch-matrix-section">
                    <div className="orch-matrix-bar">
                      <span className="orch-matrix-title" id={`orch-groups-heading-${prof.id}`}>
                        <Layers size={12.5} aria-hidden="true" />
                        <span>协作分组池</span>
                        <span className="orch-count-chip mono">{groups.length}</span>
                      </span>
                    </div>
                    <div
                      className="orch-matrix-scroll"
                      role="region"
                      aria-labelledby={`orch-groups-heading-${prof.id}`}
                      tabIndex={0}
                    >
                      <table className="orch-matrix">
                        <caption className="sr-only">{prof.name} 的协作分组池配置</caption>
                        <thead>
                          <tr>
                            <th scope="col">分组</th>
                            <th scope="col">ACP 引擎</th>
                            <th scope="col">模型</th>
                            <th scope="col">思考强度</th>
                            <th scope="col" className="is-right">配额 / 权限</th>
                          </tr>
                        </thead>
                        <tbody>
                          {groups.map((grp) => {
                            const isWritable = grp.supervision_mode === "dev";
                            const modelDisp = resolveModelDisplay(
                              grp.model,
                              getProviderModelConfig(grp.provider_id)
                            );
                            const effMeta = formatEffortMeta(
                              grp.effort,
                              getProviderEffortConfig(grp.provider_id)
                            );
                            return (
                              <tr key={grp.id}>
                                <td data-label="分组">
                                  <div className="orch-cell-role">
                                    <span className="orch-route-role role-slate">{grp.name}</span>
                                    <span className="orch-cell-role-id mono">@{grp.id}</span>
                                  </div>
                                </td>
                                <td data-label="执行引擎">
                                  <div className="orch-cell-provider" title={grp.provider_id}>
                                    <HarnessAvatar providerId={grp.provider_id} size={14} className="orch-route-avatar" />
                                    <span className="orch-route-provider">
                                      {resolveProviderDisplayName(grp.provider_id, providers, isEn)}
                                    </span>
                                  </div>
                                </td>
                                <td data-label="模型">
                                  <span
                                    className={`orch-cell-model mono ${modelDisp.isDefault ? "is-default" : ""}`}
                                    title={modelDisp.detail || modelDisp.label}
                                  >
                                    {modelDisp.label}
                                  </span>
                                </td>
                                <td data-label="思考强度">
                                  <span className={`orch-effort-chip ${effMeta.tone}`} title={`思考强度：${effMeta.label}`}>
                                    <EffortBars level={effMeta.level} />
                                    <span>{effMeta.shortLabel}</span>
                                  </span>
                                </td>
                                <td data-label="配额 / 权限" className="is-right">
                                  <div className="orch-cell-quota">
                                    <span className="orch-auto-tag mono">
                                      {grp.max_instances ?? 32}/{grp.max_concurrency ?? 4}
                                      {grp.warm_pool !== false ? "·W" : ""}
                                    </span>
                                    <span className={`orch-perm-chip ${isWritable ? "writable" : "readonly"}`}>
                                      {isWritable ? "可写" : "只读"}
                                    </span>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* Role Routing Editor Modal (Native Top-Layer <dialog>) */}
      <ModalDialog
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        ariaLabel={editing ? `配置编排预设 · ${editing.name}` : "配置编排预设"}
        testId="orch-editor-modal"
      >
        {editing && (() => {
          const enabledRoleEntries = sortRoleEntries(Object.entries(editing.roles || {}));
          const unenabledPresetRoles = BUILTIN_ROLE_PRESETS.filter((r) => !editing.roles?.[r]);

          return (
            <div className="modal-card orch-editor-modal">
              <div className="modal-header">
                <h3 className="orch-editor-head-title" style={{ margin: 0, textWrap: "balance" }}>
                  <OrchestratorProfileIcon
                    icon={editing.icon}
                    mode={editing.mode}
                    size={15}
                    className="orch-editor-head-ico"
                  />
                  <span>配置编排预设 · {editing.name}</span>
                </h3>
                <button type="button" className="ade-icon-btn" aria-label="关闭" onClick={() => setEditing(null)}>
                  <X size={15} />
                </button>
              </div>

              <div className="modal-body orch-editor-body">
                <div className="orch-editor-grid">
                  <div>
                    <label className="field-label">预设名称</label>
                    <input
                      className="input orch-editor-input"
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label">编排模式</label>
                    <SelectPopover
                      size="md"
                      testId="orch-mode-select"
                      value={editing.mode}
                      options={modeSelectOptions}
                      leadingIcon={<OrchestratorProfileIcon mode={editing.mode} size={13} />}
                      minMenuWidth={240}
                      maxMenuWidth={360}
                      ariaLabel="编排模式"
                      onChange={(val) =>
                        setEditing({
                          ...editing,
                          mode: val,
                          ...(val === "swarm_board" && !editing.board_policy
                            ? { board_policy: { ...DEFAULT_BOARD_POLICY } }
                            : {}),
                        })
                      }
                    />
                  </div>
                </div>

                {/* Configurable Mode / Profile Icon Picker (Zero Empty Ghost Track + Custom Image Upload) */}
                <div className="ade-orch-icon-picker-wrap">
                  <div className="ade-orch-icon-picker-head">
                    <label className="field-label" style={{ margin: 0 }}>
                      模式图标（可为每套编排预设选择矢量图标或上传自定义图标）
                    </label>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <input
                        ref={orchIconUploadRef}
                        type="file"
                        accept="image/png,image/webp,image/jpeg,image/gif,image/x-icon"
                        style={{ display: "none" }}
                        onChange={(e) => void handleUploadOrchIcon(e)}
                      />
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        data-testid="orch-icon-upload-btn"
                        onClick={() => orchIconUploadRef.current?.click()}
                      >
                        <ImagePlus size={11.5} />
                        <span>上传图标</span>
                      </button>
                      {editing.icon && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => setEditing({ ...editing, icon: undefined })}
                        >
                          恢复默认
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    className="ade-orch-icon-picker"
                    role="radiogroup"
                    aria-label="选择编排预设图标"
                    data-testid="orch-icon-picker"
                  >
                    {editing.icon?.startsWith("data:image/") && (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={true}
                        className="ade-orch-icon-opt active"
                        title="当前自定义上传图标"
                      >
                        <OrchestratorProfileIcon icon={editing.icon} mode={editing.mode} size={16} />
                      </button>
                    )}
                    {ORCHESTRATOR_ICON_OPTIONS.map((opt) => {
                      const isCustomImg = Boolean(editing.icon?.startsWith("data:image/"));
                      const activeKey = resolveOrchestratorIconKey(editing.icon, editing.mode);
                      const isSelected = !isCustomImg && activeKey === opt.id;
                      const IconC = opt.Icon;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          data-testid={`orch-icon-opt-${opt.id}`}
                          className={`ade-orch-icon-opt ${isSelected ? "active" : ""}`}
                          title={`${opt.label} (${opt.id})`}
                          onClick={() => setEditing({ ...editing, icon: opt.id })}
                        >
                          <IconC size={14} aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label className="field-label">说明</label>
                  <input
                    className="input orch-editor-input"
                    value={editing.description || ""}
                    onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  />
                </div>

                {editing.mode === "swarm_board" && (() => {
                  const bp: SwarmBoardPolicy = {
                    ...DEFAULT_BOARD_POLICY,
                    ...(editing.board_policy || {}),
                  };
                  return (
                    <div className="ade-orch-board-policy" data-testid="orch-board-policy-editor">
                      <div className="ade-orch-board-policy-head">
                        <span className="ade-orch-board-policy-title">
                          <ShieldAlert size={13.5} style={{ color: "var(--accent)" }} aria-hidden="true" />
                          <span>异构蜂群护栏（SwarmBoard 硬熔断策略）</span>
                        </span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                          防互怼 · 预算封顶 · 写隔离
                        </span>
                      </div>

                      <div className="ade-orch-board-policy-grid">
                        <label className="ade-orch-scale-field">
                          <span>最大成员数 (1–16)</span>
                          <input
                            type="number"
                            min={1}
                            max={16}
                            className="input mono"
                            data-testid="orch-bp-max-members"
                            value={bp.max_members}
                            onChange={(e) =>
                              updateBoardPolicyField(
                                "max_members",
                                Math.max(1, Math.min(16, Number(e.target.value) || DEFAULT_BOARD_POLICY.max_members))
                              )
                            }
                          />
                        </label>
                        <label className="ade-orch-scale-field">
                          <span>总唤醒上限 (1–128)</span>
                          <input
                            type="number"
                            min={1}
                            max={128}
                            className="input mono"
                            data-testid="orch-bp-max-wakeups-total"
                            value={bp.max_wakeups_total}
                            onChange={(e) =>
                              updateBoardPolicyField(
                                "max_wakeups_total",
                                Math.max(
                                  1,
                                  Math.min(128, Number(e.target.value) || DEFAULT_BOARD_POLICY.max_wakeups_total)
                                )
                              )
                            }
                          />
                        </label>
                        <label className="ade-orch-scale-field">
                          <span>单人唤醒上限 (1–32)</span>
                          <input
                            type="number"
                            min={1}
                            max={32}
                            className="input mono"
                            data-testid="orch-bp-max-wakeups-member"
                            value={bp.max_wakeups_per_member}
                            onChange={(e) =>
                              updateBoardPolicyField(
                                "max_wakeups_per_member",
                                Math.max(
                                  1,
                                  Math.min(32, Number(e.target.value) || DEFAULT_BOARD_POLICY.max_wakeups_per_member)
                                )
                              )
                            }
                          />
                        </label>
                        <label className="ade-orch-scale-field">
                          <span>乒乓互@上限 (1–12)</span>
                          <input
                            type="number"
                            min={1}
                            max={12}
                            className="input mono"
                            data-testid="orch-bp-max-ping-pong"
                            value={bp.max_ping_pong_pair}
                            onChange={(e) =>
                              updateBoardPolicyField(
                                "max_ping_pong_pair",
                                Math.max(
                                  1,
                                  Math.min(12, Number(e.target.value) || DEFAULT_BOARD_POLICY.max_ping_pong_pair)
                                )
                              )
                            }
                          />
                        </label>
                        <label className="ade-orch-scale-field">
                          <span>墙钟超时 (30–3600s)</span>
                          <input
                            type="number"
                            min={30}
                            max={3600}
                            className="input mono"
                            data-testid="orch-bp-wall-clock"
                            value={bp.wall_clock_sec}
                            onChange={(e) =>
                              updateBoardPolicyField(
                                "wall_clock_sec",
                                Math.max(
                                  30,
                                  Math.min(3600, Number(e.target.value) || DEFAULT_BOARD_POLICY.wall_clock_sec)
                                )
                              )
                            }
                          />
                        </label>
                      </div>

                      <div className="ade-orch-board-policy-toggles">
                        <label className="ade-orch-board-toggle">
                          <input
                            type="checkbox"
                            data-testid="orch-bp-auto-worktree"
                            checked={bp.auto_worktree_for_writers !== false}
                            onChange={(e) =>
                              updateBoardPolicyField("auto_worktree_for_writers", e.target.checked)
                            }
                          />
                          <span>多写角色自动隔离 Git Worktree</span>
                        </label>
                        <label className="ade-orch-board-toggle">
                          <input
                            type="checkbox"
                            data-testid="orch-bp-allow-peer-mentions"
                            checked={bp.allow_peer_mentions !== false}
                            onChange={(e) =>
                              updateBoardPolicyField("allow_peer_mentions", e.target.checked)
                            }
                          />
                          <span>允许成员横向 @mention 互相唤醒</span>
                        </label>
                      </div>
                    </div>
                  );
                })()}

                {editing.mode === "single" && (() => {
                  const cfg = editing.roles?.browser;
                  const rmeta = getRoleMeta("browser");
                  return (
                    <div className="orch-editor-section" data-testid="orch-single-browser-role">
                      <div className="orch-editor-section-head">
                        <label className="field-label" style={{ margin: 0 }}>
                          可选极速浏览器子代理（单引擎直连模式下也可按需开启）
                        </label>
                      </div>
                      {cfg ? (
                        <div className="orch-flat-table">
                          <div className="orch-flat-head" aria-hidden="true">
                            <span>子代理角色</span>
                            <span>执行引擎</span>
                            <span>模型</span>
                            <span>思考强度</span>
                            <span>权限</span>
                            <span />
                          </div>
                          {renderRoleEditorRow("browser", cfg, { allowRemove: true })}
                        </div>
                      ) : (
                        <div className="orch-role-tray">
                          <button
                            type="button"
                            className="orch-role-tray-chip"
                            onClick={() => toggleRoleEnabled("browser")}
                          >
                            <Plus size={12} />
                            <span className={`orch-route-role ${rmeta.tone}`}>{rmeta.short}</span>
                            <span>开启极速浏览器代理（默认 Flash · 低思考）</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {editing.mode !== "single" && (
                  <>
                    {/* Global Queue Cap / Concurrency Window / Warm Pool */}
                    <div className="ade-orch-scale-card" data-testid="orch-scale-bar">
                      <div className="ade-orch-scale-item">
                        <span className="ade-orch-scale-label">单轮任务上限</span>
                        <div className="ade-orch-scale-controls">
                          <input
                            type="number"
                            min={1}
                            max={256}
                            className="input mono ade-orch-num-input"
                            data-testid="orch-max-tasks-input"
                            value={editing.max_tasks_per_turn ?? 32}
                            onChange={(e) =>
                              setEditing({
                                ...editing,
                                max_tasks_per_turn: Math.max(1, Math.min(256, Number(e.target.value) || 32)),
                              })
                            }
                          />
                          <div className="ade-orch-quick-seg" role="group" aria-label="快捷任务上限">
                            {[16, 32, 64, 128].map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                className={`ade-orch-quick-btn mono ${(editing.max_tasks_per_turn ?? 32) === preset ? "active" : ""}`}
                                onClick={() => setEditing({ ...editing, max_tasks_per_turn: preset })}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>

                      <div className="ade-orch-scale-divider" aria-hidden="true" />

                      <label className="ade-orch-scale-item">
                        <span className="ade-orch-scale-label">全局并发窗口 (1–32)</span>
                        <div className="ade-orch-scale-controls">
                          <input
                            type="number"
                            min={1}
                            max={32}
                            className="input mono ade-orch-num-input"
                            data-testid="orch-max-conc-input"
                            value={editing.max_concurrency ?? 4}
                            onChange={(e) =>
                              setEditing({
                                ...editing,
                                max_concurrency: Math.max(1, Math.min(32, Number(e.target.value) || 4)),
                              })
                            }
                          />
                          <span className="ade-orch-scale-unit">路并发</span>
                        </div>
                      </label>

                      <div className="ade-orch-scale-divider" aria-hidden="true" />

                      <label
                        className="ade-orch-scale-switch"
                        title="开启后同配置子 Agent 在批处理/Swarm 队列间复用常驻 ACP 进程，减少冷启动开销"
                      >
                        <div className="ade-orch-scale-switch-copy">
                          <span className="ade-orch-scale-label">常驻热池复用</span>
                          <span className="ade-orch-scale-sub">降低子代理冷启动延迟</span>
                        </div>
                        <span className="ade-switch">
                          <input
                            type="checkbox"
                            data-testid="orch-warm-pool-checkbox"
                            checked={editing.warm_pool !== false}
                            onChange={(e) => setEditing({ ...editing, warm_pool: e.target.checked })}
                          />
                        </span>
                      </label>
                    </div>

                    {/* Roles (Unified Flat Routing Table + Quick-Add Tray) */}
                    <div className="orch-editor-section">
                      <div className="orch-editor-section-head">
                        <label className="field-label" style={{ margin: 0 }}>
                          角色路由表（已启用 {enabledRoleEntries.length} 个 · 对话中用 <code className="mono">@角色ID</code> 必触发）
                        </label>
                        <span className="orch-editor-hint">
                          <Gauge size={11.5} aria-hidden="true" />
                          <span>按角色独立分配引擎、模型、思考强度与读写边界</span>
                        </span>
                      </div>

                      {enabledRoleEntries.length > 0 ? (
                        <div className="orch-flat-table">
                          <div className="orch-flat-head" aria-hidden="true">
                            <span>子代理角色</span>
                            <span>执行引擎</span>
                            <span>模型</span>
                            <span>思考强度</span>
                            <span>权限</span>
                            <span />
                          </div>
                          <div className="orch-flat-body">
                            {enabledRoleEntries.map(([rname, cfg]) => renderRoleEditorRow(rname, cfg))}
                          </div>
                        </div>
                      ) : (
                        <div className="orch-empty-roles-hint">
                          尚未启用任何子代理角色，可从下方快捷加入内置角色或添加自定义角色。
                        </div>
                      )}

                      {/* Quick-Add Built-in Role Tray */}
                      {unenabledPresetRoles.length > 0 && (
                        <div className="orch-role-tray" data-testid="orch-role-quick-tray">
                          <span className="orch-role-tray-label">快捷启用角色：</span>
                          {unenabledPresetRoles.map((rname) => {
                            const rmeta = getRoleMeta(rname);
                            return (
                              <button
                                key={rname}
                                type="button"
                                className="orch-role-tray-chip"
                                data-testid={`orch-quick-add-role-${rname}`}
                                title={`启用 ${ROLE_LABELS[rname] || rname} (@${rname})`}
                                onClick={() => addPresetRole(rname)}
                              >
                                <Plus size={11.5} />
                                <span>{rmeta.short}</span>
                                <span className="orch-tray-id mono">@{rname}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {/* Add Custom Role Inline Bar */}
                      <div className="ade-orch-add-bar">
                        <input
                          className="input mono"
                          style={{ flex: "1 1 140px" }}
                          data-testid="orch-new-role-id"
                          placeholder="自定义角色 ID（如 security / qa_bot）"
                          value={newRoleId}
                          onChange={(e) => setNewRoleId(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addCustomRole();
                            }
                          }}
                        />
                        <input
                          className="input"
                          style={{ flex: "1 1 120px" }}
                          placeholder="中文简称（可选）"
                          value={newRoleLabel}
                          onChange={(e) => setNewRoleLabel(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                          data-testid="orch-add-role-btn"
                          onClick={addCustomRole}
                        >
                          <Plus size={12} />
                          <span>添加自定义角色</span>
                        </button>
                      </div>
                    </div>

                    {/* Worker Groups (Swarm Pools with Model, Effort, Per-Group Concurrency & Warm Pool) */}
                    <div className="orch-editor-section">
                      <div className="orch-editor-section-head">
                        <label className="field-label" style={{ margin: 0 }}>
                          协作分组（Swarm 分组池 · 可设每组 128 级队列上限与组内并发窗口）
                        </label>
                      </div>
                      {(editing.groups || []).length > 0 && (
                        <div className="orch-role-editor-shell" style={{ marginBottom: 8 }}>
                          <div className="orch-editor-list">
                            {(editing.groups || []).map((grp) => {
                              const effVal = normalizeEffortValue(grp.effort);
                              const effMeta = formatEffortMeta(effVal, getProviderEffortConfig(grp.provider_id));
                              return (
                                <div key={grp.id} className="orch-editor-row is-enabled" data-testid={`orch-group-${grp.id}`}>
                                  <div className="orch-editor-row-head">
                                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                                      <input
                                        className="input"
                                        style={{ width: 140, height: 26, fontSize: 12 }}
                                        value={grp.name}
                                        placeholder="分组名"
                                        onChange={(e) => updateGroupField(grp.id, "name", e.target.value)}
                                      />
                                      <code className="orch-editor-role-id mono">@{grp.id}</code>
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                                      <label className="orch-inline-num-field" title="组内最大任务数（最高 256）">
                                        <span>上限</span>
                                        <input
                                          type="number"
                                          min={1}
                                          max={256}
                                          className="input mono"
                                          value={grp.max_instances ?? 32}
                                          onChange={(e) =>
                                            updateGroupField(
                                              grp.id,
                                              "max_instances",
                                              Math.max(1, Math.min(256, Number(e.target.value) || 32))
                                            )
                                          }
                                        />
                                      </label>
                                      <label className="orch-inline-num-field" title="组内并发窗口（1-32）">
                                        <span>并发</span>
                                        <input
                                          type="number"
                                          min={1}
                                          max={32}
                                          className="input mono"
                                          value={grp.max_concurrency ?? 4}
                                          onChange={(e) =>
                                            updateGroupField(
                                              grp.id,
                                              "max_concurrency",
                                              Math.max(1, Math.min(32, Number(e.target.value) || 4))
                                            )
                                          }
                                        />
                                      </label>
                                      <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, cursor: "pointer" }}>
                                        <input
                                          type="checkbox"
                                          checked={grp.warm_pool !== false}
                                          onChange={(e) => updateGroupField(grp.id, "warm_pool", e.target.checked)}
                                        />
                                        <span>{pick("常驻热池", "Warm Pool")}</span>
                                      </label>
                                      <button
                                        type="button"
                                        className="ade-dir-icon-btn danger"
                                        title="删除分组"
                                        onClick={() => removeGroup(grp.id)}
                                      >
                                        <Trash2 size={12} />
                                      </button>
                                    </div>
                                  </div>
                                  <div className="orch-editor-fields">
                                    <SelectPopover
                                      size="sm"
                                      value={grp.provider_id}
                                      options={buildProviderOptions(grp.provider_id)}
                                      minMenuWidth={200}
                                      maxMenuWidth={300}
                                      leadingIcon={<HarnessAvatar providerId={grp.provider_id} size={13} />}
                                      ariaLabel={`${grp.name} 引擎`}
                                      onChange={(val) => updateGroupField(grp.id, "provider_id", val)}
                                    />
                                    <SelectPopover
                                      size="sm"
                                      value={grp.model || ""}
                                      options={buildModelOptions(grp.provider_id, grp.model || "")}
                                      minMenuWidth={220}
                                      maxMenuWidth={340}
                                      placeholder="引擎默认"
                                      ariaLabel={`${grp.name} 模型`}
                                      onChange={(val) => updateGroupField(grp.id, "model", val)}
                                    />
                                    <SelectPopover
                                      size="sm"
                                      testId={`orch-group-effort-${grp.id}`}
                                      value={effVal}
                                      options={buildEffortOptionsForProvider(grp.provider_id, effVal)}
                                      minMenuWidth={200}
                                      maxMenuWidth={280}
                                      leadingIcon={<EffortBars level={effMeta.level} />}
                                      placeholder="引擎默认"
                                      ariaLabel={`${grp.name} 思考强度`}
                                      onChange={(val) => updateGroupField(grp.id, "effort", val)}
                                    />
                                    <SelectPopover
                                      size="sm"
                                      value={grp.supervision_mode || "triage"}
                                      options={supervisionSelectOptions}
                                      minMenuWidth={160}
                                      maxMenuWidth={220}
                                      ariaLabel={`${grp.name} 权限`}
                                      onChange={(val) => updateGroupField(grp.id, "supervision_mode", val)}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      <div className="ade-orch-add-bar">
                        <input
                          className="input"
                          style={{ flex: 1 }}
                          data-testid="orch-new-group-name"
                          placeholder="新建协作分组名称（如 并发检索组 / 安全审查组）"
                          value={newGroupName}
                          onChange={(e) => setNewGroupName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addGroup();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                          data-testid="orch-add-group-btn"
                          onClick={addGroup}
                        >
                          <Plus size={12} />
                          <span>新增分组</span>
                        </button>
                      </div>
                    </div>
                  </>
                )}

                <div className="field-group">
                  <label className="field-label">编排提示词（注入主控 ACP 系统上下文）</label>
                  <AutoGrowTextarea
                    className="input textarea orch-editor-textarea"
                    minHeight={84}
                    maxHeight={260}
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
          );
        })()}
      </ModalDialog>
    </section>
  );
};
