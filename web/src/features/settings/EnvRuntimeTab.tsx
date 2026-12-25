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
import { LocksView } from "./LocksView";

export interface EnvRuntimeTabProps {
  section: "env" | "locks";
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

export const EnvRuntimeTab: React.FC<EnvRuntimeTabProps> = ({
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
  if (section === "locks") {
    return (
      <div key="panel-locks" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
        <LocksView embedded />
      </div>
    );
  }

  return (
  <div key="panel-env" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>本地 CLI 工具</h3>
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
      <section className="info-card ade-settings-card is-padded">

      <div className="ade-cli-grid">
        {cliToolEntries.map((item) => (
          <div key={item.name} className={`ade-cli-card ${item.found ? "ok" : "miss"}`}>
            <div className="ade-cli-head">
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
            <div className="ade-cli-path mono" title={item.path || "未在 PATH 中找到"}>
              {item.path || "未在 PATH 中找到"}
            </div>
          </div>
        ))}
      </div>
      </section>
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>附加 PATH 目录</h3>
        <MorphActionButton
          status={saveEnvStatus}
          idleLabel="保存并重探"
          loadingLabel="探测中…"
          doneLabel="已生效"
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

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>性能与存储</h3>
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
      <section className="info-card ade-settings-card is-grouped">
        <div className="ade-settings-row" data-testid="sidebar-perf-hud-row">
          <div className="ade-settings-label">
            <strong>侧边栏性能监控入口</strong>
            <span>左下角显示快捷图标（随时可按 Ctrl+Shift+P 打开）</span>
          </div>
          <label className="ade-switch">
            <input
              type="checkbox"
              checked={Boolean(uiPrefs.showSidebarPerfHud)}
              data-testid="sidebar-perf-hud-toggle"
              onChange={(e) => {
                patchUiPrefs({ showSidebarPerfHud: e.target.checked });
                showToast(
                  e.target.checked ? "已在侧边栏底栏显示性能监控入口" : "已关闭侧边栏底栏性能监控入口",
                  "info"
                );
              }}
            />
            <span>{uiPrefs.showSidebarPerfHud ? "已显示" : "已隐藏"}</span>
          </label>
        </div>

        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>慢接口告警阈值 (ms)</strong>
            <span>性能面板中标红超过该耗时的 /api/* 请求</span>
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
            <strong>清理过期运行产物与旧日志</strong>
            <span>删除 14 天前历史运行与轮转日志，不影响活跃会话与记忆库</span>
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
    </div>

    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>存储位置</h3>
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
      <section className="info-card ade-settings-card is-padded">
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
          {settings?.cli_probe?.sandbox && (
            <div className="ade-kv-row" data-testid="settings-sandbox-status-row">
              <span className="ade-kv-key">OS 轻沙箱</span>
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
};
