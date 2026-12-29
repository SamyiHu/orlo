import React from "react";
import {
  Activity,
  CheckCircle2,
  FileText,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api, type AppSettingsPayload } from "../../api/client";
import { invokeRustStorageCleanup } from "../../utils/rustBridge";
import type { UiPrefs } from "../../utils/uiPrefs";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { RemoteAccessCard } from "../../components/RemoteAccessCard";
import { LocksView } from "./LocksView";
import { useI18n } from "../../i18n";

export interface EnvRuntimeTabProps {
  section: "env" | "remote";
  tabPanelAnimClass: string;
  settings: AppSettingsPayload | null;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  loading: boolean;
  saving: boolean;
  saveEnvStatus: MorphButtonStatus;
  cliToolEntries: Array<{ name: string; found: boolean; path: string | null }>;
  extraPathList: string[];
  newPathInput: string;
  setNewPathInput: (v: string) => void;
  cleaningStorage: boolean;
  setCleaningStorage: (v: boolean) => void;
  handleAddPath: (dir: string) => void;
  handleRemovePath: (dir: string) => void;
  handleBrowsePath: () => Promise<void>;
  handleSaveEnv: () => Promise<void>;
  handleOpenDir: (target: "data" | "logs") => Promise<void>;
  openWindow: (w: any) => void;
  fetchSettings: () => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const EnvRuntimeTab: React.FC<EnvRuntimeTabProps> = React.memo(({
  section,
  tabPanelAnimClass,
  settings,
  uiPrefs,
  patchUiPrefs,
  loading,
  saving,
  saveEnvStatus,
  cliToolEntries,
  extraPathList,
  newPathInput,
  setNewPathInput,
  cleaningStorage,
  setCleaningStorage,
  handleAddPath,
  handleRemovePath,
  handleBrowsePath,
  handleSaveEnv,
  handleOpenDir,
  openWindow,
  fetchSettings,
  showToast,
}) => {
  const { pick } = useI18n();
  if (section === "remote") {
    return (
      <div key="panel-remote" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
        <RemoteAccessCard />
        <LocksView embedded />
      </div>
    );
  }

  return (
  <div key="panel-env" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{pick("本地 CLI 工具", "Local CLI Tools")}</h3>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          disabled={loading}
          onClick={() => void fetchSettings()}
        >
          <RefreshCw size={12} className={loading ? "spin" : ""} />
          <span>{pick("重新探测", "Re-probe")}</span>
        </button>
      </div>
      <section className="info-card ade-settings-card is-padded">

      <div className="orlo-cli-grid">
        {cliToolEntries.map((item) => (
          <div key={item.name} className={`orlo-cli-card ${item.found ? "ok" : "miss"}`}>
            <div className="orlo-cli-head">
              <span className="mono" style={{ fontWeight: 600 }}>{item.name}</span>
              {item.found ? (
                <span className="badge" style={{ color: "var(--emerald)" }}>
                  <CheckCircle2 size={11} style={{ marginRight: 3 }} />
                  {pick("就绪", "Ready")}
                </span>
              ) : (
                <span className="badge" style={{ color: "var(--text-subtle)" }}>
                  <XCircle size={11} style={{ marginRight: 3 }} />
                  {pick("未找到", "Missing")}
                </span>
              )}
            </div>
            <div className="orlo-cli-path mono" title={item.path || pick("未在 PATH 中找到", "Not found in PATH")}>
              {item.path || pick("未在 PATH 中找到", "Not found in PATH")}
            </div>
          </div>
        ))}
      </div>
      </section>
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{pick("附加 PATH 目录", "Extra PATH Directories")}</h3>
        <MorphActionButton
          status={saveEnvStatus}
          idleLabel={pick("保存并重探", "Save & Re-probe")}
          loadingLabel={pick("探测中…", "Probing…")}
          doneLabel={pick("已生效", "Applied")}
          idleIcon={<Save size={12.5} />}
          className="btn btn-xs btn-primary"
          disabled={saving}
          onClick={() => void handleSaveEnv()}
        />
      </div>
      <section className="info-card ade-settings-card is-padded">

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
            placeholder={pick("输入或选择目录路径，例如 C:\\Tools\\bin", "Enter or pick a directory, e.g. C:\\Tools\\bin")}
          />
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={() => void handleBrowsePath()}
          >
            <FolderOpen size={13} />
            <span>{pick("浏览", "Browse")}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-tinted"
            disabled={!newPathInput.trim()}
            onClick={() => handleAddPath(newPathInput)}
          >
            <Plus size={13} />
            <span>{pick("添加", "Add")}</span>
          </button>
        </div>

        {extraPathList.length === 0 ? (
          <div className="ade-path-empty">
            {pick("暂未追加自定义目录，当前直接使用系统默认 PATH。", "No custom directories added; using system PATH directly.")}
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
                  title={pick("移除该目录", "Remove directory")}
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

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{pick("性能与存储", "Performance & Storage")}</h3>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() =>
            openWindow({
              id: "perf-hud",
              kind: "perf",
              title: pick("性能调试面板 (Ctrl+Shift+P)", "Performance HUD (Ctrl+Shift+P)"),
              runId: "",
              w: 680,
              h: 470,
            })
          }
        >
          <Activity size={12} />
          <span>{pick("打开性能面板", "Open Performance HUD")}</span>
        </button>
      </div>
      <section className="info-card ade-settings-card is-grouped">
        <div className="ade-settings-row" data-testid="sidebar-perf-hud-row">
          <div className="ade-settings-label">
            <strong>{pick("侧边栏性能监控入口", "Sidebar Performance HUD Button")}</strong>
            <span>{pick("左下角显示快捷图标（随时可按 Ctrl+Shift+P 打开）", "Show shortcut icon in bottom-left sidebar (or press Ctrl+Shift+P)")}</span>
          </div>
          <label className="ade-switch">
            <input
              type="checkbox"
              checked={Boolean(uiPrefs.showSidebarPerfHud)}
              data-testid="sidebar-perf-hud-toggle"
              onChange={(e) => {
                patchUiPrefs({ showSidebarPerfHud: e.target.checked });
                showToast(
                  e.target.checked
                    ? pick("已在侧边栏底栏显示性能监控入口", "Performance HUD button shown in sidebar")
                    : pick("已关闭侧边栏底栏性能监控入口", "Performance HUD button hidden from sidebar"),
                  "info"
                );
              }}
            />
            <span>{uiPrefs.showSidebarPerfHud ? pick("已显示", "Shown") : pick("已隐藏", "Hidden")}</span>
          </label>
        </div>

        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{pick("慢接口告警阈值 (ms)", "Slow API Threshold (ms)")}</strong>
            <span>{pick("性能面板中标红超过该耗时的 /api/* 请求", "Highlight /api/* requests slower than this threshold in the HUD")}</span>
          </div>
          <input
            type="number"
            className="input mono"
            style={{ width: 104, flexShrink: 0 }}
            min={50}
            max={5000}
            step={50}
            value={uiPrefs.slowApiThresholdMs}
            onChange={(e) => patchUiPrefs({ slowApiThresholdMs: Math.max(50, Number(e.target.value) || 200) })}
          />
        </div>

        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{pick("清理过期运行产物与旧日志", "Clean Up Stale Artifacts & Logs")}</strong>
            <span>{pick("删除 14 天前历史运行与轮转日志，不影响活跃会话与记忆库", "Remove runs & rotated logs older than 14 days without touching threads or memory")}</span>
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
                const via = nativeRes ? pick("（Rust 原生）", " (Rust native)") : "";
                showToast(
                  pick(
                    `已清理 ${res.removed_items} 项历史产物，释放 ${mb} MB${via}`,
                    `Cleaned ${res.removed_items} stale items, freed ${mb} MB${via}`
                  ),
                  "ok"
                );
              } catch (err: any) {
                showToast(err?.message || pick("清理失败", "Cleanup failed"), "error");
              } finally {
                setCleaningStorage(false);
              }
            }}
          >
            {cleaningStorage ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
            <span>{pick("一键清理", "Clean Now")}</span>
          </button>
        </div>
      </section>
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>{pick("存储位置", "Storage Locations")}</h3>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => void handleOpenDir("data")}
          >
            <FolderOpen size={12} />
            <span>{pick("打开数据目录", "Open Data Dir")}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => void handleOpenDir("logs")}
          >
            <FileText size={12} />
            <span>{pick("打开日志目录", "Open Logs Dir")}</span>
          </button>
        </div>
      </div>
      <section className="info-card ade-settings-card is-padded">
        <div className="ade-kv-list">
          <div className="ade-kv-row">
            <span className="ade-kv-key">{pick("数据目录", "Data Directory")}</span>
            <code className="ade-kv-val mono">{settings?.runtime.data_dir || settings?.runtime.root_dir || "-"}</code>
          </div>
          <div className="ade-kv-row">
            <span className="ade-kv-key">{pick("状态数据库", "State Database")}</span>
            <code className="ade-kv-val mono">{settings?.runtime.db_path || "-"}</code>
          </div>
          <div className="ade-kv-row">
            <span className="ade-kv-key">{pick("日志目录", "Log Directory")}</span>
            <code className="ade-kv-val mono">{settings?.runtime.log_dir || "-"}</code>
          </div>
          {settings?.cli_probe?.sandbox && (
            <div className="ade-kv-row" data-testid="settings-sandbox-status-row">
              <span className="ade-kv-key">{pick("OS 轻沙箱", "OS Light Sandbox")}</span>
              <code className="ade-kv-val mono">
                {settings.cli_probe.sandbox.sandbox_level || "env_scrubbed"}
                {settings.cli_probe.sandbox.job_object_supported ? " · Win32 Job Object" : ""}
                {settings.cli_probe.sandbox.restricted_token_supported ? " · RestrictedToken Ready" : ""}
                {settings.cli_probe.sandbox.scrub_sensitive_env ? " · Env Scrub" : ""}
              </code>
            </div>
          )}
        </div>
      </section>
    </div>
  </div>
  );
});
