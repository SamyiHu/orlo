import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  ArrowUpRight,
  Bell,
  Blocks,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  ImagePlus,
  Loader2,
  Moon,
  Palette,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings,
  Shield,
  Sun,
  Terminal,
  Plus,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api, appendAuthToken, type AppSettingsPayload, type LogEntry, type LogsResponse } from "../api/client";
import { isDesktopNotifyEnabled, notifyDesktop, pickNativeDirectory, setDesktopNotifyEnabled } from "../utils/desktopNotify";
import { invokeRustStorageCleanup } from "../utils/rustBridge";
import {
  applyActiveThemeFromBackend,
  applyThemeWallpaperToDom,
  DEFAULT_CUSTOM_COLORS,
  DEFAULT_THEME_WALLPAPER,
  getActiveCustomTokens,
  getActiveThemeWallpaper,
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type ChatWidthPreset,
  type ThemeColorPalette,
  type UiPrefs,
} from "../utils/uiPrefs";
import type {
  CustomThemeDefinition,
  PrivacyAuditResponse,
  PrivacyTestResult,
  ThemeWallpaperAsset,
  ThemeWallpaperConfig,
  ThemeWallpaperFit,
  ThemeWallpaperScope,
} from "../types";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { SlidingIndicatorTrack } from "./SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "./MorphActionButton";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import { LocksView } from "./SecondaryViews";

interface SettingsViewProps {
  theme: "dark" | "light";
  onToggleTheme: () => void;
}

import {
  PERMISSION_OPTIONS,
  type SettingsSubTab,
} from "../features/settings/constants";
import { GeneralTab } from "../features/settings/GeneralTab";
import { ThemeTab } from "../features/settings/ThemeTab";
import { SecurityPrivacyTab } from "../features/settings/SecurityPrivacyTab";
import { EnvRuntimeTab } from "../features/settings/EnvRuntimeTab";
import { LogsTab } from "../features/settings/LogsTab";
import { openSectionGuide, resetAllSectionGuides, SECTION_GUIDES } from "../features/guide/sectionGuides";

