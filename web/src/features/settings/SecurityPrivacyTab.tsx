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
import { useI18n } from "../../i18n";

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

export const SecurityPrivacyTab: React.FC<SecurityPrivacyTabProps> = React.memo(({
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
  const { pick, t } = useI18n();
  if (section === "notifications") {
    return (
      <div key="panel-notifications" className={`ade-settings-grid ${tabPanelAnimClass}`.trim()}>
        <div className="ade-settings-section">
          <div className="ade-settings-section-bar">
            <h3>
              <Bell size={13.5} />
              <span>{pick("系统与外部通知", "System & External Notifications")}</span>
            </h3>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={testingNotif}
                onClick={() => void handleTestNotification()}
              >
                {testingNotif ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
                <span>{pick("发送测试通知", "Send Test")}</span>
              </button>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={saving}
                onClick={() => void handleSaveSecurity()}
              >
                <Save size={12} />
                <span>{t("common.save")}</span>
              </button>
            </div>
          </div>
          <section className="info-card ade-settings-card is-padded">
            <div className="ade-notif-list">
              <div className="ade-notif-item">
                <div className="ade-notif-top">
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong>{pick("Windows 原生系统通知", "Native Desktop Notifications")}</strong>
                      <span className="badge">{pick("桌面端", "Desktop")}</span>
                    </div>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {pick(
                        "后台任务完成、需要人工确认或出现异常时通过 Windows 通知中心弹窗提醒",
                        "Notify via OS notification center when tasks finish, require approval, or fail"
                      )}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={async () => {
                        const ok = await notifyDesktop(
                          pick("Orlo · 系统通知测试", "Orlo · Test Notification"),
                          pick(
                            "Windows 原生通知已就绪，点击可跳转至待办审批界面。",
                            "Desktop notifications are ready. Click to open Approvals."
                          ),
                          { force: true, navigateTo: { kind: "inbox", filter: "all" } }
                        );
                        showToast(
                          ok
                            ? pick("已发送 Windows 原生测试通知", "Sent desktop test notification")
                            : pick(
                                "未能唤起系统通知，请检查 Windows 通知权限或勿扰模式",
                                "Could not send notification; check OS permissions or Do Not Disturb"
                              ),
                          ok ? "ok" : "error"
                        );
                      }}
                    >
                      <Send size={11} />
                      <span>{pick("测试弹窗", "Test Alert")}</span>
                    </button>
                    <label className="ade-switch">
                      <input
                        type="checkbox"
                        checked={desktopNotifyEnabled}
                        onChange={(e) => {
                          const next = e.target.checked;
                          setDesktopNotifyState(next);
                          setDesktopNotifyEnabled(next);
                          showToast(
                            next
                              ? pick("已开启 Windows 原生系统通知", "Desktop notifications enabled")
                              : pick("已关闭 Windows 原生系统通知", "Desktop notifications disabled"),
                            "info"
                          );
                        }}
                      />
                      <span>{desktopNotifyEnabled ? t("common.enabled") : t("common.disabled")}</span>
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
                      <span>{pick("仅在窗口失焦或最小化时弹出", "Only when window is unfocused or minimized")}</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={uiPrefs.notifyEvents.replyDone}
                        onChange={(e) => patchUiPrefs({ notifyEvents: { ...uiPrefs.notifyEvents, replyDone: e.target.checked } })}
                      />
                      <span>{pick("回复完成", "Reply completed")}</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={uiPrefs.notifyEvents.gateWait}
                        onChange={(e) => patchUiPrefs({ notifyEvents: { ...uiPrefs.notifyEvents, gateWait: e.target.checked } })}
                      />
                      <span>{pick("待人工确认", "Approval required")}</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={uiPrefs.notifyEvents.runError}
                        onChange={(e) => patchUiPrefs({ notifyEvents: { ...uiPrefs.notifyEvents, runError: e.target.checked } })}
                      />
                      <span>{pick("运行异常", "Run errors")}</span>
                    </label>
                  </div>
                )}
              </div>

              {channels.length === 0 ? (
                <div className="ade-empty-hint">{pick("暂无配置的外部通知渠道", "No external notification channels configured")}</div>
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
                        <span>{ch.enabled ? t("common.enabled") : t("common.disabled")}</span>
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
        <h3>{pick("隐私模式", "Privacy Gate")}</h3>
        <MorphActionButton
          status={saveSecurityStatus}
          idleLabel={pick("保存配置", "Save Config")}
          loadingLabel={t("common.saving")}
          doneLabel={t("common.saved")}
          idleIcon={<Save size={12.5} />}
          className="btn btn-xs btn-primary"
          disabled={saving}
          onClick={() => void handleSaveSecurity()}
        />
      </div>
      <section className="info-card ade-settings-card is-grouped">

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>{pick("开启隐私模式", "Enable Privacy Gate")}</strong>
          <span>{pick("自动隐藏密钥、令牌与下方配置的敏感关键词", "Automatically redact secrets, tokens, and custom sensitive keywords")}</span>
        </div>
        <label className="ade-switch">
          <input
            type="checkbox"
            checked={privacyEnabled}
            onChange={(e) => setPrivacyEnabled(e.target.checked)}
          />
          <span>{privacyEnabled ? t("common.enabled") : t("common.disabled")}</span>
        </label>
      </div>

      <div className="ade-settings-pair">
        <div className="ade-settings-pair-cell">
          <div className="ade-settings-label">
            <strong>{pick("单字段最大字符数", "Max Chars per Field")}</strong>
            <span>{pick("超出后在 AI 视图截断（100 ~ 20000）", "Truncate strings in AI view beyond this limit (100–20000)")}</span>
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
            <strong>{pick("列表最大条目数", "Max List Items")}</strong>
            <span>{pick("AI 视图数组最大项数（5 ~ 500）", "Max array items shown in AI view (5–500)")}</span>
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
          <strong>{pick("自定义敏感关键词（逗号分隔）", "Custom Sensitive Keywords (comma-separated)")}</strong>
          <span>{pick("字段名或内容命中这些词时自动替换为脱敏占位符", "Matches on field names or values are automatically redacted")}</span>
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
          <span>{pick("拦截与脱敏记录", "Redaction & Block Audit Log")}</span>
        </h3>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            disabled={privacyAuditLoading}
            onClick={() => void loadPrivacyAudit()}
          >
            <RefreshCw size={12} className={privacyAuditLoading ? "spin" : ""} />
            <span>{t("common.refresh")}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            disabled={!privacyAudit?.summary?.total}
            onClick={() => void handleClearPrivacyAudit()}
          >
            <Trash2 size={12} />
            <span>{t("common.clear")}</span>
          </button>
        </div>
      </div>
      <section className="info-card ade-settings-card is-padded" data-testid="privacy-audit-card">

      {/* 3-stat protection summary */}
      <div className="ade-privacy-kpi-row">
        <div className="ade-privacy-kpi">
          <span className="ade-privacy-kpi-label">{pick("累计保护", "Total Protections")}</span>
          <div className="ade-privacy-kpi-val mono">
            <strong>{privacyAudit?.summary?.total ?? 0}</strong>
            <span>{pick(`次 · 今日 ${privacyAudit?.summary?.today ?? 0}`, `total · ${privacyAudit?.summary?.today ?? 0} today`)}</span>
          </div>
        </div>
        <div className="ade-privacy-kpi">
          <span className="ade-privacy-kpi-label">{pick("自动脱敏", "Auto-Redacted")}</span>
          <div className="ade-privacy-kpi-val mono">
            <strong>{privacyAudit?.summary?.redacted_total ?? 0}</strong>
            <span>{pick(`次 · 隐藏 ${privacyAudit?.summary?.hit_total ?? 0} 处`, `runs · ${privacyAudit?.summary?.hit_total ?? 0} hits`)}</span>
          </div>
        </div>
        <div className="ade-privacy-kpi">
          <span className="ade-privacy-kpi-label">{pick("敏感拦截", "Blocked Access")}</span>
          <div className="ade-privacy-kpi-val mono">
            <strong>{privacyAudit?.summary?.blocked_total ?? 0}</strong>
            <span>{pick("次高敏访问", "sensitive blocks")}</span>
          </div>
        </div>
      </div>

      {/* Interactive self-test bar */}
      <div className="ade-privacy-test-box">
        <div className="ade-privacy-test-head">
          <span>{pick("即时验证脱敏效果", "Live Redaction Test")}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() =>
              setPrivacyTestText(
                pick(
                  "连接内网 192.168.10.25，api_key=sk-demo987654321，本地目录 C:\\Users\\Alice\\Desktop\\secret",
                  "Host 192.168.10.25, api_key=sk-demo987654321, local dir C:\\Users\\Alice\\Desktop\\secret"
                )
              )
            }
          >
            {pick("填入示例", "Fill Sample")}
          </button>
        </div>
        <div className="ade-privacy-test-row">
          <input
            type="text"
            className="input mono"
            data-testid="privacy-test-input"
            placeholder={pick(
              "粘贴一段含密钥、IP、本机路径或自定义敏感词的文本，立即验证效果...",
              "Paste text containing secrets, IPs, local paths, or keywords to test…"
            )}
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
            <span>{pick("测试效果", "Run Test")}</span>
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
                  ? pick("隐私模式已关闭", "Privacy Gate Disabled")
                  : privacyTestResult.hit_count > 0
                    ? pick(`已隐藏 ${privacyTestResult.hit_count} 处`, `Redacted ${privacyTestResult.hit_count}`)
                    : pick("未命中敏感规则", "No Sensitive Matches")}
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
        <SlidingIndicatorTrack activeKey={privacyAuditFilter} className="ade-pill-tabs" role="tablist" ariaLabel={pick("筛选隐私保护记录", "Filter privacy audit log")}>
          {([
            ["all", t("common.all")],
            ["redacted", pick("自动脱敏", "Redacted")],
            ["blocked", pick("敏感拦截", "Blocked")],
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
                  ? pick(
                      "暂无拦截或脱敏记录。隐私模式开启后，每次自动隐藏敏感信息或拦截高敏文件都会显示在这里；你也可以点击上方「填入示例」立即体验。",
                      "No audit entries yet. When Privacy Gate is enabled, redactions and blocked file accesses appear here. Click \"Fill Sample\" above to test."
                    )
                  : pick("当前筛选分类下暂无记录。", "No entries match this filter.")}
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
                      {isBlocked ? pick("敏感拦截", "Blocked") : pick("自动脱敏", "Redacted")}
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
});
