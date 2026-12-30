import React from "react";
import {
  AlertCircle,
  ArrowRight,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Rocket,
  ShieldCheck,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import { useUpdateStore } from "../stores/updateStore";
import { openExternalUrl } from "../utils/desktopNotify";
import { formatBytes } from "../features/settings/constants";
import { AgentMarkdown } from "./AgentMarkdown";
import { ModalDialog } from "./ModalDialog";

function formatSpeed(bps: number): string {
  if (!bps || bps < 1024) return `${bps || 0} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

export const UpdateModal: React.FC = () => {
  const { t, isEn, pick } = useI18n();
  const modalOpen = useUpdateStore((s) => s.modalOpen);
  const setModalOpen = useUpdateStore((s) => s.setModalOpen);
  const status = useUpdateStore((s) => s.status);
  const loading = useUpdateStore((s) => s.loading);
  const installing = useUpdateStore((s) => s.installing);
  const downloadNow = useUpdateStore((s) => s.downloadNow);
  const cancelDownload = useUpdateStore((s) => s.cancelDownload);
  const installNow = useUpdateStore((s) => s.installNow);
  const revealDownloaded = useUpdateStore((s) => s.revealDownloaded);
  const skipCurrentLatest = useUpdateStore((s) => s.skipCurrentLatest);

  if (!modalOpen || !status) return null;

  const st = status.status;
  const isDownloading = st === "downloading" || st === "verifying";
  const isReady = st === "ready" || st === "installing";
  const latestVer = status.latest_version || status.current_version;
  const publishedDisplay = status.published_at
    ? (() => {
        const ts = Date.parse(status.published_at!);
        if (Number.isNaN(ts)) return status.published_at;
        try {
          return new Date(ts).toLocaleString(isEn ? "en-US" : "zh-CN", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          });
        } catch {
          return status.published_at;
        }
      })()
    : "";

  return (
    <ModalDialog
      open={modalOpen}
      onClose={() => setModalOpen(false)}
      className="ade-update-modal-dialog"
      ariaLabel={t("update.modalTitle")}
      testId="app-update-modal"
    >
      <div className="ade-update-modal-shell">
        <div className="ade-update-modal-head">
          <div className="ade-update-modal-title-block">
            <div className="ade-update-modal-title-row">
              <h2>{status.release_name || `${t("update.modalTitle")} v${latestVer}`}</h2>
              {status.prerelease && <span className="ade-update-pill is-muted">Pre-release</span>}
            </div>
            <div className="ade-update-modal-ver-bar mono">
              <span>v{status.current_version}</span>
              <ArrowRight size={12} aria-hidden="true" />
              <span className="ade-update-modal-ver-next">v{latestVer}</span>
              {publishedDisplay && (
                <>
                  <span>·</span>
                  <span>{publishedDisplay}</span>
                </>
              )}
            </div>
          </div>
          <button
            type="button"
            className="ade-icon-btn sm"
            data-testid="app-update-modal-close"
            aria-label={t("common.close")}
            onClick={() => setModalOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div className="ade-update-modal-notes" tabIndex={0} role="region" aria-label={t("update.viewNotes")}>
          {status.release_notes && status.release_notes.trim() ? (
            <AgentMarkdown content={status.release_notes} />
          ) : (
            <p className="ade-update-notes-empty">{t("update.noReleaseNotes")}</p>
          )}
        </div>

        <div className="ade-update-modal-pkg-box">
          {status.asset && (
            <div className="ade-update-ready-meta">
              <span className="mono">{status.asset.name}</span>
              <span className="mono">{formatBytes(status.total_bytes || status.asset.size)}</span>
              {status.checksum_verified && (
                <span className="ade-update-pill is-ok">
                  <ShieldCheck size={11} />
                  <span>{t("update.shaVerified")}</span>
                </span>
              )}
            </div>
          )}

          {isDownloading && (
            <div className="ade-update-progress-wrap">
              <div className="ade-update-progress-head mono">
                <span>{st === "verifying" ? t("update.verifying") : t("update.downloading", { v: latestVer })}</span>
                <span>
                  {formatBytes(status.downloaded_bytes)}
                  {status.total_bytes ? ` / ${formatBytes(status.total_bytes)}` : ""}
                  {status.speed_bps ? ` · ${formatSpeed(status.speed_bps)}` : ""}
                  {` · ${Math.round(status.progress_pct)}%`}
                </span>
              </div>
              <div className="ade-update-progress-track" role="progressbar" aria-valuenow={Math.round(status.progress_pct)} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className="ade-update-progress-fill"
                  style={{ width: `${Math.min(100, Math.max(2, status.progress_pct))}%` }}
                />
              </div>
            </div>
          )}

          {isReady && (
            <>
              {status.downloaded_path && (
                <div className="ade-update-path mono" title={status.downloaded_path}>
                  {status.downloaded_path}
                </div>
              )}
              <p className="ade-update-install-hint">{t("update.installHint")}</p>
            </>
          )}

          {st === "error" && status.error && (
            <div className="ade-update-error-msg">
              <AlertCircle size={13} style={{ flexShrink: 0 }} />
              <span>{status.error}</span>
            </div>
          )}
        </div>

        <div className="ade-update-modal-foot">
          <div className="ade-update-modal-foot-left">
            {status.release_url && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={() => void openExternalUrl(status.release_url!)}
              >
                <ExternalLink size={12} />
                <span>{t("update.openReleasePage")}</span>
              </button>
            )}
            {status.update_available && !isDownloading && !isReady && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                data-testid="app-update-modal-skip"
                onClick={() => void skipCurrentLatest()}
              >
                <span>{t("update.skipVersion")}</span>
              </button>
            )}
            {isReady && (
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                data-testid="app-update-modal-reveal"
                onClick={() => void revealDownloaded()}
              >
                <FolderOpen size={12} />
                <span>{t("update.revealPackage")}</span>
              </button>
            )}
          </div>

          <div className="ade-update-modal-foot-right">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setModalOpen(false)}
            >
              {pick("稍后", "Later")}
            </button>

            {isDownloading ? (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                data-testid="app-update-modal-cancel"
                onClick={() => void cancelDownload()}
              >
                <X size={13} />
                <span>{t("update.cancelDownload")}</span>
              </button>
            ) : isReady ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="app-update-modal-install"
                disabled={installing}
                onClick={() => void installNow()}
              >
                {installing ? <Loader2 size={13} className="spin" /> : <Rocket size={13} />}
                <span>{t("update.installAndQuit")}</span>
              </button>
            ) : status.update_available ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="app-update-modal-download"
                disabled={loading}
                onClick={() => void downloadNow()}
              >
                {loading ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                <span>{t("update.downloadNow")}</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </ModalDialog>
  );
};
