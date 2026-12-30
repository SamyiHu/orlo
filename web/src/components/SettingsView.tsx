import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Bell,
  Bot,
  FileText,
  Folder,
  FolderPlus,
  Keyboard,
  Loader2,
  Palette,
  RefreshCw,
  Search,
  Settings,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { api, type AppSettingsPayload, type LogEntry, type LogsResponse } from "../api/client";
import { isDesktopNotifyEnabled, notifyDesktop, pickNativeDirectory } from "../utils/desktopNotify";
import {
  applyActiveThemeFromBackend,
  applyThemeWallpaperToDom,
  DEFAULT_THEME_WALLPAPER,
  getActiveCustomTokens,
  getActiveThemeWallpaper,
  loadUiPrefs,
  saveUiPrefs,
  subscribeUiPrefs,
  type UiPrefs,
} from "../utils/uiPrefs";
import type {
  CustomThemeDefinition,
  PrivacyAuditResponse,
  PrivacyTestResult,
  ThemeWallpaperAsset,
  ThemeWallpaperConfig,
} from "../types";
import { ModalDialog } from "./ModalDialog";
import type { SelectOption } from "./SelectPopover";
import type { MorphButtonStatus } from "./MorphActionButton";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";
import { useI18n } from "../i18n";

interface SettingsViewProps {
  onClose?: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
}

import type { SettingsSubTab } from "../features/settings/constants";
import { GeneralTab } from "../features/settings/GeneralTab";
import { ThemeTab } from "../features/settings/ThemeTab";
import { ShortcutsTab } from "../features/settings/ShortcutsTab";
import { SecurityPrivacyTab } from "../features/settings/SecurityPrivacyTab";
import { EnvRuntimeTab } from "../features/settings/EnvRuntimeTab";
import { LogsTab } from "../features/settings/LogsTab";
import { UsageTab } from "../features/settings/UsageTab";
import { ProjectSettingsTab } from "../features/settings/ProjectSettingsTab";

