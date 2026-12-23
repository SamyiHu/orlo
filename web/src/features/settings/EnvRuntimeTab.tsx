import React from "react";
import {
  ArrowUpRight,
  Blocks,
  CheckCircle2,
  FolderOpen,
  Plus,
  RefreshCw,
  Save,
  X,
  XCircle,
} from "lucide-react";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { LocksView } from "../../components/SecondaryViews";
import type { StudioTab } from "../../stores/graphStore";

export interface EnvRuntimeTabProps {
  tabPanelAnimClass: string;
  loading: boolean;
  saving: boolean;
  saveEnvStatus: MorphButtonStatus;
  cliToolEntries: Array<{ name: string; found: boolean; path: string | null }>;
  extraPathList: string[];
  newPathInput: string;
  setNewPathInput: (v: string) => void;
  handleAddPath: (dir: string) => void;
  handleRemovePath: (dir: string) => void;
  handleBrowsePath: () => Promise<void>;
  handleSaveEnv: () => Promise<void>;
  fetchSettings: () => Promise<void>;
  setActiveTab: (tab: StudioTab) => void;
}

export const EnvRuntimeTab: React.FC<EnvRuntimeTabProps> = ({
  tabPanelAnimClass,
  loading,
  saving,
  saveEnvStatus,
  cliToolEntries,
  extraPathList,
  newPathInput,
  setNewPathInput,
  handleAddPath,
  handleRemovePath,
  handleBrowsePath,
  handleSaveEnv,
  fetchSettings,
  setActiveTab,
}) => {
  return (
  <div key="panel-env" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
    <section className="info-card ade-env-link-bar" data-testid="settings-env-auth-redirect">
      <div className="ade-env-link-bar-left">
        <Blocks size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
        <strong>AI 引擎与登录管理</strong>
        <span className="ade-env-link-bar-desc">登录检查与多引擎分工在「引擎与插件」中配置</span>
      </div>
      <button
        type="button"
        className="btn btn-xs btn-secondary"
        data-testid="settings-goto-plugins-btn"
        style={{ flexShrink: 0 }}
        onClick={() => setActiveTab("plugins")}
      >
        <span>前往设置</span>
        <ArrowUpRight size={12} />
      </button>
    </section>

    <LocksView embedded />

    <section className="info-card ade-settings-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>本地 CLI 工具</h3>
          <p>检查当前进程 PATH 中的命令行工具</p>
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

    <section className="info-card ade-settings-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>附加 PATH 目录</h3>
          <p>补充未加入系统环境变量的工具目录</p>
        </div>
        <MorphActionButton
          status={saveEnvStatus}
          idleLabel="保存并重探"
          loadingLabel="探测中…"
          doneLabel="已生效"
          idleIcon={<Save size={13} />}
          className="btn btn-sm btn-primary"
          disabled={saving}
          onClick={() => void handleSaveEnv()}
        />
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
  );
};