export const SettingsView: React.FC<SettingsViewProps> = ({ theme, onToggleTheme }) => {
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const overview = useRunStore((s) => s.overview);
  const viewMode = useRunStore((s) => s.viewMode);
  const setViewMode = useRunStore((s) => s.setViewMode);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);
  const [desktopNotifyEnabled, setDesktopNotifyState] = useState<boolean>(() => isDesktopNotifyEnabled());
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(() => loadUiPrefs());
  const [cleaningStorage, setCleaningStorage] = useState(false);
  const [customFontMode, setCustomFontMode] = useState(() => Boolean(loadUiPrefs().customFont));
  const [fxPreviewOpen, setFxPreviewOpen] = useState(false);
  const [fxReplayKey, setFxReplayKey] = useState(0);
  const [fxInput, setFxInput] = useState("");
  const [fxUserText, setFxUserText] = useState("帮我检查下最新提交的边界条件");
  const [fxAiText, setFxAiText] = useState("正在流式输出分析结论，末尾呈现柔和呼吸光标");
  const [fxTurning, setFxTurning] = useState(true);
  const [fxStreaming, setFxStreaming] = useState(true);
  const fxTimerRef = useRef<number | null>(null);

  const clearFxTimer = useCallback(() => {
    if (fxTimerRef.current !== null) {
      window.clearInterval(fxTimerRef.current);
      fxTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearFxTimer, [clearFxTimer]);

  const triggerFxPreviewSend = useCallback(() => {
    const text = fxInput.trim();
    if (!text) return;
    clearFxTimer();
    setFxInput("");
    setFxUserText(text);
    setFxReplayKey((k) => k + 1);
    setFxTurning(true);
    setFxStreaming(true);
    setFxAiText("");
    const fullReply = `已收到「${text}」——输入框已进入整圈绕边流光运行态，消息轻浮入场与流式呼吸光标同步生效。`;
    let idx = 0;
    fxTimerRef.current = window.setInterval(() => {
      idx += 2;
      if (idx >= fullReply.length) {
        setFxAiText(fullReply);
        setFxStreaming(false);
        setFxTurning(false);
        clearFxTimer();
      } else {
        setFxAiText(fullReply.slice(0, idx));
      }
    }, 36);
  }, [fxInput, clearFxTimer]);

  const replayFxShowcase = useCallback(() => {
    clearFxTimer();
    setFxUserText("帮我检查下最新提交的边界条件");
    setFxAiText("正在流式输出分析结论，末尾呈现柔和呼吸光标");
    setFxTurning(true);
    setFxStreaming(true);
    setFxReplayKey((k) => k + 1);
  }, [clearFxTimer]);

  const patchUiPrefs = (patch: Partial<UiPrefs>) => {
    const next = saveUiPrefs(patch);
    setUiPrefs(next);
    // R5: Keep backend runs/themes.json synchronized when user adjusts style or customColors
    if (patch.uiStyle !== undefined || patch.customColors !== undefined) {
      void api
        .applyTheme({
          ...(patch.uiStyle !== undefined ? { style: patch.uiStyle } : {}),
          ...(patch.customColors !== undefined ? { custom_colors: next.customColors } : {}),
        })
        .catch(() => {});
    }
  };

  useEffect(() => subscribeUiPrefs((next) => setUiPrefs(next)), []);

  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const setPreferredPermissionPolicy = useWorkbenchStore((s) => s.setPreferredPermissionPolicy);
  const setUseWorktreeForNew = useWorkbenchStore((s) => s.setUseWorktreeForNew);

  const TAB_ORDER: SettingsSubTab[] = ["general", "theme", "security", "env", "logs"];
  const [subTab, setSubTab] = useState<SettingsSubTab>(() => {
    try {
      const target = window.sessionStorage.getItem("wf_settings_subtab") as SettingsSubTab | null;
      if (target && TAB_ORDER.includes(target)) {
        window.sessionStorage.removeItem("wf_settings_subtab");
        return target;
      }
    } catch {
      // ignore
    }
    return "general";
  });
  const [subTabDir, setSubTabDir] = useState<"none" | "left" | "right">("none");
  const switchSubTab = useCallback(
    (next: SettingsSubTab) => {
      if (next === subTab) return;
      const curIdx = TAB_ORDER.indexOf(subTab);
      const nextIdx = TAB_ORDER.indexOf(next);
      setSubTabDir(nextIdx > curIdx ? "right" : "left");
      setSubTab(next);
    },
    [subTab]
  );

  useEffect(() => {
    const onOpenTab = (e: Event) => {
      const next = (e as CustomEvent<SettingsSubTab>).detail;
      if (next && TAB_ORDER.includes(next)) {
        try {
          window.sessionStorage.removeItem("wf_settings_subtab");
        } catch {
          // ignore
        }
        switchSubTab(next);
      }
    };
    window.addEventListener("wf:open-settings-tab", onOpenTab);
    return () => window.removeEventListener("wf:open-settings-tab", onOpenTab);
  }, [switchSubTab]);
  const tabPanelAnimClass =
    subTabDir === "right" ? "ade-tab-panel-right" : subTabDir === "left" ? "ade-tab-panel-left" : "";

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveGeneralStatus, setSaveGeneralStatus] = useState<MorphButtonStatus>("idle");
  const [saveSecurityStatus, setSaveSecurityStatus] = useState<MorphButtonStatus>("idle");
  const [saveEnvStatus, setSaveEnvStatus] = useState<MorphButtonStatus>("idle");
  const [saveThemeStatus, setSaveThemeStatus] = useState<MorphButtonStatus>("idle");
  const [settings, setSettings] = useState<AppSettingsPayload | null>(null);

  // General draft
  const [defaultProviderId, setDefaultProviderId] = useState("");
  const [defaultPermissionPolicy, setDefaultPermissionPolicy] = useState<"auto_safe_all" | "auto_wf_read" | "ask_all">("auto_safe_all");
  const [defaultUseWorktree, setDefaultUseWorktree] = useState(false);
  const [multiAgentApproval, setMultiAgentApproval] = useState(true);
  const [togglingMultiAgent, setTogglingMultiAgent] = useState(false);

  // R5: My Saved Themes Library & Background Wallpaper
  const [savedThemes, setSavedThemes] = useState<CustomThemeDefinition[]>([]);
  const [activeCustomThemeId, setActiveCustomThemeId] = useState<string | null>(null);
  const [wallpaper, setWallpaper] = useState<ThemeWallpaperConfig>(() => getActiveThemeWallpaper());
  const [wallpaperAssets, setWallpaperAssets] = useState<ThemeWallpaperAsset[]>([]);
  const [newThemeName, setNewThemeName] = useState("");
  const [newThemeDesc, setNewThemeDesc] = useState("");
  const [savingTheme, setSavingTheme] = useState(false);
  const [uploadingWallpaper, setUploadingWallpaper] = useState(false);
  const wallpaperInputRef = useRef<HTMLInputElement | null>(null);
  const wallpaperSaveTimerRef = useRef<number | null>(null);

  const loadThemesLibrary = useCallback(async () => {
    try {
      const res = await api.listThemes();
      setSavedThemes(res.custom_themes || []);
      setActiveCustomThemeId(res.active?.custom_theme_id || null);
      if (res.active?.wallpaper) {
        setWallpaper({ ...DEFAULT_THEME_WALLPAPER, ...res.active.wallpaper });
      }
      setWallpaperAssets(res.wallpapers || []);
    } catch {
      // ignore if backend not ready
    }
  }, []);

  useEffect(() => {
    void loadThemesLibrary();
    const onUpdated = () => {
      void loadThemesLibrary();
    };
    window.addEventListener("wf:theme_updated", onUpdated);
    return () => {
      window.removeEventListener("wf:theme_updated", onUpdated);
      if (wallpaperSaveTimerRef.current !== null) {
        window.clearTimeout(wallpaperSaveTimerRef.current);
      }
    };
  }, [loadThemesLibrary]);

  useEffect(() => {
    if (subTab === "theme") {
      void loadThemesLibrary();
    }
  }, [subTab, loadThemesLibrary]);

  const updateWallpaperLive = (patch: Partial<ThemeWallpaperConfig>, immediate = false) => {
    const next: ThemeWallpaperConfig = { ...wallpaper, ...patch };
    setWallpaper(next);
    applyThemeWallpaperToDom(next);
    if (wallpaperSaveTimerRef.current !== null) {
      window.clearTimeout(wallpaperSaveTimerRef.current);
      wallpaperSaveTimerRef.current = null;
    }
    const persist = () => {
      void api
        .applyTheme({ wallpaper: next })
        .catch((err: any) => showToast(err?.message || "更新背景图配置失败", "error"));
    };
    if (immediate) {
      persist();
    } else {
      wallpaperSaveTimerRef.current = window.setTimeout(persist, 180);
    }
  };

  const handleUploadWallpaperFile = async (file: File) => {
    setUploadingWallpaper(true);
    try {
      const uploaded = await api.uploadThemeWallpaper(file);
      const nextWp: ThemeWallpaperConfig = {
        ...wallpaper,
        image_url: uploaded.url,
      };
      setWallpaper(nextWp);
      applyThemeWallpaperToDom(nextWp);
      await api.applyTheme({ wallpaper: nextWp });
      await loadThemesLibrary();
      showToast("背景图已上传并实时生效（可保存到「我的主题库」随时切换）", "ok");
    } catch (err: any) {
      showToast(err?.message || "上传背景图失败（仅支持 PNG/JPEG/WebP/GIF）", "error");
    } finally {
      setUploadingWallpaper(false);
    }
  };

  const handleSaveCurrentTheme = async () => {
    const cleanName = newThemeName.trim();
    if (!cleanName) {
      showToast("请先输入主题名称，例如「深海护眼」或「我的壁纸主题」", "error");
      return;
    }
    setSavingTheme(true);
    setSaveThemeStatus("loading");
    try {
      const res = await api.saveTheme({
        name: cleanName,
        description: newThemeDesc.trim() || `${theme === "dark" ? "深色" : "浅色"} · ${uiPrefs.uiStyle}${wallpaper.image_url ? " · 含背景图" : ""}`,
        mode: theme,
        base_style: uiPrefs.uiStyle || "apple",
        custom_colors: uiPrefs.customColors,
        tokens: getActiveCustomTokens(),
        wallpaper,
        apply: true,
        source: "user",
      });
      if (res?.active) {
        applyActiveThemeFromBackend(res.active);
      }
      setNewThemeName("");
      setNewThemeDesc("");
      await loadThemesLibrary();
      setSaveThemeStatus("done");
      window.setTimeout(() => setSaveThemeStatus("idle"), 1500);
      showToast(`已保存主题「${res.theme.name}」到我的主题库并立即生效`, "ok");
    } catch (err: any) {
      setSaveThemeStatus("idle");
      showToast(err?.message || "保存主题失败", "error");
    } finally {
      setSavingTheme(false);
    }
  };

  const handleApplySavedTheme = async (t: CustomThemeDefinition) => {
    try {
      const res = await api.applyTheme({ custom_theme_id: t.id });
      if (res?.active) {
        applyActiveThemeFromBackend(res.active);
      }
      setActiveCustomThemeId(t.id);
      if (res?.active?.wallpaper) {
        setWallpaper({ ...DEFAULT_THEME_WALLPAPER, ...res.active.wallpaper });
      }
      showToast(`已切换至主题「${t.name}」`, "ok");
    } catch (err: any) {
      showToast(err?.message || "应用主题失败", "error");
    }
  };

  const handleDeleteSavedTheme = async (t: CustomThemeDefinition) => {
    try {
      const res = await api.deleteTheme(t.id);
      if (res?.active) {
        applyActiveThemeFromBackend(res.active);
      }
      await loadThemesLibrary();
      showToast(`已删除自定义主题「${t.name}」`, "info");
    } catch (err: any) {
      showToast(err?.message || "删除主题失败", "error");
    }
  };

  // Privacy draft
  const [privacyEnabled, setPrivacyEnabled] = useState(true);
  const [privacyAudit, setPrivacyAudit] = useState<PrivacyAuditResponse | null>(null);
  const [privacyAuditLoading, setPrivacyAuditLoading] = useState(false);
  const [privacyAuditFilter, setPrivacyAuditFilter] = useState<"all" | "redacted" | "blocked">("all");
  const [privacyTestText, setPrivacyTestText] = useState("");
  const [privacyTesting, setPrivacyTesting] = useState(false);
  const [privacyTestResult, setPrivacyTestResult] = useState<PrivacyTestResult | null>(null);

  const loadPrivacyAudit = useCallback(async () => {
    setPrivacyAuditLoading(true);
    try {
      const res = await api.getPrivacyAudit(100);
      setPrivacyAudit(res);
      window.dispatchEvent(new CustomEvent("wf:privacy-audit-updated"));
    } catch {
      // non-fatal
    } finally {
      setPrivacyAuditLoading(false);
    }
  }, []);

  useEffect(() => {
    if (subTab === "security") {
      void loadPrivacyAudit();
    }
  }, [subTab, loadPrivacyAudit]);

  const handleTestPrivacySample = async () => {
    const sample = privacyTestText.trim();
    if (!sample) {
      showToast("请先输入或填入测试文本", "info");
      return;
    }
    setPrivacyTesting(true);
    try {
      const res = await api.testPrivacySample(sample);
      setPrivacyTestResult(res);
      await loadPrivacyAudit();
      window.dispatchEvent(new CustomEvent("wf:privacy-audit-updated"));
      if (!res.enabled) {
        showToast("当前隐私模式已关闭，未执行脱敏", "info");
      } else if (res.hit_count > 0) {
        showToast(`已自动隐藏 ${res.hit_count} 处敏感内容并记录到下方列表`, "ok");
      } else {
        showToast("未命中任何敏感规则，原文可安全放行", "info");
      }
    } catch (err: any) {
      showToast(err?.message || "测试隐私规则失败", "error");
    } finally {
      setPrivacyTesting(false);
    }
  };

  const handleClearPrivacyAudit = async () => {
    try {
      await api.clearPrivacyAudit();
      await loadPrivacyAudit();
      window.dispatchEvent(new CustomEvent("wf:privacy-audit-updated"));
      showToast("已清空隐私保护记录", "info");
    } catch (err: any) {
      showToast(err?.message || "清空记录失败", "error");
    }
  };
  const [maxStringChars, setMaxStringChars] = useState(1200);
  const [maxListItems, setMaxListItems] = useState(30);
  const [redactKeywordsText, setRedactKeywordsText] = useState("");

  // Notifications draft
  const [channels, setChannels] = useState<AppSettingsPayload["notifications"]["channels"]>([]);
  const [testingNotif, setTestingNotif] = useState(false);

  // Env overrides draft
  const [extraPathText, setExtraPathText] = useState("");
  const [newPathInput, setNewPathInput] = useState("");

  const extraPathList = useMemo(
    () =>
      extraPathText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    [extraPathText]
  );

  const handleAddPath = (dir: string) => {
    const clean = dir.trim();
    if (!clean) return;
    if (extraPathList.includes(clean)) {
      showToast("该目录已在列表中", "info");
      return;
    }
    setExtraPathText([...extraPathList, clean].join("\n"));
    setNewPathInput("");
  };

  const handleRemovePath = (target: string) => {
    setExtraPathText(extraPathList.filter((p) => p !== target).join("\n"));
  };

  const handleBrowsePath = async () => {
    const picked = await pickNativeDirectory(newPathInput || undefined);
    if (picked) {
      handleAddPath(picked);
    } else {
      showToast("请直接在输入框粘贴目录路径（桌面端支持原生浏览）", "info");
    }
  };

  // Logging config draft
  const [logLevel, setLogLevel] = useState<"DEBUG" | "INFO" | "WARNING" | "ERROR">("INFO");
  const [httpAccessLog, setHttpAccessLog] = useState(true);
  const [logMaxMb, setLogMaxMb] = useState(5);
  const [logBackupCount, setLogBackupCount] = useState(5);

  // Live logs viewer state
  const [logsData, setLogsData] = useState<LogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [filterLevel, setFilterLevel] = useState("ALL");
  const [filterSource, setFilterSource] = useState("all");
  const [filterSearch, setFilterSearch] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const hydrateDrafts = useCallback((data: AppSettingsPayload) => {
    setSettings(data);
    setDefaultProviderId(data?.general?.default_provider_id || "");
    setDefaultPermissionPolicy(data?.general?.default_permission_policy || "auto_safe_all");
    setDefaultUseWorktree(Boolean(data?.general?.default_use_worktree));
    setMultiAgentApproval(data?.general?.multi_agent_approval_enabled ?? true);

    setPrivacyEnabled(data?.privacy?.enabled ?? true);
    setMaxStringChars(data?.privacy?.max_string_chars || 1200);
    setMaxListItems(data?.privacy?.max_list_items || 30);
    setRedactKeywordsText((data?.privacy?.redact_keywords || []).join(", "));

    setChannels(data?.notifications?.channels || []);
    setExtraPathText((data?.env_overrides?.extra_path_dirs || []).join("\n"));

    setLogLevel(data?.logging?.level || "INFO");
    setHttpAccessLog(data?.logging?.http_access_log ?? true);
    setLogMaxMb(data?.logging?.max_mb || 5);
    setLogBackupCount(data?.logging?.backup_count || 5);
  }, []);

  useEffect(() => {
    const onPrivacyUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ enabled?: boolean }>).detail;
      if (typeof detail?.enabled === "boolean") {
        setPrivacyEnabled(detail.enabled);
      }
    };
    window.addEventListener("wf:privacy-updated", onPrivacyUpdated);
    return () => window.removeEventListener("wf:privacy-updated", onPrivacyUpdated);
  }, []);

  const fetchSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await Promise.race([
        api.getSettings(),
        new Promise<never>((_, reject) =>
          window.setTimeout(() => reject(new Error("加载设置超时（后端未响应），请重试或重启应用")), 8000)
        ),
      ]);
      hydrateDrafts(data);
    } catch (err: any) {
      const msg = err?.message || "加载设置失败";
      setLoadError(msg);
      showToast(msg, "error");
    } finally {
      setLoading(false);
    }
  }, [hydrateDrafts, showToast]);

  const fetchLogs = useCallback(
    async (silent = false) => {
      if (!silent) setLogsLoading(true);
      try {
        const res = await api.getLogs({
          level: filterLevel,
          source: filterSource,
          search: filterSearch,
          limit: 300,
        });
        setLogsData(res);
      } catch (err: any) {
        if (!silent) showToast(err?.message || "读取日志失败", "error");
      } finally {
        if (!silent) setLogsLoading(false);
      }
    },
    [filterLevel, filterSource, filterSearch, showToast]
  );

  useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  useEffect(() => {
    if (subTab !== "logs") return;
    void fetchLogs(false);
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void fetchLogs(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [subTab, autoRefresh, fetchLogs]);

  const providerOptions: SelectOption[] = useMemo(() => {
    const list: SelectOption[] = [{ value: "", label: "自动选择首个可用引擎" }];
    for (const p of overview?.acp_providers || []) {
      const pid = p.provider_id || p.id || "";
      if (!pid) continue;
      list.push({
        value: pid,
        label: p.label || p.name || pid,
        subtitle: pid,
        statusDot: p.available ? "online" : "offline",
      });
    }
    return list;
  }, [overview?.acp_providers]);

  const handleToggleMultiAgentApproval = async (nextVal: boolean) => {
    setMultiAgentApproval(nextVal);
    setTogglingMultiAgent(true);
    try {
      const updated = await api.updateSettings({
        general: { multi_agent_approval_enabled: nextVal },
      });
      hydrateDrafts(updated);
      showToast(
        nextVal
          ? "已开启多 Agent 审批开关 (Beta)：子任务委派前将弹出人工确认"
          : "已关闭多 Agent 审批开关 (Beta)：允许主对话自动委派（仍受隐私模式与关键节点确认保护）",
        "ok"
      );
    } catch (err: any) {
      setMultiAgentApproval(!nextVal);
      showToast(err?.message || "保存多 Agent 审批开关失败", "error");
    } finally {
      setTogglingMultiAgent(false);
    }
  };

  const handleSaveGeneral = async () => {
    setSaving(true);
    setSaveGeneralStatus("loading");
    try {
      const updated = await api.updateSettings({
        general: {
          default_provider_id: defaultProviderId,
          default_permission_policy: defaultPermissionPolicy,
          default_use_worktree: defaultUseWorktree,
          multi_agent_approval_enabled: multiAgentApproval,
        },
      });
      hydrateDrafts(updated);
      setPreferredProviderId(defaultProviderId);
      setPreferredPermissionPolicy(defaultPermissionPolicy);
      setUseWorktreeForNew(defaultUseWorktree);
      setSaveGeneralStatus("done");
      window.setTimeout(() => setSaveGeneralStatus("idle"), 1500);
      showToast("常规偏好已保存并生效", "ok");
    } catch (err: any) {
      setSaveGeneralStatus("idle");
      showToast(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSecurity = async () => {
    setSaving(true);
    setSaveSecurityStatus("loading");
    try {
      const keywords = redactKeywordsText
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await api.updateSettings({
        privacy: {
          enabled: privacyEnabled,
          max_string_chars: Number(maxStringChars) || 1200,
          max_list_items: Number(maxListItems) || 30,
          redact_keywords: keywords,
        },
        notifications: {
          channels,
        },
      });
      hydrateDrafts(updated);
      window.dispatchEvent(
        new CustomEvent("wf:privacy-updated", {
          detail: { enabled: Boolean(updated?.privacy?.enabled ?? privacyEnabled) },
        })
      );
      setSaveSecurityStatus("done");
      window.setTimeout(() => setSaveSecurityStatus("idle"), 1500);
      showToast("隐私模式与通知配置已保存", "ok");
    } catch (err: any) {
      setSaveSecurityStatus("idle");
      showToast(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEnv = async () => {
    setSaving(true);
    setSaveEnvStatus("loading");
    try {
      const dirs = extraPathText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await api.updateSettings({
        env_overrides: {
          extra_path_dirs: dirs,
          tool_paths: settings?.env_overrides?.tool_paths || {},
        },
      });
      hydrateDrafts(updated);
      setSaveEnvStatus("done");
      window.setTimeout(() => setSaveEnvStatus("idle"), 1500);
      showToast("环境变量配置已保存并重新探测 CLI", "ok");
    } catch (err: any) {
      setSaveEnvStatus("idle");
      showToast(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveLoggingConfig = async () => {
    setSaving(true);
    try {
      const updated = await api.updateSettings({
        logging: {
          level: logLevel,
          http_access_log: httpAccessLog,
          max_mb: Number(logMaxMb) || 5,
          backup_count: Number(logBackupCount) || 5,
        },
      });
      hydrateDrafts(updated);
      showToast(`日志策略已更新（当前级别 ${updated.logging.level}）`, "ok");
      void fetchLogs(true);
    } catch (err: any) {
      showToast(err?.message || "更新日志配置失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTestNotification = async () => {
    setTestingNotif(true);
    try {
      await notifyDesktop(
        "Orlo · 通知测试",
        "桌面原生通知已就绪，任务完成与待人工确认提醒将实时弹出。"
      );
      await api.testNotification();
      showToast("已发送桌面通知与后端测试通知", "ok");
    } catch (err: any) {
      showToast(err?.message || "测试通知发送失败", "error");
    } finally {
      setTestingNotif(false);
    }
  };

  const handleOpenDir = async (target: "data" | "logs") => {
    try {
      const res = await api.openLocalDir(target);
      showToast(`已打开目录：${res.path}`, "ok");
    } catch (err: any) {
      showToast(err?.message || "无法打开目录", "error");
    }
  };

  const handleClearLogs = async () => {
    try {
      await api.clearLogs();
      showToast("日志已清空", "ok");
      void fetchLogs(false);
    } catch (err: any) {
      showToast(err?.message || "清空日志失败", "error");
    }
  };

  const updateChannel = (idx: number, patch: Partial<AppSettingsPayload["notifications"]["channels"][number]>) => {
    setChannels((prev) => prev.map((ch, i) => (i === idx ? { ...ch, ...patch } : ch)));
  };

  const cliToolEntries = useMemo(() => {
    const tools = settings?.cli_probe?.tools || {};
    return Object.entries(tools).map(([name, val]) => {
      if (typeof val === "string") {
        return { name, found: Boolean(val), path: val };
      }
      if (val && typeof val === "object") {
        return { name, found: Boolean(val.found ?? val.path), path: val.path || "" };
      }
      return { name, found: false, path: "" };
    });
  }, [settings?.cli_probe?.tools]);

  const entries: LogEntry[] = logsData?.entries || [];

  return (
    <div className="secondary-view">
      <div className="ade-page-container">
        <div className="ade-clean-head">
          <div>
            <h2 className="ade-clean-title">设置与日志</h2>
            <p className="ade-clean-subtitle">
              偏好、外观、隐私与运行日志
            </p>
          </div>

          <SlidingIndicatorTrack activeKey={subTab} className="ade-pill-tabs">
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "general" ? "active" : ""}`}
              data-testid="settings-tab-general"
              onClick={() => switchSubTab("general")}
            >
              <Settings size={13} />
              <span>常规偏好</span>
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "theme" ? "active" : ""}`}
              data-testid="settings-tab-theme"
              onClick={() => switchSubTab("theme")}
            >
              <Palette size={13} />
              <span>外观与主题</span>
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "security" ? "active" : ""}`}
              data-testid="settings-tab-security"
              onClick={() => switchSubTab("security")}
            >
              <Shield size={13} />
              <span>隐私与通知</span>
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "env" ? "active" : ""}`}
              data-testid="settings-tab-env"
              onClick={() => switchSubTab("env")}
            >
              <Terminal size={13} />
              <span>运行与环境</span>
              {(overview?.locks?.length || 0) > 0 && (
                <span className="ade-nav-count">{overview?.locks?.length}</span>
              )}
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "logs" ? "active" : ""}`}
              data-testid="settings-tab-logs"
              onClick={() => switchSubTab("logs")}
            >
              <FileText size={13} />
              <span>运行日志</span>
            </button>
          </SlidingIndicatorTrack>
        </div>

      {loading && !settings ? (
        <div className="info-card" style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, padding: 28 }}>
          <Loader2 size={16} className="spin" />
          <span>正在加载配置...</span>
        </div>
      ) : loadError && !settings ? (
        <div className="info-card" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, padding: 20 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--danger)", fontSize: 13 }}>
            <XCircle size={16} />
            <span>{loadError}</span>
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void fetchSettings()}>
            <RefreshCw size={13} />
            <span>重试加载</span>
          </button>
        </div>
      ) : (
        <>
          {subTab === "general" && (
            <GeneralTab
              tabPanelAnimClass={tabPanelAnimClass}
              settings={settings}
              overview={overview}
              viewMode={viewMode}
              setViewMode={setViewMode}
              uiPrefs={uiPrefs}
              patchUiPrefs={patchUiPrefs}
              switchSubTab={switchSubTab}
              saving={saving}
              saveGeneralStatus={saveGeneralStatus}
              defaultProviderId={defaultProviderId}
              setDefaultProviderId={setDefaultProviderId}
              providerOptions={providerOptions}
              defaultPermissionPolicy={defaultPermissionPolicy}
              setDefaultPermissionPolicy={setDefaultPermissionPolicy}
              defaultUseWorktree={defaultUseWorktree}
              setDefaultUseWorktree={setDefaultUseWorktree}
              multiAgentApproval={multiAgentApproval}
              togglingMultiAgent={togglingMultiAgent}
              handleToggleMultiAgentApproval={handleToggleMultiAgentApproval}
              cleaningStorage={cleaningStorage}
              setCleaningStorage={setCleaningStorage}
              handleSaveGeneral={handleSaveGeneral}
              handleOpenDir={handleOpenDir}
              openWindow={openWindow}
              showToast={showToast}
            />
          )}

          {subTab === "theme" && (
            <ThemeTab
              tabPanelAnimClass={tabPanelAnimClass}
              theme={theme}
              onToggleTheme={onToggleTheme}
              uiPrefs={uiPrefs}
              patchUiPrefs={patchUiPrefs}
              customFontMode={customFontMode}
              setCustomFontMode={setCustomFontMode}
              fxPreviewOpen={fxPreviewOpen}
              setFxPreviewOpen={setFxPreviewOpen}
              fxReplayKey={fxReplayKey}
              fxInput={fxInput}
              setFxInput={setFxInput}
              fxUserText={fxUserText}
              fxAiText={fxAiText}
              fxTurning={fxTurning}
              setFxTurning={setFxTurning}
              fxStreaming={fxStreaming}
              triggerFxPreviewSend={triggerFxPreviewSend}
              replayFxShowcase={replayFxShowcase}
              savedThemes={savedThemes}
              activeCustomThemeId={activeCustomThemeId}
              setActiveCustomThemeId={setActiveCustomThemeId}
              wallpaper={wallpaper}
              setWallpaper={setWallpaper}
              wallpaperAssets={wallpaperAssets}
              newThemeName={newThemeName}
              setNewThemeName={setNewThemeName}
              newThemeDesc={newThemeDesc}
              setNewThemeDesc={setNewThemeDesc}
              savingTheme={savingTheme}
              saveThemeStatus={saveThemeStatus}
              uploadingWallpaper={uploadingWallpaper}
              wallpaperInputRef={wallpaperInputRef}
              updateWallpaperLive={updateWallpaperLive}
              handleUploadWallpaperFile={handleUploadWallpaperFile}
              handleSaveCurrentTheme={handleSaveCurrentTheme}
              handleApplySavedTheme={handleApplySavedTheme}
              handleDeleteSavedTheme={handleDeleteSavedTheme}
              showToast={showToast}
            />
          )}

          {subTab === "security" && (
            <SecurityPrivacyTab
              tabPanelAnimClass={tabPanelAnimClass}
              settings={settings}
              saving={saving}
              saveSecurityStatus={saveSecurityStatus}
              privacyEnabled={privacyEnabled}
              setPrivacyEnabled={setPrivacyEnabled}
              maxStringChars={maxStringChars}
              setMaxStringChars={setMaxStringChars}
              maxListItems={maxListItems}
              setMaxListItems={setMaxListItems}
              redactKeywordsText={redactKeywordsText}
              setRedactKeywordsText={setRedactKeywordsText}
              privacyAudit={privacyAudit}
              privacyAuditLoading={privacyAuditLoading}
              privacyAuditFilter={privacyAuditFilter}
              setPrivacyAuditFilter={setPrivacyAuditFilter}
              privacyTestText={privacyTestText}
              setPrivacyTestText={setPrivacyTestText}
              privacyTesting={privacyTesting}
              privacyTestResult={privacyTestResult}
              loadPrivacyAudit={loadPrivacyAudit}
              handleTestPrivacySample={handleTestPrivacySample}
              handleClearPrivacyAudit={handleClearPrivacyAudit}
              handleSaveSecurity={handleSaveSecurity}
              multiAgentApproval={multiAgentApproval}
              togglingMultiAgent={togglingMultiAgent}
              handleToggleMultiAgentApproval={handleToggleMultiAgentApproval}
              desktopNotifyEnabled={desktopNotifyEnabled}
              setDesktopNotifyState={setDesktopNotifyState}
              uiPrefs={uiPrefs}
              patchUiPrefs={patchUiPrefs}
              channels={channels}
              updateChannel={updateChannel}
              testingNotif={testingNotif}
              handleTestNotification={handleTestNotification}
              showToast={showToast}
            />
          )}

          {subTab === "env" && (
            <EnvRuntimeTab
              tabPanelAnimClass={tabPanelAnimClass}
              loading={loading}
              saving={saving}
              saveEnvStatus={saveEnvStatus}
              cliToolEntries={cliToolEntries}
              extraPathList={extraPathList}
              newPathInput={newPathInput}
              setNewPathInput={setNewPathInput}
              handleAddPath={handleAddPath}
              handleRemovePath={handleRemovePath}
              handleBrowsePath={handleBrowsePath}
              handleSaveEnv={handleSaveEnv}
              fetchSettings={fetchSettings}
              setActiveTab={setActiveTab}
            />
          )}

          {subTab === "logs" && (
            <div key="panel-logs" className={tabPanelAnimClass || undefined}>
              <LogsTab
                settings={settings}
                logsData={logsData}
                logsLoading={logsLoading}
                saving={saving}
                logLevel={logLevel}
                httpAccessLog={httpAccessLog}
                logMaxMb={logMaxMb}
                logBackupCount={logBackupCount}
                filterLevel={filterLevel}
                filterSource={filterSource}
                filterSearch={filterSearch}
                autoRefresh={autoRefresh}
                logEndRef={logEndRef}
                onChangeLogLevel={setLogLevel}
                onChangeHttpAccessLog={setHttpAccessLog}
                onChangeLogMaxMb={setLogMaxMb}
                onChangeLogBackupCount={setLogBackupCount}
                onChangeFilterLevel={setFilterLevel}
                onChangeFilterSource={setFilterSource}
                onChangeFilterSearch={setFilterSearch}
                onChangeAutoRefresh={setAutoRefresh}
                onSaveLoggingConfig={() => void handleSaveLoggingConfig()}
                onRefreshLogs={() => void fetchLogs(false)}
                onOpenLogsDir={() => void handleOpenDir("logs")}
                onClearLogs={() => void handleClearLogs()}
              />
            </div>
          )}
        </>
      )}
      </div>
    </div>
  );
};