const SETTINGS_SEARCH_INDEX: Array<{
  id: string;
  labelZh: string;
  labelEn: string;
  keywords: string;
  tab: SettingsSubTab;
}> = [
  { id: "language", labelZh: "界面语言（跟随系统 / 简体中文 / English）", labelEn: "Display Language (Auto / Chinese / English)", keywords: "language locale english chinese i18n 语言 英语 中文 多语言", tab: "general" },
  { id: "update", labelZh: "版本与自动更新（检查 Release 并下载安装包）", labelEn: "Software Updates (Check & Auto-Download Releases)", keywords: "update release version download upgrade github sha256 更新 版本 升级 下载 发布包 自动更新", tab: "general" },
  { id: "layout", labelZh: "工作台布局（专注编码 / 完整控制台）", labelEn: "Workspace Layout (Focus Mode / Full Console)", keywords: "layout sidebar focus full 专注 完整 侧边栏 布局", tab: "general" },
  { id: "startup", labelZh: "默认启动页与运行结果视图", labelEn: "Default Landing View & Result Mode", keywords: "startup default tab view 本地 脱敏 启动", tab: "general" },
  { id: "send", labelZh: "发送快捷键与生成中发送方式（队列等待 / 直接发送）", labelEn: "Send Shortcut & Busy Send Mode (Queue / Send Now)", keywords: "enter ctrl send queue steer 发送 换行 快捷键 队列 排队 直接 插队", tab: "general" },
  { id: "metric", labelZh: "底栏状态条、显示项与画布连线风格", labelEn: "Footer Status Bar, Visible Items & Canvas Edge Style", keywords: "token speed tps cache quota context plugin dock footer hide show bezier ortho 令牌 速度 缓存 额度 上下文 插件小窗 底栏 状态栏 隐藏 显示 贝塞尔 连线", tab: "general" },
  { id: "appearance", labelZh: "明暗模式、视觉风格、首页布局与用户消息气泡", labelEn: "Color Mode, Visual Preset, Home Layout & User Bubble", keywords: "light dark apple google soft graphite home classic antigravity codex bubble 浅色 深色 风格 首页 气泡 用户消息气泡 柔雾 琉璃 白瓷", tab: "appearance" },
  { id: "font", labelZh: "对话宽度、过程风格、字号密度与界面字体", labelEn: "Chat Width, Trace Style, UI Density & Font", keywords: "width density font trace inter noto serif mono 宽度 过程 思考 折叠 分段 聚合 字号 字体", tab: "appearance" },
  { id: "motion", labelZh: "界面微动效、节日特效与轻量性能模式", labelEn: "Micro-Animations, Seasonal Effects & Lite Mode", keywords: "motion holiday reduce lite 动效 节日 轻量 性能", tab: "appearance" },
  { id: "themes", labelZh: "我的主题库与浅/深自定义配色", labelEn: "Saved Themes Library & Custom Palettes", keywords: "theme color palette custom save 主题 配色 保存 色板", tab: "theme" },
  { id: "wallpaper", labelZh: "背景图上传、范围、模糊度与遮罩", labelEn: "Wallpaper Upload, Scope, Blur & Scrim", keywords: "wallpaper image blur scrim opacity 壁纸 背景 图片", tab: "theme" },
  { id: "shortcuts", labelZh: "全局与对话快捷键自定义", labelEn: "Keyboard Shortcuts Customization", keywords: "shortcut keybinding hotkey 快捷键 热键 键位", tab: "shortcuts" },
  { id: "notify", labelZh: "桌面通知与飞书/企微 Webhook", labelEn: "Desktop Notifications & Webhooks", keywords: "notify notification desktop webhook feishu wecom 通知 推送 弹窗", tab: "notifications" },
  { id: "defaults", labelZh: "默认 AI 引擎、权限与 Worktree", labelEn: "Default AI Engine, Permissions & Worktree", keywords: "acp engine provider permission worktree multi agent 引擎 权限 审批 分支", tab: "agent" },
  { id: "hooks", labelZh: "确定性 Hooks 护栏与黄金轨迹回归评测", labelEn: "Deterministic Hooks & Golden Trajectory Eval", keywords: "hooks pretooluse postturn premerge eval benchmark golden 评测 护栏 回归", tab: "agent" },
  { id: "usage", labelZh: "Token 用量看板、热力图、趋势折线与 API 价格折算", labelEn: "Token Usage Board, Heatmap, Trends & API Cost Equivalent", keywords: "token usage quota heatmap trend cost price api claudedesk 用量 额度 热力图 折线 折算 价格 日额度 消耗 看板 费用", tab: "usage" },
  { id: "privacy", labelZh: "隐私模式、敏感词脱敏与拦截记录", labelEn: "Privacy Gate, Redaction Rules & Audit Log", keywords: "privacy redact secret key token audit 隐私 脱敏 密钥 拦截", tab: "security" },
  { id: "cli", labelZh: "本地 CLI 工具、OS 轻沙箱与附加 PATH 目录", labelEn: "Local CLI Tools, OS Light Sandbox & Extra PATH Dirs", keywords: "cli path env node python git rust sandbox job object 环境 目录 探测 沙箱", tab: "env" },
  { id: "storage", labelZh: "性能监控、慢接口阈值与存储位置", labelEn: "Performance Monitor, Slow API Threshold & Storage", keywords: "perf hud slow api cleanup storage db path 性能 清理 路径 存储", tab: "env" },
  { id: "remote", labelZh: "手机远程签批与硬件资源锁", labelEn: "Mobile Approvals & Hardware Resource Locks", keywords: "remote mobile tailscale lan lock 远程 手机 签批 资源锁", tab: "remote" },
  { id: "logs", labelZh: "日志策略与实时结构化日志", labelEn: "Logging Policy & Live Structured Logs", keywords: "log level filter export clear 日志 级别 排查 过滤", tab: "logs" },
];

