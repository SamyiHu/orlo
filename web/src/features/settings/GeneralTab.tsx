import React from "react";
import {
  Activity,
  FileText,
  FolderOpen,
  Loader2,
  Palette,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import { api, type AppSettingsPayload } from "../../api/client";
import type { OverviewData } from "../../types";
import { invokeRustStorageCleanup } from "../../utils/rustBridge";
import type { UiPrefs } from "../../utils/uiPrefs";
import { SelectPopover, type SelectOption } from "../../components/SelectPopover";
import { SlidingIndicatorTrack } from "../../components/SlidingIndicatorTrack";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { openSectionGuide, resetAllSectionGuides, SECTION_GUIDES } from "../guide/sectionGuides";
import { PERMISSION_OPTIONS, type SettingsSubTab } from "./constants";

export interface GeneralTabProps {
  tabPanelAnimClass: string;
  settings: AppSettingsPayload | null;
  overview: OverviewData | null;
  viewMode: "local" | "ai";
  setViewMode: (m: "local" | "ai") => void;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  switchSubTab: (next: SettingsSubTab) => void;
  saving: boolean;
  saveGeneralStatus: MorphButtonStatus;
  defaultProviderId: string;
  setDefaultProviderId: (v: string) => void;
  providerOptions: SelectOption[];
  defaultPermissionPolicy: "auto_safe_all" | "auto_wf_read" | "ask_all";
  setDefaultPermissionPolicy: (v: "auto_safe_all" | "auto_wf_read" | "ask_all") => void;
  defaultUseWorktree: boolean;
  setDefaultUseWorktree: (v: boolean) => void;
  multiAgentApproval: boolean;
  togglingMultiAgent: boolean;
  handleToggleMultiAgentApproval: (next: boolean) => Promise<void>;
  cleaningStorage: boolean;
  setCleaningStorage: (v: boolean) => void;
  handleSaveGeneral: () => Promise<void>;
  handleOpenDir: (target: "data" | "logs") => Promise<void>;
  openWindow: (w: any) => void;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const GeneralTab: React.FC<GeneralTabProps> = ({
  tabPanelAnimClass,
  settings,
  overview,
  viewMode,
  setViewMode,
  uiPrefs,
  patchUiPrefs,
  switchSubTab,
  saving,
  saveGeneralStatus,
  defaultProviderId,
  setDefaultProviderId,
  providerOptions,
  defaultPermissionPolicy,
  setDefaultPermissionPolicy,
  defaultUseWorktree,
  setDefaultUseWorktree,
  multiAgentApproval,
  togglingMultiAgent,
  handleToggleMultiAgentApproval,
  cleaningStorage,
  setCleaningStorage,
  handleSaveGeneral,
  handleOpenDir,
  openWindow,
  showToast,
}) => {
  return (
  <div key="panel-general" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
    <section className="info-card ade-settings-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>界面与交互</h3>
          <p>启动页、侧边栏布局与消息发送快捷键</p>
        </div>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() => switchSubTab("theme")}
        >
          <Palette size={12} />
          <span>外观与主题</span>
        </button>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>运行结果默认视图</strong>
          <span>在流程监控中查看步骤结果时，默认展示本地完整数据还是隐藏敏感信息后的安全预览</span>
        </div>
        <SlidingIndicatorTrack activeKey={viewMode} className="ag-seg-pill" role="radiogroup" ariaLabel="运行结果视图">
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
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>默认启动页</strong>
          <span>启动 Orlo 后默认进入的工作视图</span>
        </div>
        <SlidingIndicatorTrack activeKey={uiPrefs.defaultTab} className="ag-seg-pill" role="radiogroup" ariaLabel="默认启动页">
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
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>发送快捷键习惯</strong>
          <span>控制日常对话输入框提交消息的组合键</span>
        </div>
        <SlidingIndicatorTrack activeKey={uiPrefs.sendShortcut} className="ag-seg-pill" role="radiogroup" ariaLabel="发送快捷键">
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
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row" data-testid="settings-sidebar-mode-row">
        <div className="ade-settings-label">
          <strong>侧边栏视图</strong>
          <span>专注模式下将次级导航收起进「更多工作台」</span>
        </div>
        <SlidingIndicatorTrack
          activeKey={uiPrefs.sidebarMode || "focus"}
          className="ag-seg-pill"
          role="radiogroup"
          ariaLabel="侧边栏视图"
          testId="settings-sidebar-mode-selector"
        >
          <button
            type="button"
            className={`ag-seg-opt ${(uiPrefs.sidebarMode || "focus") === "focus" ? "active" : ""}`}
            onClick={() => patchUiPrefs({ sidebarMode: "focus" })}
          >
            <span>专注编码</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${(uiPrefs.sidebarMode || "focus") === "full" ? "active" : ""}`}
            onClick={() => patchUiPrefs({ sidebarMode: "full" })}
          >
            <span>完整控制台</span>
          </button>
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row" data-testid="settings-canvas-edge-style-row">
        <div className="ade-settings-label">
          <strong>画布连线风格</strong>
          <span>全局统一工作流画布的连线样式，也可在画布底部工具栏一键切换</span>
        </div>
        <SlidingIndicatorTrack activeKey={uiPrefs.canvasEdgeStyle || "ortho"} className="ag-seg-pill">
          <button
            type="button"
            className={`ag-seg-opt ${(uiPrefs.canvasEdgeStyle || "ortho") === "ortho" ? "active" : ""}`}
            onClick={() => patchUiPrefs({ canvasEdgeStyle: "ortho" })}
          >
            <span>圆角折线</span>
          </button>
          <button
            type="button"
            className={`ag-seg-opt ${uiPrefs.canvasEdgeStyle === "bezier" ? "active" : ""}`}
            onClick={() => patchUiPrefs({ canvasEdgeStyle: "bezier" })}
          >
            <span>平滑贝塞尔曲线</span>
          </button>
        </SlidingIndicatorTrack>
      </div>

      <div className="ade-settings-row" data-testid="settings-section-guides-row">
        <div className="ade-settings-label">
          <strong>各页面首次提示</strong>
          <span>首次进入功能页时以轻量卡片提示一次关键操作（随时可点左下角「?」打开指南）</span>
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            data-testid="reset-section-guides-btn"
            onClick={() => {
              resetAllSectionGuides();
              patchUiPrefs({ sectionGuidesEnabled: true });
              openSectionGuide("settings");
              showToast(`已重置全部 ${SECTION_GUIDES.length} 个分区的新手引导`, "ok");
            }}
          >
            <RefreshCw size={11} />
            <span>重看全部引导</span>
          </button>
          <label className="ade-switch">
            <input
              type="checkbox"
              checked={uiPrefs.sectionGuidesEnabled !== false}
              data-testid="section-guides-toggle"
              onChange={(e) => {
                patchUiPrefs({ sectionGuidesEnabled: e.target.checked });
                showToast(
                  e.target.checked ? "已开启各分区首次新手引导" : "已关闭各分区首次自动引导",
                  "info"
                );
              }}
            />
            <span>{uiPrefs.sectionGuidesEnabled !== false ? "已开启" : "已关闭"}</span>
          </label>
        </div>
      </div>
    </section>

    <section className="info-card ade-settings-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>会话默认值</h3>
          <p>新建会话的默认引擎、工具权限与分支隔离</p>
        </div>
        <MorphActionButton
          status={saveGeneralStatus}
          idleLabel="保存偏好"
          loadingLabel="保存中…"
          doneLabel="已保存"
          idleIcon={<Save size={13} />}
          className="btn btn-sm btn-primary"
          disabled={saving}
          onClick={() => void handleSaveGeneral()}
        />
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>默认 AI 引擎</strong>
          <span>新建对话时优先使用的本地 AI 引擎</span>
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
          <strong>默认使用 Worktree 分支</strong>
          <span>新建 Git 会话时在独立目录副本里修改，审阅后再合并</span>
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

      <div className="ade-settings-row" data-testid="multi-agent-approval-row">
        <div className="ade-settings-label">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <strong>多 Agent 审批开关</strong>
            <span className="ade-beta-badge" data-testid="multi-agent-beta-badge">Beta</span>
          </div>
          <span>
            开启后（默认），主对话发起子 Agent 委派/并行扇出前需在审批栏人工确认；关闭后可自动委派（不影响 L2 工作流人工门禁与隐私隔离）。
          </span>
        </div>
        <label className="ade-switch">
          <input
            type="checkbox"
            checked={multiAgentApproval}
            disabled={togglingMultiAgent}
            data-testid="multi-agent-approval-toggle"
            onChange={(e) => void handleToggleMultiAgentApproval(e.target.checked)}
          />
          <span>{multiAgentApproval ? "已开启" : "已关闭"}</span>
        </label>
      </div>
    </section>

    <section className="info-card ade-settings-card">
      <div className="ade-settings-card-head">
        <div>
          <h3>性能与存储</h3>
          <p>监控接口耗时、内存占用并清理过期文件</p>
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

      <div className="ade-settings-row" data-testid="sidebar-perf-hud-row">
        <div className="ade-settings-label">
          <strong>侧边栏显示性能监控入口</strong>
          <span>在左侧底栏显示实时健康与性能 HUD 快捷图标（隐藏后仍可从此处或按 Ctrl+Shift+P 打开）</span>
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
      </div>
    </section>
  </div>
  );
};
