import React from "react";
import {
  Bell,
  Loader2,
  RefreshCw,
  Save,
  Send,
  Shield,
  Trash2,
} from "lucide-react";
import type { AppSettingsPayload } from "../../api/client";
import { notifyDesktop, setDesktopNotifyEnabled } from "../../utils/desktopNotify";
import type { UiPrefs } from "../../utils/uiPrefs";
import type { PrivacyAuditResponse, PrivacyTestResult } from "../../types";
import { MorphActionButton, type MorphButtonStatus } from "../../components/MorphActionButton";
import { SlidingIndicatorTrack } from "../../components/SlidingIndicatorTrack";

export interface SecurityPrivacyTabProps {
  section: "privacy" | "notifications";
  tabPanelAnimClass: string;
  settings: AppSettingsPayload | null;
  saving: boolean;
  saveSecurityStatus: MorphButtonStatus;
  privacyEnabled: boolean;
  setPrivacyEnabled: (v: boolean) => void;
  maxStringChars: number;
  setMaxStringChars: (v: number) => void;
  maxListItems: number;
  setMaxListItems: (v: number) => void;
  redactKeywordsText: string;
  setRedactKeywordsText: (v: string) => void;
  privacyAudit: PrivacyAuditResponse | null;
  privacyAuditLoading: boolean;
  privacyAuditFilter: "all" | "blocked" | "redacted";
  setPrivacyAuditFilter: (v: "all" | "blocked" | "redacted") => void;
  privacyTestText: string;
  setPrivacyTestText: (v: string) => void;
  privacyTesting: boolean;
  privacyTestResult: PrivacyTestResult | null;
  loadPrivacyAudit: () => Promise<void>;
  handleTestPrivacySample: () => Promise<void>;
  handleClearPrivacyAudit: () => Promise<void>;
  handleSaveSecurity: () => Promise<void>;
  desktopNotifyEnabled: boolean;
  setDesktopNotifyState: (v: boolean) => void;
  uiPrefs: UiPrefs;
  patchUiPrefs: (patch: Partial<UiPrefs>) => void;
  channels: Array<{
    id: string;
    kind: string;
    enabled: boolean;
    webhook_url?: string;
    events?: string[];
  }>;
  updateChannel: (
    idx: number,
    patch: Partial<{ enabled: boolean; webhook_url?: string; events?: string[] }>
  ) => void;
  testingNotif: boolean;
  handleTestNotification: () => Promise<void>;
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

export const SecurityPrivacyTab: React.FC<SecurityPrivacyTabProps> = ({
  section,
  tabPanelAnimClass,
  settings,
  saving,
  saveSecurityStatus,
  privacyEnabled,
  setPrivacyEnabled,
  maxStringChars,
  setMaxStringChars,
  maxListItems,
  setMaxListItems,
  redactKeywordsText,
  setRedactKeywordsText,
  privacyAudit,
  privacyAuditLoading,
  privacyAuditFilter,
  setPrivacyAuditFilter,
  privacyTestText,
  setPrivacyTestText,
  privacyTesting,
  privacyTestResult,
  loadPrivacyAudit,
  handleTestPrivacySample,
  handleClearPrivacyAudit,
  handleSaveSecurity,
  desktopNotifyEnabled,
  setDesktopNotifyState,
  uiPrefs,
  patchUiPrefs,
  channels,
  updateChannel,
  testingNotif,
  handleTestNotification,
  showToast,
}) => {
  if (section === "notifications") {
    return (
      <div key="panel-notifications" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>
              <Bell size={13.5} />
              <span>系统与外部通知</span>
            </h3>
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
          <section className="info-card ade-settings-card is-padded">
            <div className="ade-notif-list">
              <div className="ade-notif-item">
                <div className="ade-notif-top">
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong>Windows 原生系统通知</strong>
                      <span className="badge mono">desktop</span>
                    </div>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      后台任务完成、需要人工确认或出现异常时通过 Windows 通知中心弹窗提醒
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
                      <span>待人工确认</span>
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
      </div>
    );
  }

  return (
  <div key="panel-security" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>隐私模式</h3>
        <MorphActionButton
          status={saveSecurityStatus}
          idleLabel="保存配置"
          loadingLabel="保存中…"
          doneLabel="已保存"
          idleIcon={<Save size={12.5} />}
          className="btn btn-xs btn-primary"
          disabled={saving}
          onClick={() => void handleSaveSecurity()}
        />
      </div>
      <section className="info-card ade-settings-card is-grouped">

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>开启隐私模式</strong>
          <span>自动隐藏密钥、令牌与下方配置的敏感关键词</span>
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

      <div className="ade-settings-pair">
        <div className="ade-settings-pair-cell">
          <div className="ade-settings-label">
            <strong>单字段最大字符数</strong>
            <span>超出后在 AI 视图截断（100 ~ 20000）</span>
          </div>
          <input
            type="number"
            className="input mono"
            style={{ width: 96, flexShrink: 0 }}
            min={100}
            max={20000}
            value={maxStringChars}
            onChange={(e) => setMaxStringChars(Number(e.target.value))}
          />
        </div>

        <div className="ade-settings-pair-cell">
          <div className="ade-settings-label">
            <strong>列表最大条目数</strong>
            <span>AI 视图数组最大项数（5 ~ 500）</span>
          </div>
          <input
            type="number"
            className="input mono"
            style={{ width: 96, flexShrink: 0 }}
            min={5}
            max={500}
            value={maxListItems}
            onChange={(e) => setMaxListItems(Number(e.target.value))}
          />
        </div>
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
    </div>

    {/* Privacy Audit Log & Live Effect Self-Test */}
    <div className="ade-settings-section">
      <div className="ade-settings-section-bar">
        <h3>
          <Shield size={13.5} />
          <span>拦截与脱敏记录</span>
        </h3>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            disabled={privacyAuditLoading}
            onClick={() => void loadPrivacyAudit()}
          >
            <RefreshCw size={12} className={privacyAuditLoading ? "spin" : ""} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={!privacyAudit?.summary?.total}
            onClick={() => void handleClearPrivacyAudit()}
          >
            <Trash2 size={12} />
            <span>清空</span>
          </button>
        </div>
      </div>
      <section className="info-card ade-settings-card is-padded" data-testid="privacy-audit-card">

      {/* 3-stat protection summary */}
      <div className="ade-privacy-kpi-row">
        <div className="ade-privacy-kpi">
          <span className="ade-privacy-kpi-label">累计保护</span>
          <div className="ade-privacy-kpi-val mono">
            <strong>{privacyAudit?.summary?.total ?? 0}</strong>
            <span>次 · 今日 {privacyAudit?.summary?.today ?? 0}</span>
          </div>
        </div>
        <div className="ade-privacy-kpi">
          <span className="ade-privacy-kpi-label">自动脱敏</span>
          <div className="ade-privacy-kpi-val mono">
            <strong>{privacyAudit?.summary?.redacted_total ?? 0}</strong>
            <span>次 · 隐藏 {privacyAudit?.summary?.hit_total ?? 0} 处</span>
          </div>
        </div>
        <div className="ade-privacy-kpi">
          <span className="ade-privacy-kpi-label">敏感拦截</span>
          <div className="ade-privacy-kpi-val mono">
            <strong>{privacyAudit?.summary?.blocked_total ?? 0}</strong>
            <span>次高敏访问</span>
          </div>
        </div>
      </div>

      {/* Interactive self-test bar */}
      <div className="ade-privacy-test-box">
        <div className="ade-privacy-test-head">
          <span>即时验证脱敏效果</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() =>
              setPrivacyTestText(
                "连接内网 192.168.10.25，api_key=sk-demo987654321，本地目录 C:\\Users\\Alice\\Desktop\\secret"
              )
            }
          >
            填入示例
          </button>
        </div>
        <div className="ade-privacy-test-row">
          <input
            type="text"
            className="input mono"
            data-testid="privacy-test-input"
            placeholder="粘贴一段含密钥、IP、本机路径或自定义敏感词的文本，立即验证效果..."
            value={privacyTestText}
            onChange={(e) => setPrivacyTestText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleTestPrivacySample();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-testid="privacy-test-run-btn"
            disabled={privacyTesting}
            onClick={() => void handleTestPrivacySample()}
          >
            {privacyTesting ? <Loader2 size={13} className="spin" /> : <Shield size={13} />}
            <span>测试效果</span>
          </button>
        </div>
        {privacyTestResult && (
          <div className="ade-privacy-test-result">
            <div className="ade-privacy-test-meta">
              <span
                className={`badge ${
                  !privacyTestResult.enabled
                    ? "badge-amber"
                    : privacyTestResult.hit_count > 0
                      ? "badge-emerald"
                      : "badge-muted"
                }`}
              >
                {!privacyTestResult.enabled
                  ? "隐私模式已关闭"
                  : privacyTestResult.hit_count > 0
                    ? `已隐藏 ${privacyTestResult.hit_count} 处`
                    : "未命中敏感规则"}
              </span>
              {privacyTestResult.categories.map((cat) => (
                <span key={cat} className="ade-privacy-cat-tag">
                  {cat}
                </span>
              ))}
            </div>
            <code className="mono ade-privacy-test-out">{privacyTestResult.redacted_text}</code>
          </div>
        )}
      </div>

      {/* Filter + Audit Entries */}
      <div className="ade-privacy-audit-toolbar">
        <SlidingIndicatorTrack activeKey={privacyAuditFilter} className="ade-pill-tabs" role="tablist" ariaLabel="筛选隐私保护记录">
          {([
            ["all", "全部"],
            ["redacted", "自动脱敏"],
            ["blocked", "敏感拦截"],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={privacyAuditFilter === key}
              className={`ade-pill-tab ${privacyAuditFilter === key ? "active" : ""}`}
              onClick={() => setPrivacyAuditFilter(key)}
            >
              {label}
            </button>
          ))}
        </SlidingIndicatorTrack>
      </div>

      {(() => {
        const allEntries = privacyAudit?.entries || [];
        const filteredEntries =
          privacyAuditFilter === "all"
            ? allEntries
            : allEntries.filter((e) => e.action === privacyAuditFilter);
        if (filteredEntries.length === 0) {
          return (
            <div className="ade-privacy-empty">
              <Shield size={16} />
              <span>
                {allEntries.length === 0
                  ? "暂无拦截或脱敏记录。隐私模式开启后，每次自动隐藏敏感信息或拦截高敏文件都会显示在这里；你也可以点击上方「填入示例」立即体验。"
                  : "当前筛选分类下暂无记录。"}
              </span>
            </div>
          );
        }
        return (
          <div className="ade-privacy-audit-list">
            {filteredEntries.map((entry) => {
              const isBlocked = entry.action === "blocked";
              return (
                <div
                  key={entry.id}
                  className={`ade-privacy-audit-item ${isBlocked ? "is-blocked" : ""}`}
                >
                  <div className="ade-privacy-audit-head">
                    <span
                      className={`ade-privacy-action-pill ${
                        isBlocked ? "is-blocked" : "is-redacted"
                      }`}
                    >
                      {isBlocked ? "敏感拦截" : "自动脱敏"}
                    </span>
                    <span className="ade-privacy-src-pill">{entry.source}</span>
                    {(entry.categories || []).map((cat) => (
                      <span key={cat} className="ade-privacy-cat-tag">
                        {cat}
                      </span>
                    ))}
                    <span className="ade-privacy-audit-right mono">
                      {entry.hit_count > 1 && <span>×{entry.hit_count} · </span>}
                      {entry.timestamp.replace("T", " ").replace("Z", "").slice(5, 19)}
                    </span>
                  </div>
                  {entry.preview && (
                    <div className="ade-privacy-audit-preview mono" title={entry.preview}>
                      {entry.preview}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        );
      })()}
      </section>
    </div>
  </div>
  );
};