export const SettingsView: React.FC<SettingsViewProps> = ({
  onClose,
  theme,
  onToggleTheme,
}) => {
  const { t, pick } = useI18n();
  const setActiveTab = useGraphStore((s) => s.setActiveTab);
  const projects = useWorkbenchStore((s) => s.projects);
  const setAddProjectOpen = useWorkbenchStore((s) => s.setAddProjectOpen);
  const acpProviders = useRunStore((s) => s.overview?.acp_providers);
  const locksCount = useRunStore((s) => s.overview?.locks?.length ?? 0);
  const viewMode = useRunStore((s) => s.viewMode);
  const [modalProjectId, setModalProjectId] = useState<string | null>(null);
  const [settingsSearch, setSettingsSearch] = useState("");
  const setViewMode = useRunStore((s) => s.setViewMode);
  const showToast = useRunStore((s) => s.showToast);
  const openWindow = useWindowStore((s) => s.openWindow);
  const [desktopNotifyEnabled, setDesktopNotifyState] = useState<boolean>(() => isDesktopNotifyEnabled());
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(() => loadUiPrefs());
  const [cleaningStorage, setCleaningStorage] = useState(false);
  const [customFontMode, setCustomFontMode] = useState(() => Boolean(loadUiPrefs().customFont));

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

  const TAB_ORDER: SettingsSubTab[] = [
    "general",
    "appearance",
    "theme",
    "shortcuts",
    "notifications",
    "agent",
    "usage",
    "security",
    "env",
    "remote",
    "logs",
  ];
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
        setModalProjectId(null);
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
  const wallpaperDomRafRef = useRef<number | null>(null);
  const themesLoadedRef = useRef(false);

  const loadThemesLibrary = useCallback(async () => {
    try {
      const res = await api.listThemes();
      themesLoadedRef.current = true;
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
    const onUpdated = () => {
      if (themesLoadedRef.current || subTab === "theme") {
        void loadThemesLibrary();
      }
    };
    window.addEventListener("wf:theme_updated", onUpdated);
    return () => {
      window.removeEventListener("wf:theme_updated", onUpdated);
      if (wallpaperSaveTimerRef.current !== null) {
        window.clearTimeout(wallpaperSaveTimerRef.current);
      }
      if (wallpaperDomRafRef.current !== null) {
        window.cancelAnimationFrame(wallpaperDomRafRef.current);
      }
    };
  }, [loadThemesLibrary, subTab]);

  useEffect(() => {
    if (subTab === "theme" && !themesLoadedRef.current) {
      void loadThemesLibrary();
    }
  }, [subTab, loadThemesLibrary]);

  const updateWallpaperLive = (patch: Partial<ThemeWallpaperConfig>, immediate = false) => {
    const next: ThemeWallpaperConfig = { ...wallpaper, ...patch };
    setWallpaper(next);
    if (wallpaperDomRafRef.current !== null) {
      window.cancelAnimationFrame(wallpaperDomRafRef.current);
    }
    wallpaperDomRafRef.current = window.requestAnimationFrame(() => {
      wallpaperDomRafRef.current = null;
      applyThemeWallpaperToDom(next);
    });
    if (wallpaperSaveTimerRef.current !== null) {
      window.clearTimeout(wallpaperSaveTimerRef.current);
      wallpaperSaveTimerRef.current = null;
    }
    const persist = () => {
      void api
        .applyTheme({ wallpaper: next })
        .catch((err: any) => showToast(err?.message || pick("更新背景图配置失败", "Failed to update wallpaper settings"), "error"));
    };
    if (immediate) {
      persist();
    } else {
      wallpaperSaveTimerRef.current = window.setTimeout(persist, 220);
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
      showToast(
        pick("背景图已上传并实时生效（可保存到「我的主题库」随时切换）", "Wallpaper uploaded and applied (save it to My Themes anytime)"),
        "ok"
      );
    } catch (err: any) {
      showToast(
        err?.message || pick("上传背景图失败（仅支持 PNG/JPEG/WebP/GIF）", "Failed to upload wallpaper (PNG/JPEG/WebP/GIF only)"),
        "error"
      );
    } finally {
      setUploadingWallpaper(false);
    }
  };

  const handleSaveCurrentTheme = async () => {
    const cleanName = newThemeName.trim();
    if (!cleanName) {
      showToast(pick("请先输入主题名称，例如「深海护眼」或「我的壁纸主题」", "Enter a theme name first"), "error");
      return;
    }
    setSavingTheme(true);
    setSaveThemeStatus("loading");
    try {
      const res = await api.saveTheme({
        name: cleanName,
        description:
          newThemeDesc.trim() ||
          `${theme === "dark" ? pick("深色", "Dark") : pick("浅色", "Light")} · ${uiPrefs.uiStyle}${wallpaper.image_url ? pick(" · 含背景图", " · Wallpaper") : ""}`,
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
      showToast(pick(`已保存主题「${res.theme.name}」到我的主题库并立即生效`, `Saved and applied theme "${res.theme.name}"`), "ok");
    } catch (err: any) {
      setSaveThemeStatus("idle");
      showToast(err?.message || pick("保存主题失败", "Failed to save theme"), "error");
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
      showToast(pick(`已切换至主题「${t.name}」`, `Switched to theme "${t.name}"`), "ok");
    } catch (err: any) {
      showToast(err?.message || pick("应用主题失败", "Failed to apply theme"), "error");
    }
  };

  const handleDeleteSavedTheme = async (t: CustomThemeDefinition) => {
    try {
      const res = await api.deleteTheme(t.id);
      if (res?.active) {
        applyActiveThemeFromBackend(res.active);
      }
      await loadThemesLibrary();
      showToast(pick(`已删除自定义主题「${t.name}」`, `Deleted custom theme "${t.name}"`), "info");
    } catch (err: any) {
      showToast(err?.message || pick("删除主题失败", "Failed to delete theme"), "error");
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
      showToast(pick("请先输入或填入测试文本", "Enter or fill a sample text first"), "info");
      return;
    }
    setPrivacyTesting(true);
    try {
      const res = await api.testPrivacySample(sample);
      setPrivacyTestResult(res);
      await loadPrivacyAudit();
      window.dispatchEvent(new CustomEvent("wf:privacy-audit-updated"));
      if (!res.enabled) {
        showToast(pick("当前隐私模式已关闭，未执行脱敏", "Privacy Gate is currently off; no redaction applied"), "info");
      } else if (res.hit_count > 0) {
        showToast(
          pick(`已自动隐藏 ${res.hit_count} 处敏感内容并记录到下方列表`, `Redacted ${res.hit_count} sensitive match(es) and logged below`),
          "ok"
        );
      } else {
        showToast(pick("未命中任何敏感规则，原文可安全放行", "No sensitive rules matched; text is clean"), "info");
      }
    } catch (err: any) {
      showToast(err?.message || pick("测试隐私规则失败", "Failed to test privacy rules"), "error");
    } finally {
      setPrivacyTesting(false);
    }
  };

  const handleClearPrivacyAudit = async () => {
    try {
      await api.clearPrivacyAudit();
      await loadPrivacyAudit();
      window.dispatchEvent(new CustomEvent("wf:privacy-audit-updated"));
      showToast(pick("已清空隐私保护记录", "Cleared privacy audit log"), "info");
    } catch (err: any) {
      showToast(err?.message || pick("清空记录失败", "Failed to clear audit log"), "error");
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
      showToast(pick("该目录已在列表中", "Directory is already in the list"), "info");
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
      showToast(pick("请直接在输入框粘贴目录路径（桌面端支持原生浏览）", "Paste a directory path directly (native picker available on desktop)"), "info");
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
          window.setTimeout(() => reject(new Error(pick("加载设置超时（后端未响应），请重试或重启应用", "Settings request timed out — please retry or restart"))), 8000)
        ),
      ]);
      hydrateDrafts(data);
    } catch (err: any) {
      const msg = err?.message || pick("加载设置失败", "Failed to load settings");
      setLoadError(msg);
      showToast(msg, "error");
    } finally {
      setLoading(false);
    }
  }, [hydrateDrafts, pick, showToast]);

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
        if (!silent) showToast(err?.message || pick("读取日志失败", "Failed to load logs"), "error");
      } finally {
        if (!silent) setLogsLoading(false);
      }
    },
    [filterLevel, filterSource, filterSearch, pick, showToast]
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
    const list: SelectOption[] = [
      { value: "", label: pick("自动选择首个可用引擎", "Auto-select first available engine") },
    ];
    for (const p of acpProviders || []) {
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
  }, [acpProviders, pick]);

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
          ? pick(
              "已开启多 Agent 审批开关 (Beta)：子任务委派前将弹出人工确认",
              "Multi-Agent approval enabled (Beta): delegation requires confirmation"
            )
          : pick(
              "已关闭多 Agent 审批开关 (Beta)：允许主对话自动委派（仍受隐私模式与关键节点确认保护）",
              "Multi-Agent approval disabled (Beta): automatic delegation allowed (still guarded by Privacy Gate & L2 gates)"
            ),
        "ok"
      );
    } catch (err: any) {
      setMultiAgentApproval(!nextVal);
      showToast(err?.message || pick("保存多 Agent 审批开关失败", "Failed to save Multi-Agent approval toggle"), "error");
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
      showToast(pick("常规偏好已保存并生效", "General preferences saved"), "ok");
    } catch (err: any) {
      setSaveGeneralStatus("idle");
      showToast(err?.message || pick("保存失败", "Save failed"), "error");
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
      showToast(pick("隐私模式与通知配置已保存", "Privacy & notification settings saved"), "ok");
    } catch (err: any) {
      setSaveSecurityStatus("idle");
      showToast(err?.message || pick("保存失败", "Save failed"), "error");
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
      showToast(pick("环境变量配置已保存并重新探测 CLI", "Environment config saved and CLI re-probed"), "ok");
    } catch (err: any) {
      setSaveEnvStatus("idle");
      showToast(err?.message || pick("保存失败", "Save failed"), "error");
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
      showToast(pick(`日志策略已更新（当前级别 ${updated.logging.level}）`, `Logging policy updated (level: ${updated.logging.level})`), "ok");
      void fetchLogs(true);
    } catch (err: any) {
      showToast(err?.message || pick("更新日志配置失败", "Failed to update logging settings"), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTestNotification = async () => {
    setTestingNotif(true);
    try {
      await notifyDesktop(
        pick("Orlo · 通知测试", "Orlo · Test Notification"),
        pick("桌面原生通知已就绪，点击可跳转至待办审批界面。", "Desktop notifications are ready. Click to open the Inbox."),
        { force: true, navigateTo: { kind: "inbox", filter: "all" } }
      );
      await api.testNotification();
      showToast(pick("已发送桌面通知与后端测试通知", "Sent desktop and backend test notification"), "ok");
    } catch (err: any) {
      showToast(err?.message || pick("测试通知发送失败", "Failed to send test notification"), "error");
    } finally {
      setTestingNotif(false);
    }
  };

  const handleOpenDir = async (target: "data" | "logs") => {
    try {
      const res = await api.openLocalDir(target);
      showToast(pick(`已打开目录：${res.path}`, `Opened directory: ${res.path}`), "ok");
    } catch (err: any) {
      showToast(err?.message || pick("无法打开目录", "Unable to open directory"), "error");
    }
  };

  const handleClearLogs = async () => {
    try {
      await api.clearLogs();
      showToast(pick("日志已清空", "Logs cleared"), "ok");
      void fetchLogs(false);
    } catch (err: any) {
      showToast(err?.message || pick("清空日志失败", "Failed to clear logs"), "error");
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
  const activeModalProject = modalProjectId
    ? projects.find((p) => p.id === modalProjectId) || null
    : null;
  const searchNorm = settingsSearch.trim().toLowerCase();
  const matchedSearchItems = useMemo(() => {
    if (!searchNorm) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (item) =>
        item.labelZh.toLowerCase().includes(searchNorm) ||
        item.labelEn.toLowerCase().includes(searchNorm) ||
        item.keywords.toLowerCase().includes(searchNorm)
    );
  }, [searchNorm]);
  const matchedProjects = useMemo(() => {
    if (!searchNorm) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(searchNorm) ||
        p.path.toLowerCase().includes(searchNorm)
    );
  }, [projects, searchNorm]);

  const handleSelectSection = (next: SettingsSubTab) => {
    setModalProjectId(null);
    switchSubTab(next);
  };

  const renderTabBody = () => {
    if (modalProjectId) {
      return (
        <ProjectSettingsTab
          projectId={modalProjectId}
          onDeleted={() => setModalProjectId(null)}
        />
      );
    }
    if (loading && !settings) {
      return (
        <div className="info-card" style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, padding: 28 }}>
          <Loader2 size={16} className="spin" />
          <span>{t("common.loading")}</span>
        </div>
      );
    }
    if (loadError && !settings) {
      return (
        <div className="info-card" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, padding: 20 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--danger)", fontSize: 13 }}>
            <XCircle size={16} />
            <span>{loadError}</span>
          </div>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void fetchSettings()}>
            <RefreshCw size={13} />
            <span>{t("common.retry")}</span>
          </button>
        </div>
      );
    }
    return (
      <>
        {(subTab === "general" || subTab === "agent") && (
          <GeneralTab
            section={subTab}
            tabPanelAnimClass={tabPanelAnimClass}
            settings={settings}
            overview={null}
            viewMode={viewMode}
            setViewMode={setViewMode}
            uiPrefs={uiPrefs}
            patchUiPrefs={patchUiPrefs}
            switchSubTab={handleSelectSection}
            setActiveTab={setActiveTab}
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
            handleSaveGeneral={handleSaveGeneral}
            showToast={showToast}
          />
        )}

        {(subTab === "appearance" || subTab === "theme") && (
          <ThemeTab
            section={subTab}
            tabPanelAnimClass={tabPanelAnimClass}
            theme={theme}
            onToggleTheme={onToggleTheme}
            uiPrefs={uiPrefs}
            patchUiPrefs={patchUiPrefs}
            customFontMode={customFontMode}
            setCustomFontMode={setCustomFontMode}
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

        {subTab === "shortcuts" && (
          <ShortcutsTab
            tabPanelAnimClass={tabPanelAnimClass}
            uiPrefs={uiPrefs}
            patchUiPrefs={patchUiPrefs}
            showToast={showToast}
          />
        )}

        {subTab === "usage" && (
          <UsageTab
            tabPanelAnimClass={tabPanelAnimClass}
            uiPrefs={uiPrefs}
            patchUiPrefs={patchUiPrefs}
            showToast={showToast}
          />
        )}

        {(subTab === "security" || subTab === "notifications") && (
          <SecurityPrivacyTab
            section={subTab === "notifications" ? "notifications" : "privacy"}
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

        {(subTab === "env" || subTab === "remote") && (
          <EnvRuntimeTab
            section={subTab}
            tabPanelAnimClass={tabPanelAnimClass}
            settings={settings}
            uiPrefs={uiPrefs}
            patchUiPrefs={patchUiPrefs}
            loading={loading}
            saving={saving}
            saveEnvStatus={saveEnvStatus}
            cliToolEntries={cliToolEntries}
            extraPathList={extraPathList}
            newPathInput={newPathInput}
            setNewPathInput={setNewPathInput}
            cleaningStorage={cleaningStorage}
            setCleaningStorage={setCleaningStorage}
            handleAddPath={handleAddPath}
            handleRemovePath={handleRemovePath}
            handleBrowsePath={handleBrowsePath}
            handleSaveEnv={handleSaveEnv}
            handleOpenDir={handleOpenDir}
            openWindow={openWindow}
            fetchSettings={fetchSettings}
            showToast={showToast}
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
    );
  };

  const activeTitle = t(`settings.tab.${subTab}` as any);
  const activeSubtitle = t(`settings.tab.${subTab}.sub` as any);
  return (
    <ModalDialog
      open
      onClose={() => onClose?.()}
      className="ade-settings-modal-dialog"
      ariaLabel={t("nav.settingsAndLogs")}
      testId="settings-modal-dialog"
    >
      <div className="ade-settings-modal-shell">
        <aside className="ade-settings-modal-rail" aria-label={t("settings.title")}>
          <div className="ade-settings-modal-search">
            <Search size={13} className="ade-settings-modal-search-ico" />
            <input
              type="text"
              value={settingsSearch}
              data-testid="settings-search-input"
              placeholder={t("settings.searchPlaceholder")}
              onChange={(e) => setSettingsSearch(e.target.value)}
            />
            {settingsSearch && (
              <button
                type="button"
                className="ade-settings-modal-search-clear"
                aria-label={t("common.clear")}
                onClick={() => setSettingsSearch("")}
              >
                <X size={11} />
              </button>
            )}
          </div>

          <nav className="ade-settings-modal-nav">
            {searchNorm ? (
              <div className="ade-settings-modal-group">
                <div className="ade-settings-modal-group-label">{pick("匹配项", "Matches")}</div>
                {matchedSearchItems.length === 0 && matchedProjects.length === 0 ? (
                  <div className="ade-settings-modal-empty">{t("settings.searchNoMatch")}</div>
                ) : (
                  <>
                    {matchedSearchItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`ade-settings-modal-item ${!modalProjectId && subTab === item.tab ? "active" : ""}`}
                        onClick={() => {
                          handleSelectSection(item.tab);
                          setSettingsSearch("");
                        }}
                      >
                        <span className="ade-settings-modal-item-text">{pick(item.labelZh, item.labelEn)}</span>
                      </button>
                    ))}
                    {matchedProjects.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`ade-settings-modal-item ${modalProjectId === p.id ? "active" : ""}`}
                        onClick={() => {
                          setModalProjectId(p.id);
                          setSettingsSearch("");
                        }}
                      >
                        <Folder size={13.5} />
                        <span className="ade-settings-modal-item-text">{p.name}</span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            ) : (
              <>
                <div className="ade-settings-modal-group">
                  <div className="ade-settings-modal-group-label">{t("settings.groupPrefs")}</div>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "general" ? "active" : ""}`}
                    data-testid="settings-tab-general"
                    onClick={() => handleSelectSection("general")}
                  >
                    <Settings size={14} />
                    <span>{t("settings.tab.general")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "appearance" ? "active" : ""}`}
                    data-testid="settings-tab-appearance"
                    onClick={() => handleSelectSection("appearance")}
                  >
                    <SlidersHorizontal size={14} />
                    <span>{t("settings.tab.appearance")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "theme" ? "active" : ""}`}
                    data-testid="settings-tab-theme"
                    onClick={() => handleSelectSection("theme")}
                  >
                    <Palette size={14} />
                    <span>{t("settings.tab.theme")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "shortcuts" ? "active" : ""}`}
                    data-testid="settings-tab-shortcuts"
                    onClick={() => handleSelectSection("shortcuts")}
                  >
                    <Keyboard size={14} />
                    <span>{t("settings.tab.shortcuts")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "notifications" ? "active" : ""}`}
                    data-testid="settings-tab-notifications"
                    onClick={() => handleSelectSection("notifications")}
                  >
                    <Bell size={14} />
                    <span>{t("settings.tab.notifications")}</span>
                  </button>
                </div>

                <div className="ade-settings-modal-group">
                  <div className="ade-settings-modal-group-label">{t("settings.groupAgent")}</div>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "agent" ? "active" : ""}`}
                    data-testid="settings-tab-agent"
                    onClick={() => handleSelectSection("agent")}
                  >
                    <Bot size={14} />
                    <span>{t("settings.tab.agent")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "usage" ? "active" : ""}`}
                    data-testid="settings-tab-usage"
                    onClick={() => handleSelectSection("usage")}
                  >
                    <BarChart3 size={14} />
                    <span>{t("settings.tab.usage")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "security" ? "active" : ""}`}
                    data-testid="settings-tab-security"
                    onClick={() => handleSelectSection("security")}
                  >
                    <Shield size={14} />
                    <span>{t("settings.tab.security")}</span>
                  </button>
                </div>

                <div className="ade-settings-modal-group">
                  <div className="ade-settings-modal-group-label">{t("settings.groupSystem")}</div>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "env" ? "active" : ""}`}
                    data-testid="settings-tab-env"
                    onClick={() => handleSelectSection("env")}
                  >
                    <Terminal size={14} />
                    <span>{t("settings.tab.env")}</span>
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "remote" ? "active" : ""}`}
                    data-testid="settings-tab-remote"
                    onClick={() => handleSelectSection("remote")}
                  >
                    <Smartphone size={14} />
                    <span>{t("settings.tab.remote")}</span>
                    {locksCount > 0 && (
                      <span className="ade-nav-count mono">{locksCount}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`ade-settings-modal-item ${!modalProjectId && subTab === "logs" ? "active" : ""}`}
                    data-testid="settings-tab-logs"
                    onClick={() => handleSelectSection("logs")}
                  >
                    <FileText size={14} />
                    <span>{t("settings.tab.logs")}</span>
                  </button>
                </div>

                <div className="ade-settings-modal-group">
                  <div className="ade-settings-modal-group-head">
                    <span className="ade-settings-modal-group-label">{t("settings.groupProjects")}</span>
                    <button
                      type="button"
                      className="ade-settings-modal-add-proj"
                      title={t("settings.addProjectTip")}
                      onClick={() => {
                        onClose?.();
                        setAddProjectOpen(true);
                      }}
                    >
                      <FolderPlus size={12.5} />
                    </button>
                  </div>
                  {projects.length === 0 ? (
                    <div className="ade-settings-modal-empty">{t("settings.noProjects")}</div>
                  ) : (
                    projects.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`ade-settings-modal-item ${modalProjectId === p.id ? "active" : ""}`}
                        title={p.path}
                        onClick={() => setModalProjectId(p.id)}
                      >
                        <Folder size={13.5} />
                        <span className="ade-settings-modal-item-text">{p.name}</span>
                      </button>
                    ))
                  )}
                </div>
              </>
            )}
          </nav>
        </aside>

        <div className="ade-settings-modal-main">
          <div className="ade-settings-modal-head">
            <div className="ade-settings-modal-head-text">
              <h2>{activeModalProject ? t("settings.groupProjects") : activeTitle}</h2>
              <p>
                {activeModalProject
                  ? pick(
                      "独立管理该项目的源目录、规则、技能、MCP 服务与插件",
                      "Manage folders, rules, skills, MCP servers, and plugins for this project"
                    )
                  : activeSubtitle}
              </p>
            </div>
            <button
              type="button"
              className="ade-icon-btn sm ade-settings-modal-close"
              data-testid="settings-modal-close-btn"
              aria-label={t("common.close")}
              title={`${t("common.close")} (Esc)`}
              onClick={() => onClose?.()}
            >
              <X size={16} />
            </button>
          </div>

          <div className="ade-settings-modal-body">
            {renderTabBody()}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};
