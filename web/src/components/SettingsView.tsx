import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Loader2,
  Moon,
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
import { api, type AppSettingsPayload, type LogEntry, type LogsResponse } from "../api/client";
import { isDesktopNotifyEnabled, notifyDesktop, pickNativeDirectory, setDesktopNotifyEnabled } from "../utils/desktopNotify";
import { invokeRustStorageCleanup } from "../utils/rustBridge";
import { DEFAULT_CUSTOM_COLORS, loadUiPrefs, saveUiPrefs, type ThemeColorPalette, type UiPrefs } from "../utils/uiPrefs";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { useWindowStore } from "../stores/windowStore";

interface SettingsViewProps {
  theme: "dark" | "light";
  onToggleTheme: () => void;
}

import {
  PERMISSION_OPTIONS,
  type SettingsSubTab,
} from "../features/settings/constants";
import { LogsTab } from "../features/settings/LogsTab";

export const SettingsView: React.FC<SettingsViewProps> = ({ theme, onToggleTheme }) => {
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
  };

  const setPreferredProviderId = useWorkbenchStore((s) => s.setPreferredProviderId);
  const setPreferredPermissionPolicy = useWorkbenchStore((s) => s.setPreferredPermissionPolicy);
  const setUseWorktreeForNew = useWorkbenchStore((s) => s.setUseWorktreeForNew);

  const [subTab, setSubTab] = useState<SettingsSubTab>("general");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [settings, setSettings] = useState<AppSettingsPayload | null>(null);

  // General draft
  const [defaultProviderId, setDefaultProviderId] = useState("");
  const [defaultPermissionPolicy, setDefaultPermissionPolicy] = useState<"auto_safe_all" | "auto_wf_read" | "ask_all">("auto_safe_all");
  const [defaultUseWorktree, setDefaultUseWorktree] = useState(false);

  // Privacy draft
  const [privacyEnabled, setPrivacyEnabled] = useState(true);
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

  const handleSaveGeneral = async () => {
    setSaving(true);
    try {
      const updated = await api.updateSettings({
        general: {
          default_provider_id: defaultProviderId,
          default_permission_policy: defaultPermissionPolicy,
          default_use_worktree: defaultUseWorktree,
        },
      });
      hydrateDrafts(updated);
      setPreferredProviderId(defaultProviderId);
      setPreferredPermissionPolicy(defaultPermissionPolicy);
      setUseWorktreeForNew(defaultUseWorktree);
      showToast("常规偏好已保存并生效", "ok");
    } catch (err: any) {
      showToast(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSecurity = async () => {
    setSaving(true);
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
      showToast("隐私门禁与通知配置已保存", "ok");
    } catch (err: any) {
      showToast(err?.message || "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEnv = async () => {
    setSaving(true);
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
      showToast("环境变量配置已保存并重新探测 CLI", "ok");
    } catch (err: any) {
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
        "桌面原生通知已就绪，任务完成与 L2 审批请求将实时提醒。"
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
              引擎默认偏好、隐私脱敏门禁、通知渠道、CLI 环境与本地轮转日志
            </p>
          </div>

          <div className="ade-pill-tabs">
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "general" ? "active" : ""}`}
              onClick={() => setSubTab("general")}
            >
              <Settings size={13} />
              <span>常规偏好</span>
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "security" ? "active" : ""}`}
              onClick={() => setSubTab("security")}
            >
              <Shield size={13} />
              <span>隐私与通知</span>
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "env" ? "active" : ""}`}
              onClick={() => setSubTab("env")}
            >
              <Terminal size={13} />
              <span>环境与 CLI</span>
            </button>
            <button
              type="button"
              className={`ade-pill-tab ${subTab === "logs" ? "active" : ""}`}
              onClick={() => setSubTab("logs")}
            >
              <FileText size={13} />
              <span>运行日志</span>
            </button>
          </div>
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
            <div className="ade-settings-grid">
              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>界面与视图</h3>
                    <p>即时切换主题外观与数据脱敏视图模式</p>
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>外观主题</strong>
                    <span>深色与浅色双主题切换，本地浏览器自动记忆</span>
                  </div>
                  <div className="ag-seg-pill" role="radiogroup" aria-label="外观主题">
                    <button
                      type="button"
                      className={`ag-seg-opt ${theme === "light" ? "active" : ""}`}
                      title="浅色模式"
                      onClick={() => theme !== "light" && onToggleTheme()}
                    >
                      <Sun size={14} />
                      <span>浅色</span>
                    </button>
                    <button
                      type="button"
                      className={`ag-seg-opt ${theme === "dark" ? "active" : ""}`}
                      title="深色模式"
                      onClick={() => theme !== "dark" && onToggleTheme()}
                    >
                      <Moon size={14} />
                      <span>深色</span>
                    </button>
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>视觉风格</strong>
                    <span>
                      {uiPrefs.uiStyle === "google"
                        ? "Google M3 · 胶囊按钮、蓝调色调填充、24px 容器与开阔排版"
                        : uiPrefs.uiStyle === "soft"
                          ? "暖灰柔光 · 大圆角同心曲线、暖米灰底色与弥散阴影"
                          : uiPrefs.uiStyle === "graphite"
                            ? "极简工程师 · 紧凑利落方角、高对比细描边与密集信息排版"
                            : "Apple HIG · macOS 同心圆角、纯净分层、系统蓝与克制控件"}
                    </span>
                  </div>
                  <div className="ag-seg-pill" role="radiogroup" aria-label="视觉风格">
                    {( [
                      { id: "apple", label: "Apple HIG" },
                      { id: "google", label: "Google M3" },
                      { id: "soft", label: "暖灰柔光" },
                      { id: "graphite", label: "极简工程师" },
                    ] as const ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`ag-seg-opt ${(uiPrefs.uiStyle || "apple") === item.id ? "active" : ""}`}
                        onClick={() => patchUiPrefs({ uiStyle: item.id })}
                      >
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>运行结果视图</strong>
                    <span>脱敏 AI 视图会按隐私门禁规则遮罩敏感字段与长文本</span>
                  </div>
                  <div className="ag-seg-pill" role="radiogroup" aria-label="运行结果视图">
                    <button
                      type="button"
                      className={`ag-seg-opt ${viewMode === "local" ? "active" : ""}`}
                      onClick={() => setViewMode("local")}
                    >
                      <span>本地视图</span>
                    </button>
                    <button
                      type="button"
                      className={`ag-seg-opt ${viewMode === "ai" ? "active" : ""}`}
                      onClick={() => setViewMode("ai")}
                    >
                      <span>AI 脱敏</span>
                    </button>
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>默认启动页</strong>
                    <span>启动 Orlo 后默认进入的工作视图</span>
                  </div>
                  <div className="ag-seg-pill" role="radiogroup" aria-label="默认启动页">
                    {( [
                      { id: "daily", label: "日常会话" },
                      { id: "inbox", label: "待办审批" },
                      { id: "studio", label: "工作流" },
                      { id: "bots", label: "自动化" },
                    ] as const ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`ag-seg-opt ${uiPrefs.defaultTab === item.id ? "active" : ""}`}
                        onClick={() => patchUiPrefs({ defaultTab: item.id })}
                      >
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>界面字号密度</strong>
                    <span>按屏幕尺寸调节整体信息密度</span>
                  </div>
                  <div className="ag-seg-pill" role="radiogroup" aria-label="界面字号密度">
                    {( [
                      { id: "compact", label: "紧凑" },
                      { id: "default", label: "标准" },
                      { id: "comfortable", label: "舒适" },
                    ] as const ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`ag-seg-opt ${uiPrefs.uiDensity === item.id ? "active" : ""}`}
                        onClick={() => patchUiPrefs({ uiDensity: item.id })}
                      >
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>界面字体</strong>
                    <span>切换全局正文与标题字体，支持下拉预设或自定义本机已安装字体</span>
                  </div>
                  <div className="ade-font-controls">
                    <SelectPopover
                      value={customFontMode || uiPrefs.customFont ? "custom" : uiPrefs.uiFont}
                      options={[
                        { value: "theme", label: "跟随主题", subtitle: "使用当前视觉预设默认字体" },
                        { value: "inter", label: "苹方 · Inter", subtitle: "现代无衬线，中英混排均衡" },
                        { value: "noto", label: "思源 · 雅黑", subtitle: "Windows 清晰屏显字体" },
                        { value: "harmony", label: "鸿蒙 · MiSans", subtitle: "柔和轻量中文阅读体验" },
                        { value: "serif", label: "衬线体", subtitle: "适合长文与报告精读" },
                        { value: "mono", label: "等宽极客", subtitle: "代码与日志对齐风格" },
                        { value: "custom", label: "自定义本机字体…", subtitle: "手动输入本机已安装字体名" },
                      ]}
                      onChange={(val) => {
                        if (val === "custom") {
                          setCustomFontMode(true);
                        } else {
                          setCustomFontMode(false);
                          patchUiPrefs({ uiFont: val as UiPrefs["uiFont"], customFont: "" });
                        }
                      }}
                      size="sm"
                      minMenuWidth={220}
                      style={{ minWidth: 180 }}
                    />
                    {(customFontMode || Boolean(uiPrefs.customFont)) && (
                      <div className="ade-font-custom-row">
                        <input
                          className="input"
                          autoFocus
                          value={uiPrefs.customFont || ""}
                          onChange={(e) => patchUiPrefs({ customFont: e.target.value })}
                          placeholder="输入本机字体名，如 LXGW WenKai"
                        />
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => {
                            setCustomFontMode(false);
                            patchUiPrefs({ customFont: "" });
                          }}
                        >
                          清除
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>发送快捷键习惯</strong>
                    <span>控制日常对话输入框提交消息的组合键</span>
                  </div>
                  <div className="ag-seg-pill" role="radiogroup" aria-label="发送快捷键">
                    <button
                      type="button"
                      className={`ag-seg-opt ${uiPrefs.sendShortcut === "enter" ? "active" : ""}`}
                      onClick={() => patchUiPrefs({ sendShortcut: "enter" })}
                    >
                      <span>Enter 发送</span>
                    </button>
                    <button
                      type="button"
                      className={`ag-seg-opt ${uiPrefs.sendShortcut === "ctrl_enter" ? "active" : ""}`}
                      onClick={() => patchUiPrefs({ sendShortcut: "ctrl_enter" })}
                    >
                      <span>Ctrl+Enter 发送</span>
                    </button>
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>对话精致微动效</strong>
                    <span>
                      开启消息轻浮入场、思考扫光、流式呼吸光标、输入框运行流光与欢迎页微氛围光
                      {uiPrefs.reduceMotion ? "（轻量性能模式下自动暂停）" : ""}
                    </span>
                  </div>
                  <label className="ade-switch">
                    <input
                      type="checkbox"
                      checked={uiPrefs.chatEffects}
                      onChange={(e) => {
                        patchUiPrefs({ chatEffects: e.target.checked });
                        showToast(e.target.checked ? "已开启对话精致微动效" : "已关闭对话微动效", "info");
                      }}
                    />
                    <span>{uiPrefs.chatEffects ? (uiPrefs.reduceMotion ? "已暂停" : "已开启") : "已关闭"}</span>
                  </label>
                </div>

                {/* Collapsible Interactive Live Chat Effects Preview */}
                <div
                  className={`ade-fx-preview ${uiPrefs.chatEffects && !uiPrefs.reduceMotion ? "is-on" : "is-off"} ${fxPreviewOpen ? "is-open" : "is-collapsed"}`}
                >
                  <div
                    className="ade-fx-preview-head"
                    role="button"
                    tabIndex={0}
                    aria-expanded={fxPreviewOpen}
                    onClick={() => setFxPreviewOpen((v) => !v)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setFxPreviewOpen((v) => !v);
                      }
                    }}
                  >
                    <span className="ade-fx-preview-title">
                      实时特效预览 · {uiPrefs.chatEffects && !uiPrefs.reduceMotion ? "动效运行中" : "已静默关闭"}
                    </span>
                    <div className="ade-fx-preview-head-actions" onClick={(e) => e.stopPropagation()}>
                      {fxPreviewOpen && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={replayFxShowcase}
                          title="重置为持续演示态并重播入场动画"
                        >
                          <RefreshCw size={11} />
                          <span>重播演示</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => setFxPreviewOpen((v) => !v)}
                      >
                        <span>{fxPreviewOpen ? "收起" : "展开试玩"}</span>
                        {fxPreviewOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </button>
                    </div>
                  </div>

                  {fxPreviewOpen && (
                    <div className="ade-fx-preview-stage">
                      <div className="ade-fx-preview-feed" key={fxReplayKey}>
                        <div className="ade-fx-preview-user ade-msg-user">
                          <span className="ade-fx-bubble">{fxUserText}</span>
                        </div>
                        <div className={`trace-group ${fxTurning ? "live" : ""} ade-fx-preview-trace`}>
                          <span className="trace-group-title">
                            {fxTurning ? "dsh-acp 深度思考中…" : "dsh-acp 已完成思考"}
                          </span>
                        </div>
                        <div className={`ade-msg-ai ${fxStreaming ? "is-streaming" : ""} ade-fx-preview-ai`}>
                          <div className="ade-msg-ai-body">
                            <p>{fxAiText || "…"}</p>
                          </div>
                        </div>
                      </div>

                      <div className={`composer-card ade-fx-preview-composer ${fxTurning ? "is-turning" : ""}`}>
                        <textarea
                          className="composer-textarea ade-fx-preview-input"
                          rows={1}
                          placeholder="输入任意文字按 Enter 发送，试玩入场、流式光标与整圈流光…"
                          value={fxInput}
                          onChange={(e) => setFxInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              triggerFxPreviewSend();
                            }
                          }}
                        />
                        <div className="ade-fx-preview-composer-foot">
                          <button
                            type="button"
                            className={`ade-fx-ring-chip ${fxTurning ? "is-active" : ""}`}
                            onClick={() => setFxTurning((v) => !v)}
                            title="手动切换整圈绕边流光运行态"
                          >
                            <span className="ade-fx-ring-dot" />
                            <span>{fxTurning ? "绕边流光：运行中" : "绕边流光：待机"}</span>
                          </button>
                          <button
                            type="button"
                            className="composer-send-btn ade-fx-preview-send"
                            disabled={!fxInput.trim()}
                            onClick={triggerFxPreviewSend}
                            title="发送测试消息"
                          >
                            <ArrowUp size={14} />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>轻量性能模式</strong>
                    <span>关闭毛玻璃模糊与过渡动画，降低 GPU 合成开销</span>
                  </div>
                  <label className="ade-switch">
                    <input
                      type="checkbox"
                      checked={uiPrefs.reduceMotion}
                      onChange={(e) => {
                        patchUiPrefs({ reduceMotion: e.target.checked });
                        showToast(e.target.checked ? "已开启轻量性能模式" : "已恢复完整动效", "info");
                      }}
                    />
                    <span>{uiPrefs.reduceMotion ? "已开启" : "已关闭"}</span>
                  </label>
                </div>
              </section>

              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>自定义主题配色</h3>
                    <p>分别微调浅色与深色模式的背景色、前景色与强调色，修改后即时生效</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => {
                      patchUiPrefs({
                        customColors: {
                          light: { ...DEFAULT_CUSTOM_COLORS.light },
                          dark: { ...DEFAULT_CUSTOM_COLORS.dark },
                        },
                      });
                      showToast("已恢复预设默认配色", "ok");
                    }}
                  >
                    <RefreshCw size={12} />
                    <span>恢复默认</span>
                  </button>
                </div>

                {([
                  {
                    mode: "light" as const,
                    title: "浅色主题 (Light Theme)",
                    defaults: { background: "#FFFFFF", foreground: "#1D1D1F", accent: "#2F75C3" },
                  },
                  {
                    mode: "dark" as const,
                    title: "深色主题 (Dark Theme)",
                    defaults: { background: "#1E1E22", foreground: "#F5F5F7", accent: "#4C8DE0" },
                  },
                ]).map((group) => {
                  const pal = uiPrefs.customColors?.[group.mode] || DEFAULT_CUSTOM_COLORS[group.mode];
                  const updateColor = (field: keyof ThemeColorPalette, rawVal: string) => {
                    const cleaned = rawVal.trim();
                    patchUiPrefs({
                      customColors: {
                        ...uiPrefs.customColors,
                        [group.mode]: {
                          ...pal,
                          [field]: cleaned,
                        },
                      },
                    });
                  };
                  return (
                    <div key={group.mode} className="ade-theme-palette-group">
                      <div className="ade-theme-palette-title">
                        <span>{group.title}</span>
                        {theme === group.mode && <span className="badge badge-accent">当前生效</span>}
                      </div>
                      <div className="ade-theme-palette-card">
                        {([
                          { key: "background" as const, label: "背景色 (Background)", fallback: group.defaults.background },
                          { key: "foreground" as const, label: "前景色 (Foreground)", fallback: group.defaults.foreground },
                          { key: "accent" as const, label: "强调色 (Accent)", fallback: group.defaults.accent },
                        ]).map((row) => {
                          const val = pal[row.key] || "";
                          const swatchHex = /^#[0-9a-fA-F]{6}$/.test(val) ? val : row.fallback;
                          return (
                            <div key={row.key} className="ade-theme-palette-row">
                              <span className="ade-theme-palette-label">{row.label}</span>
                              <label className="ade-color-pill">
                                <input
                                  type="color"
                                  className="ade-color-swatch-input"
                                  value={swatchHex}
                                  onChange={(e) => updateColor(row.key, e.target.value.toUpperCase())}
                                />
                                <span className="ade-color-swatch" style={{ background: swatchHex }} />
                                <input
                                  type="text"
                                  className="ade-color-hex mono"
                                  maxLength={7}
                                  placeholder={row.fallback}
                                  value={val ? val.toUpperCase() : row.fallback}
                                  onChange={(e) => {
                                    const next = e.target.value.startsWith("#") ? e.target.value : `#${e.target.value}`;
                                    updateColor(row.key, next);
                                  }}
                                />
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </section>

              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>日常会话默认偏好</h3>
                    <p>新建对话线程时默认选中的 ACP 引擎、权限策略与隔离模式</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={saving}
                    onClick={() => void handleSaveGeneral()}
                  >
                    {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                    <span>保存偏好</span>
                  </button>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>默认 ACP 引擎</strong>
                    <span>启动新会话时优先连接的本地 Agent CLI</span>
                  </div>
                  <div style={{ width: 220, flexShrink: 0 }}>
                    <SelectPopover
                      value={defaultProviderId}
                      options={providerOptions}
                      onChange={(val) => setDefaultProviderId(val)}
                      size="md"
                    />
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>默认权限策略</strong>
                    <span>决定 Agent 调用本地读写与命令工具时的审批粒度</span>
                  </div>
                  <div style={{ width: 220, flexShrink: 0 }}>
                    <SelectPopover
                      value={defaultPermissionPolicy}
                      options={PERMISSION_OPTIONS}
                      onChange={(val) => setDefaultPermissionPolicy(val as any)}
                      size="md"
                    />
                  </div>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>默认启用 Git Worktree 隔离</strong>
                    <span>新建会话时自动勾选独立 Worktree 分支，避免直接污染主工作区</span>
                  </div>
                  <label className="ade-switch">
                    <input
                      type="checkbox"
                      checked={defaultUseWorktree}
                      onChange={(e) => setDefaultUseWorktree(e.target.checked)}
                    />
                    <span>{defaultUseWorktree ? "已开启" : "已关闭"}</span>
                  </label>
                </div>
              </section>

              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>性能调试与存储治理</h3>
                    <p>实时监测启动耗时、慢接口、内存占用与清理过期本地产物</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    onClick={() =>
                      openWindow({
                        id: "perf-hud",
                        kind: "perf",
                        title: "性能调试面板 (Ctrl+Shift+P)",
                        runId: "",
                        w: 620,
                        h: 470,
                      })
                    }
                  >
                    <Activity size={12} />
                    <span>打开性能面板</span>
                  </button>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>慢接口告警阈值 (ms)</strong>
                    <span>在性能调试面板中标红超过此耗时的 /api/* 请求（默认 200ms）</span>
                  </div>
                  <input
                    type="number"
                    className="input mono"
                    style={{ width: 110 }}
                    min={50}
                    max={5000}
                    step={50}
                    value={uiPrefs.slowApiThresholdMs}
                    onChange={(e) => patchUiPrefs({ slowApiThresholdMs: Math.max(50, Number(e.target.value) || 200) })}
                  />
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>清理过期运行产物与旧日志备份</strong>
                    <span>删除 14 天前的历史运行目录及轮转日志备份，不影响活跃会话与记忆库</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    disabled={cleaningStorage}
                    onClick={async () => {
                      setCleaningStorage(true);
                      try {
                        const nativeRes = await invokeRustStorageCleanup(14);
                        const res = nativeRes ?? (await api.cleanupStorage(14));
                        const mb = (res.freed_bytes / (1024 * 1024)).toFixed(2);
                        const via = nativeRes ? "（Rust 原生）" : "";
                        showToast(`已清理 ${res.removed_items} 项历史产物，释放 ${mb} MB${via}`, "ok");
                      } catch (err: any) {
                        showToast(err?.message || "清理失败", "error");
                      } finally {
                        setCleaningStorage(false);
                      }
                    }}
                  >
                    {cleaningStorage ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
                    <span>一键清理</span>
                  </button>
                </div>
              </section>

              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>运行时路径与存储位置</h3>
                    <p>本地数据目录、SQLite 状态库与结构化日志文件位置</p>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={() => void handleOpenDir("data")}
                    >
                      <FolderOpen size={12} />
                      <span>打开数据目录</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={() => void handleOpenDir("logs")}
                    >
                      <FileText size={12} />
                      <span>打开日志目录</span>
                    </button>
                  </div>
                </div>

                <div className="ade-kv-list">
                  <div className="ade-kv-row">
                    <span className="ade-kv-key">数据目录</span>
                    <code className="ade-kv-val mono">{settings?.runtime.data_dir || settings?.runtime.root_dir || "-"}</code>
                  </div>
                  <div className="ade-kv-row">
                    <span className="ade-kv-key">状态数据库</span>
                    <code className="ade-kv-val mono">{settings?.runtime.db_path || "-"}</code>
                  </div>
                  <div className="ade-kv-row">
                    <span className="ade-kv-key">日志目录</span>
                    <code className="ade-kv-val mono">{settings?.runtime.log_dir || "-"}</code>
                  </div>
                  <div className="ade-kv-row">
                    <span className="ade-kv-key">后端引擎运行时</span>
                    <code className="ade-kv-val mono">{settings?.runtime.python_bin || "-"}</code>
                  </div>
                </div>
              </section>
            </div>
          )}

          {subTab === "security" && (
            <div className="ade-settings-grid">
              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>隐私脱敏门禁（Privacy Gate）</h3>
                    <p>控制发往 AI 视图与外部模型前的敏感词脱敏和文本截断阈值</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={saving}
                    onClick={() => void handleSaveSecurity()}
                  >
                    {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                    <span>保存配置</span>
                  </button>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>启用隐私门禁</strong>
                    <span>开启后自动屏蔽密钥、令牌及自定义敏感关键词</span>
                  </div>
                  <label className="ade-switch">
                    <input
                      type="checkbox"
                      checked={privacyEnabled}
                      onChange={(e) => setPrivacyEnabled(e.target.checked)}
                    />
                    <span>{privacyEnabled ? "已开启" : "已关闭"}</span>
                  </label>
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>单字段最大字符数</strong>
                    <span>超过该长度的字段在 AI 视图中将被截断（100 ~ 20000）</span>
                  </div>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 120 }}
                    min={100}
                    max={20000}
                    value={maxStringChars}
                    onChange={(e) => setMaxStringChars(Number(e.target.value))}
                  />
                </div>

                <div className="ade-settings-row">
                  <div className="ade-settings-label">
                    <strong>列表最大条目数</strong>
                    <span>数组字段返回给 AI 视图的最大项数（5 ~ 500）</span>
                  </div>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 120 }}
                    min={5}
                    max={500}
                    value={maxListItems}
                    onChange={(e) => setMaxListItems(Number(e.target.value))}
                  />
                </div>

                <div className="ade-settings-col">
                  <div className="ade-settings-label">
                    <strong>自定义敏感关键词（逗号分隔）</strong>
                    <span>字段名或内容命中这些词时自动替换为脱敏占位符</span>
                  </div>
                  <textarea
                    className="input mono"
                    rows={3}
                    value={redactKeywordsText}
                    onChange={(e) => setRedactKeywordsText(e.target.value)}
                    placeholder="password, secret, token, api_key, cookie..."
                  />
                </div>
              </section>

              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3 style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <Bell size={14} />
                      <span>通知推送渠道</span>
                    </h3>
                    <p>配置 L2 审批提醒与自动化 Bot 告警的本地日志或企业微信/飞书 Webhook</p>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      disabled={testingNotif}
                      onClick={() => void handleTestNotification()}
                    >
                      {testingNotif ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
                      <span>发送测试通知</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={saving}
                      onClick={() => void handleSaveSecurity()}
                    >
                      <Save size={12} />
                      <span>保存</span>
                    </button>
                  </div>
                </div>

                <div className="ade-notif-list">
                  <div className="ade-notif-item">
                    <div className="ade-notif-top">
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <strong>Windows 原生系统通知</strong>
                          <span className="badge mono">desktop</span>
                        </div>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          后台任务完成、L2 审批挂起或异常时通过 Windows 通知中心弹窗提醒
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={async () => {
                            const ok = await notifyDesktop(
                              "Orlo · 系统通知测试",
                              "Windows 原生通知已就绪，后台任务完成或等待审批时会在此提醒。",
                              { force: true }
                            );
                            showToast(
                              ok ? "已发送 Windows 原生测试通知" : "未能唤起系统通知，请检查 Windows 通知权限或勿扰模式",
                              ok ? "ok" : "error"
                            );
                          }}
                        >
                          <Send size={11} />
                          <span>测试弹窗</span>
                        </button>
                        <label className="ade-switch">
                          <input
                            type="checkbox"
                            checked={desktopNotifyEnabled}
                            onChange={(e) => {
                              const next = e.target.checked;
                              setDesktopNotifyState(next);
                              setDesktopNotifyEnabled(next);
                              showToast(next ? "已开启 Windows 原生系统通知" : "已关闭 Windows 原生系统通知", "info");
                            }}
                          />
                          <span>{desktopNotifyEnabled ? "启用" : "停用"}</span>
                        </label>
                      </div>
                    </div>
                    {desktopNotifyEnabled && (
                      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 14, paddingTop: 6, borderTop: "1px solid var(--border)", fontSize: 12, color: "var(--text-secondary)" }}>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={uiPrefs.notifyOnlyWhenHidden}
                            onChange={(e) => patchUiPrefs({ notifyOnlyWhenHidden: e.target.checked })}
                          />
                          <span>仅在窗口失焦或最小化时弹出</span>
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={uiPrefs.notifyEvents.replyDone}
                            onChange={(e) => patchUiPrefs({ notifyEvents: { ...uiPrefs.notifyEvents, replyDone: e.target.checked } })}
                          />
                          <span>回复完成</span>
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={uiPrefs.notifyEvents.gateWait}
                            onChange={(e) => patchUiPrefs({ notifyEvents: { ...uiPrefs.notifyEvents, gateWait: e.target.checked } })}
                          />
                          <span>L2 待审批</span>
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={uiPrefs.notifyEvents.runError}
                            onChange={(e) => patchUiPrefs({ notifyEvents: { ...uiPrefs.notifyEvents, runError: e.target.checked } })}
                          />
                          <span>运行异常</span>
                        </label>
                      </div>
                    )}
                  </div>

                  {channels.length === 0 ? (
                    <div className="ade-empty-hint">暂无配置的外部通知渠道</div>
                  ) : (
                    channels.map((ch, idx) => (
                      <div key={ch.id} className="ade-notif-item">
                        <div className="ade-notif-top">
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <strong className="mono">{ch.id}</strong>
                            <span className="badge mono">{ch.kind}</span>
                          </div>
                          <label className="ade-switch">
                            <input
                              type="checkbox"
                              checked={Boolean(ch.enabled)}
                              onChange={(e) => updateChannel(idx, { enabled: e.target.checked })}
                            />
                            <span>{ch.enabled ? "启用" : "停用"}</span>
                          </label>
                        </div>
                        {ch.kind !== "local_log" && ch.kind !== "log" && (
                          <input
                            type="text"
                            className="input mono"
                            placeholder={
                              ch.kind === "feishu"
                                ? "https://open.feishu.cn/open-apis/bot/v2/hook/..."
                                : "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."
                            }
                            value={ch.webhook_url || ""}
                            onChange={(e) => updateChannel(idx, { webhook_url: e.target.value })}
                          />
                        )}
                      </div>
                    ))
                  )}
                </div>
              </section>
            </div>
          )}

          {subTab === "env" && (
            <div className="ade-settings-grid">
              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>本地 CLI 工具探测状态</h3>
                    <p>实时检测桌面端与服务端进程 PATH 中的关键开发与 ACP 命令行工具</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    disabled={loading}
                    onClick={() => void fetchSettings()}
                  >
                    <RefreshCw size={12} className={loading ? "spin" : ""} />
                    <span>重新探测</span>
                  </button>
                </div>

                <div className="orlo-cli-grid">
                  {cliToolEntries.map((item) => (
                    <div key={item.name} className={`orlo-cli-card ${item.found ? "ok" : "miss"}`}>
                      <div className="orlo-cli-head">
                        <span className="mono" style={{ fontWeight: 600 }}>{item.name}</span>
                        {item.found ? (
                          <span className="badge" style={{ color: "var(--emerald)" }}>
                            <CheckCircle2 size={11} style={{ marginRight: 3 }} />
                            就绪
                          </span>
                        ) : (
                          <span className="badge" style={{ color: "var(--text-subtle)" }}>
                            <XCircle size={11} style={{ marginRight: 3 }} />
                            未找到
                          </span>
                        )}
                      </div>
                      <div className="orlo-cli-path mono" title={item.path || "未在 PATH 中找到"}>
                        {item.path || "未在 PATH 中找到"}
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <section className="info-card ade-settings-card">
                <div className="ade-settings-card-head">
                  <div>
                    <h3>追加 PATH 目录</h3>
                    <p>为自定义安装的 CLI 添加目录，保存后立即注入本地引擎进程 PATH</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={saving}
                    onClick={() => void handleSaveEnv()}
                  >
                    {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                    <span>保存并重探</span>
                  </button>
                </div>

                <div className="ade-path-manager">
                  <div className="ade-path-add-bar">
                    <input
                      type="text"
                      className="input mono ade-path-input"
                      value={newPathInput}
                      onChange={(e) => setNewPathInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddPath(newPathInput);
                        }
                      }}
                      placeholder="输入或选择目录路径，例如 C:\Tools\bin"
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      onClick={() => void handleBrowsePath()}
                    >
                      <FolderOpen size={13} />
                      <span>浏览</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-tinted"
                      disabled={!newPathInput.trim()}
                      onClick={() => handleAddPath(newPathInput)}
                    >
                      <Plus size={13} />
                      <span>添加</span>
                    </button>
                  </div>

                  {extraPathList.length === 0 ? (
                    <div className="ade-path-empty">
                      暂未追加自定义目录，当前直接使用系统默认 PATH。
                    </div>
                  ) : (
                    <div className="ade-path-list">
                      {extraPathList.map((dir) => (
                        <div key={dir} className="ade-path-row">
                          <FolderOpen size={13} style={{ color: "var(--text-subtle)", flexShrink: 0 }} />
                          <span className="mono ade-path-text" title={dir}>{dir}</span>
                          <button
                            type="button"
                            className="ade-path-del"
                            title="移除该目录"
                            onClick={() => handleRemovePath(dir)}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </div>
          )}

          {subTab === "logs" && (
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
          )}
        </>
      )}
      </div>
    </div>
  );
};
