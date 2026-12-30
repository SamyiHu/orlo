import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  RefreshCw,
  Rocket,
  ShieldCheck,
  X,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { useUpdateStore } from "../../stores/updateStore";
import { SelectPopover, type SelectOption } from "../../components/SelectPopover";
import { openExternalUrl } from "../../utils/desktopNotify";
import { formatBytes } from "./constants";

interface SoftwareUpdateSectionProps {
  showToast: (msg: string, tone?: "ok" | "error" | "info") => void;
}

function formatSpeed(bps: number): string {
  if (!bps || bps < 1024) return `${bps || 0} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatCheckedAt(iso?: string | null, isEn = false): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  try {
    return new Date(ts).toLocaleString(isEn ? "en-US" : "zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export const SoftwareUpdateSection: React.FC<SoftwareUpdateSectionProps> = React.memo(({ showToast }) => {
  const { t, isEn, pick } = useI18n();
  const status = useUpdateStore((s) => s.status);
  const loading = useUpdateStore((s) => s.loading);
  const installing = useUpdateStore((s) => s.installing);
  const hydrated = useUpdateStore((s) => s.hydrated);
  const refreshStatus = useUpdateStore((s) => s.refreshStatus);
  const checkNow = useUpdateStore((s) => s.checkNow);
  const downloadNow = useUpdateStore((s) => s.downloadNow);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const installNow = useUpdateStore((s) => s.installNow);
  const revealDownloaded = useUpdateStore((s) => s.revealDownloaded);
  const setModalOpen = useUpdateStore((s) => s.setModalOpen);
  const updateConfig = useUpdateStore((s) => s.updateConfig);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [repoDraft, setRepoDraft] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [savingAdvanced, setSavingAdvanced] = useState(false);

  useEffect(() => {
    if (!hydrated) {
      void refreshStatus();
    }
  }, [hydrated, refreshStatus]);

  useEffect(() => {
    if (status?.config) {
      setRepoDraft(status.config.repo || "");
    }
  }, [status?.config?.repo]);

  const assetOptions = useMemo<SelectOption[]>(
    () => [
      { value: "setup_exe", label: t("update.assetSetupExe") },
      { value: "msi", label: t("update.assetMsi") },
      { value: "cli_exe", label: t("update.assetCliExe") },
    ],
    [t]
  );

  const intervalOptions = useMemo<SelectOption[]>(
    () => [
      { value: "1", label: isEn ? "Every 1 hour" : "每 1 小时" },
      { value: "6", label: isEn ? "Every 6 hours" : "每 6 小时" },
      { value: "12", label: isEn ? "Every 12 hours" : "每 12 小时" },
      { value: "24", label: isEn ? "Every 24 hours" : "每 24 小时" },
      { value: "72", label: isEn ? "Every 3 days" : "每 3 天" },
    ],
    [isEn]
  );

  const st = status?.status || "idle";
  const isChecking = loading || st === "checking";
  const isDownloading = st === "downloading" || st === "verifying";
  const isReady = st === "ready" || st === "installing";
  const latestVer = status?.latest_version || "";

  const authLabel = useMemo(() => {
    switch (status?.auth_source) {
      case "gh_cli":
        return t("update.authGh");
      case "token":
        return t("update.authToken");
      case "env":
        return t("update.authEnv");
      default:
        return t("update.authNone");
    }
  }, [status?.auth_source, t]);

  const statusBadge = useMemo(() => {
    if (isChecking) {
      return { tone: "muted", text: t("update.checking") };
    }
    if (st === "ready") {
      return { tone: "ok", text: t("update.ready", { v: latestVer }) };
    }
    if (st === "installing") {
      return { tone: "accent", text: t("update.installing") };
    }
    if (st === "downloading") {
      return { tone: "accent", text: t("update.downloading", { v: latestVer }) };
    }
    if (st === "verifying") {
      return { tone: "accent", text: t("update.verifying") };
    }
    if (st === "available") {
      return { tone: "accent", text: t("update.available", { v: latestVer }) };
    }
    if (st === "up_to_date") {
      return { tone: "ok", text: t("update.upToDate") };
    }
    if (st === "error") {
      return { tone: "danger", text: t("update.error") };
    }
    return { tone: "muted", text: t("update.neverChecked") };
  }, [isChecking, st, latestVer, t]);

  const handleSaveAdvanced = async () => {
    setSavingAdvanced(true);
    try {
      const patch: Record<string, any> = { repo: repoDraft.trim() };
      if (tokenDraft.trim()) {
        patch.github_token = tokenDraft.trim();
      }
      const res = await updateConfig(patch);
      if (res) {
        setTokenDraft("");
        showToast(pick("已保存更新源设置", "Saved update source settings"), "ok");
      }
    } finally {
      setSavingAdvanced(false);
    }
  };

  const handleClearToken = async () => {
    setSavingAdvanced(true);
    try {
      const res = await updateConfig({ github_token: "" });
      if (res) {
        setTokenDraft("");
        showToast(pick("已清除自定义 GitHub Token", "Cleared custom GitHub token"), "info");
      }
    } finally {
      setSavingAdvanced(false);
    }
  };

  const cfg = status?.config;

  return (
    <div className="ade-settings-section" data-testid="settings-update-section">
      <div className="ade-settings-section-bar">
        <h3>{t("update.sectionTitle")}</h3>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          data-testid="settings-update-check-btn"
          disabled={isChecking || isDownloading}
          onClick={() => void checkNow({ ignore_skipped: true })}
        >
          {isChecking ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
          <span>{isChecking ? t("update.checking") : t("update.checkNow")}</span>
        </button>
      </div>

      <section className="info-card ade-settings-card is-grouped">
        {/* Status Summary Row */}
        <div className="ade-settings-row ade-update-summary-row" data-testid="settings-update-status-row">
          <div className="ade-settings-label">
            <div className="ade-update-ver-line">
              <strong>{t("update.currentVersion")}</strong>
              <span className="ade-update-pill mono" data-testid="settings-update-current-ver">
                v{status?.current_version || "..."}
              </span>
              <span
                className={`ade-update-pill is-${statusBadge.tone}`}
                data-testid="settings-update-status-badge"
              >
                {statusBadge.tone === "ok" && <CheckCircle2 size={11} />}
                {statusBadge.tone === "danger" && <AlertCircle size={11} />}
                {isDownloading && <Loader2 size={11} className="spin" />}
                <span>{statusBadge.text}</span>
              </span>
              {status?.skipped && (
                <span className="ade-update-pill is-muted">{t("update.skippedBadge")}</span>
              )}
            </div>
            <span className="ade-update-meta">
              <span className="mono">{status?.repo || status?.default_repo || ""}</span>
              <span>·</span>
              <span>{authLabel}</span>
              <span>·</span>
              <span>
                {status?.last_checked_at
                  ? t("update.lastChecked", { time: formatCheckedAt(status.last_checked_at, isEn) })
                  : t("update.neverChecked")}
              </span>
            </span>
          </div>

          <div className="ade-update-actions">
            {st === "available" && (
              <>
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  data-testid="settings-update-notes-btn"
                  onClick={() => setModalOpen(true)}
                >
                  <span>{t("update.viewNotes")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  data-testid="settings-update-download-btn"
                  disabled={loading}
                  onClick={() => void downloadNow()}
                >
                  <Download size={12} />
                  <span>{t("update.downloadNow")}</span>
                </button>
              </>
            )}

            {isDownloading && (
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                data-testid="settings-update-cancel-btn"
                onClick={() => void cancelDownload()}
              >
                <X size={12} />
                <span>{t("update.cancelDownload")}</span>
              </button>
            )}

            {isReady && (
              <>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  data-testid="settings-update-notes-btn"
                  onClick={() => setModalOpen(true)}
                >
                  <span>{t("update.viewNotes")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  data-testid="settings-update-reveal-btn"
                  onClick={() => void revealDownloaded()}
                >
                  <FolderOpen size={12} />
                  <span>{t("update.revealPackage")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  data-testid="settings-update-install-btn"
                  disabled={installing}
                  onClick={() => void installNow()}
                >
                  {installing ? <Loader2 size={12} className="spin" /> : <Rocket size={12} />}
                  <span>{t("update.installNow")}</span>
                </button>
              </>
            )}

            {st === "up_to_date" && status?.release_url && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => void openExternalUrl(status.release_url!)}
              >
                <ExternalLink size={12} />
                <span>{t("update.openReleasePage")}</span>
              </button>
            )}
          </div>
        </div>

        {/* Live Progress / Ready Details / Error Detail */}
        {(isDownloading || isReady || st === "error") && (
          <div className="ade-update-detail-strip" data-testid="settings-update-detail-strip">
            {isDownloading && (
              <div className="ade-update-progress-wrap">
                <div className="ade-update-progress-head mono">
                  <span>{status?.asset?.name || ""}</span>
                  <span>
                    {formatBytes(status?.downloaded_bytes || 0)}
                    {status?.total_bytes ? ` / ${formatBytes(status.total_bytes)}` : ""}
                    {status?.speed_bps ? ` · ${formatSpeed(status.speed_bps)}` : ""}
                    {` · ${Math.round(status?.progress_pct || 0)}%`}
                  </span>
                </div>
                <div className="ade-update-progress-track" role="progressbar" aria-valuenow={Math.round(status?.progress_pct || 0)} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className="ade-update-progress-fill"
                    style={{ width: `${Math.min(100, Math.max(2, status?.progress_pct || 0))}%` }}
                  />
                </div>
              </div>
            )}

            {isReady && status?.asset && (
              <div className="ade-update-ready-row">
                <div className="ade-update-ready-meta">
                  <span className="mono">{status.asset.name}</span>
                  <span className="mono">{formatBytes(status.total_bytes || status.asset.size)}</span>
                  {status.checksum_verified && (
                    <span className="ade-update-pill is-ok" data-testid="settings-update-sha-badge">
                      <ShieldCheck size={11} />
                      <span>{t("update.shaVerified")}</span>
                    </span>
                  )}
                </div>
                {status.downloaded_path && (
                  <div className="ade-update-path mono" title={status.downloaded_path}>
                    {status.downloaded_path}
                  </div>
                )}
              </div>
            )}

            {st === "error" && status?.error && (
              <div className="ade-update-error-msg">
                <AlertCircle size={13} style={{ flexShrink: 0 }} />
                <span>{status.error}</span>
              </div>
            )}
          </div>
        )}

        {/* Auto-check toggle */}
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("update.autoCheck")}</strong>
            <span>{t("update.autoCheckDesc")}</span>
          </div>
          <label className="ade-switch">
            <input
              type="checkbox"
              data-testid="settings-update-autocheck-toggle"
              checked={cfg ? cfg.auto_check : true}
              onChange={(e) => void updateConfig({ auto_check: e.target.checked })}
            />
            <span>{(cfg ? cfg.auto_check : true) ? t("common.enabled") : t("common.disabled")}</span>
          </label>
        </div>

        {/* Auto-download toggle */}
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("update.autoDownload")}</strong>
            <span>{t("update.autoDownloadDesc")}</span>
          </div>
          <label className="ade-switch">
            <input
              type="checkbox"
              data-testid="settings-update-autodownload-toggle"
              checked={cfg ? cfg.auto_download : true}
              onChange={(e) => void updateConfig({ auto_download: e.target.checked })}
            />
            <span>{(cfg ? cfg.auto_download : true) ? t("common.enabled") : t("common.disabled")}</span>
          </label>
        </div>

        {/* Include pre-release toggle */}
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("update.includePrerelease")}</strong>
            <span>{t("update.includePrereleaseDesc")}</span>
          </div>
          <label className="ade-switch">
            <input
              type="checkbox"
              data-testid="settings-update-prerelease-toggle"
              checked={Boolean(cfg?.include_prerelease)}
              onChange={(e) => void updateConfig({ include_prerelease: e.target.checked })}
            />
            <span>{cfg?.include_prerelease ? t("common.enabled") : t("common.disabled")}</span>
          </label>
        </div>

        {/* Preferred asset selector */}
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("update.preferredAsset")}</strong>
            <span>{t("update.preferredAssetDesc")}</span>
          </div>
          <div style={{ width: 230, flexShrink: 0 }}>
            <SelectPopover
              value={cfg?.preferred_asset || "setup_exe"}
              options={assetOptions}
              onChange={(val) =>
                void updateConfig({ preferred_asset: val as "setup_exe" | "msi" | "cli_exe" })
              }
              size="md"
            />
          </div>
        </div>

        {/* Check interval selector */}
        <div className="ade-settings-row">
          <div className="ade-settings-label">
            <strong>{t("update.intervalLabel")}</strong>
            <span>{t("update.intervalDesc")}</span>
          </div>
          <div style={{ width: 170, flexShrink: 0 }}>
            <SelectPopover
              value={String(cfg?.check_interval_hours || 6)}
              options={intervalOptions}
              onChange={(val) => void updateConfig({ check_interval_hours: Number(val) || 6 })}
              size="md"
            />
          </div>
        </div>

        {/* Collapsible Advanced Source & Token */}
        <div className="ade-update-advanced-wrap">
          <button
            type="button"
            className="ade-update-advanced-toggle"
            data-testid="settings-update-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t("update.advancedToggle")}</span>
            {cfg?.has_custom_token && (
              <span className="ade-update-pill is-ok">{t("update.tokenSaved")}</span>
            )}
          </button>

          {advancedOpen && (
            <div className="ade-update-advanced-body">
              <div className="ade-update-field-grid">
                <label className="ade-update-field">
                  <span>{t("update.repoLabel")}</span>
                  <input
                    type="text"
                    className="input mono"
                    data-testid="settings-update-repo-input"
                    value={repoDraft}
                    onChange={(e) => setRepoDraft(e.target.value)}
                    placeholder={t("update.repoPlaceholder", {
                      repo: status?.default_repo || "SamyiHu/orlo",
                    })}
                  />
                </label>

                <label className="ade-update-field">
                  <span>{t("update.tokenLabel")}</span>
                  <input
                    type="password"
                    className="input mono"
                    autoComplete="off"
                    data-testid="settings-update-token-input"
                    value={tokenDraft}
                    onChange={(e) => setTokenDraft(e.target.value)}
                    placeholder={
                      cfg?.has_custom_token
                        ? t("update.tokenPlaceholder")
                        : t("update.tokenPlaceholderEmpty")
                    }
                  />
                </label>
              </div>

              <div className="ade-update-advanced-actions">
                {cfg?.has_custom_token && (
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    disabled={savingAdvanced}
                    onClick={() => void handleClearToken()}
                  >
                    {t("update.tokenClear")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  data-testid="settings-update-save-advanced-btn"
                  disabled={savingAdvanced}
                  onClick={() => void handleSaveAdvanced()}
                >
                  {savingAdvanced ? <Loader2 size={12} className="spin" /> : null}
                  <span>{t("update.saveAdvanced")}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
});
