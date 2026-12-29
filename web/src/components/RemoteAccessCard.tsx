import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldOff,
  Smartphone,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { SelectPopover, type SelectOption } from "./SelectPopover";
import { encodeQrMatrix, qrMatrixToSvgPath } from "../utils/qrSvg";
import { useI18n } from "../i18n";
import "../styles/views/mobile-inbox.css";

type BindMode = "loopback" | "lan" | "tailscale";

interface RemoteAccessStatus {
  enabled: boolean;
  bind_mode: BindMode;
  remote_port?: number | null;
  active_bind_addr?: string | null;
  local_port: number;
  default_lan_ip?: string | null;
  lan_ips: string[];
  tailscale_ips: string[];
  mobile_token_active: boolean;
  token_preview: string;
  token_created_at?: string | null;
  pairing_url: string;
  loopback_preview_url: string;
  listener_error?: string | null;
}

export const RemoteAccessCard: React.FC = () => {
  const { pick, t } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getRemoteAccessStatus();
      setStatus(res);
    } catch (err: any) {
      showToast(err?.message || "读取远程签批状态失败", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setBusy(true);
    try {
      const res = await api.updateRemoteAccessConfig({
        enabled: nextEnabled,
        bind_mode: status?.bind_mode,
      });
      setStatus(res);
      showToast(
        nextEnabled ? "已开启手机远程签批服务" : "已关闭手机远程签批监听",
        nextEnabled ? "ok" : "info"
      );
    } catch (err: any) {
      showToast(err?.message || "切换远程签批状态失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleChangeMode = async (nextMode: string) => {
    const mode = nextMode as BindMode;
    setBusy(true);
    try {
      const res = await api.updateRemoteAccessConfig({
        enabled: status?.enabled,
        bind_mode: mode,
      });
      setStatus(res);
      showToast("已更新远程组网监听模式", "ok");
    } catch (err: any) {
      showToast(err?.message || "更新监听模式失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async () => {
    setBusy(true);
    try {
      const res = (await api.rotateRemoteAccessToken()) as RemoteAccessStatus;
      setStatus(res);
      showToast("已轮换隔离令牌，旧配对链接已失效", "ok");
    } catch (err: any) {
      showToast(err?.message || "轮换令牌失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeTokens = async () => {
    setBusy(true);
    try {
      const res = (await api.revokeRemoteAccessTokens()) as RemoteAccessStatus;
      setStatus(res);
      showToast("已吊销所有移动令牌并停止外部监听", "info");
    } catch (err: any) {
      showToast(err?.message || "吊销令牌失败", "error");
    } finally {
      setBusy(false);
    }
  };

  const effectivePairingUrl = useMemo(() => {
    if (!status) return "";
    return status.pairing_url || status.loopback_preview_url || "";
  }, [status]);

  const qrRender = useMemo(() => {
    if (!status?.enabled || !status.mobile_token_active || !effectivePairingUrl) {
      return null;
    }
    try {
      const matrix = encodeQrMatrix(effectivePairingUrl);
      const path = qrMatrixToSvgPath(matrix);
      return { size: matrix.length, path };
    } catch {
      return null;
    }
  }, [status?.enabled, status?.mobile_token_active, effectivePairingUrl]);

  const handleCopyUrl = async () => {
    if (!effectivePairingUrl) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(effectivePairingUrl);
      } else {
        const ta = document.createElement("textarea");
        ta.value = effectivePairingUrl;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast("已复制手机配对链接", "ok");
    } catch {
      showToast("复制失败，请手动选中链接", "error");
    }
  };

  const modeOptions: SelectOption[] = useMemo(
    () => [
      {
        value: "tailscale",
        label: pick("Tailscale 虚拟组网（推荐 · 跨网点对点加密）", "Tailscale Mesh (Recommended · E2E Encrypted)"),
        shortLabel: pick("Tailscale 虚拟组网（推荐）", "Tailscale (Recommended)"),
        subtitle: pick("仅绑定本机 Tailscale 100.x.y.z 网卡，外网零暴露", "Binds only to local Tailscale 100.x interface; zero public exposure"),
        statusDot: (status?.tailscale_ips?.length ?? 0) > 0 ? "online" : "offline",
      },
      {
        value: "lan",
        label: pick("局域网直连（同 Wi-Fi / 机房内网零云服务器）", "Local Network LAN (Same Wi-Fi · Zero Cloud)"),
        shortLabel: pick("局域网直连（LAN）", "Local Network (LAN)"),
        subtitle: pick("监听同局域网端口，手机连同一 Wi-Fi 扫码即达", "Listens on LAN interface for phones on the same Wi-Fi"),
        statusDot: (status?.lan_ips?.length ?? 0) > 0 ? "online" : "offline",
      },
      {
        value: "loopback",
        label: pick("仅本机回环预览（127.0.0.1 调试验证）", "Loopback Preview Only (127.0.0.1)"),
        shortLabel: pick("仅本机回环预览（127.0.0.1）", "Loopback Only (127.0.0.1)"),
        subtitle: pick("不开启外部网卡监听，仅在本机浏览器预览移动端界面", "No external listener; preview mobile UI locally only"),
        statusDot: "accent",
      },
    ],
    [status?.tailscale_ips?.length, status?.lan_ips?.length, pick]
  );

  const isEnabled = Boolean(status?.enabled);
  const statusText = isEnabled
    ? pick(`已开启 · ${status?.active_bind_addr || "本机预览"}`, `Enabled · ${status?.active_bind_addr || "Local Preview"}`)
    : pick("默认关闭 · 零端口外露", "Off by default · No open port");

  return (
    <section
      className="info-card ade-settings-card ra-card"
      data-testid="remote-access-settings-card"
    >
      <div className="ade-settings-card-head ra-card-head">
        <div className="ra-head-main">
          <div className="ra-title-row">
            <Smartphone size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <h3 className="ra-title-text" title={pick("手机远程签批（局域网 / Tailscale）", "Mobile Remote Approvals (LAN / Tailscale)")}>
              {pick("手机远程签批（局域网 / Tailscale）", "Mobile Remote Approvals (LAN / Tailscale)")}
            </h3>
            <span className={`ra-status-badge ${isEnabled ? "is-on" : ""}`} title={statusText}>
              <span className="ra-status-dot" />
              <span>{statusText}</span>
            </span>
          </div>
          <p>{pick("手机扫码打开极简待办签批页，仅开放脱敏读取与人工放行，零云服务器直连。", "Scan QR on your phone to approve L2 gates & permissions directly over LAN/Tailscale with zero cloud relay.")}</p>
        </div>
        <div className="ra-head-actions">
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("重新探测本机网卡 IP", "Re-detect local network IPs")}
            disabled={loading || busy}
            onClick={() => void loadStatus()}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
          <label className="ade-switch">
            <input
              type="checkbox"
              data-testid="remote-access-enable-switch"
              checked={isEnabled}
              disabled={loading || busy}
              onChange={(e) => void handleToggleEnabled(e.target.checked)}
            />
            <span>{isEnabled ? t("common.enabled") : t("common.disabled")}</span>
          </label>
        </div>
      </div>

      <div className="ade-settings-row">
        <div className="ade-settings-label">
          <strong>{pick("网络监听模式", "Network Listener Mode")}</strong>
          <span>{pick("选择跨网加密组网、局域网直连或仅本机回环调试", "Choose Tailscale mesh, direct LAN, or local loopback preview")}</span>
        </div>
        <SelectPopover
          testId="remote-access-mode-select"
          value={status?.bind_mode || "tailscale"}
          options={modeOptions}
          disabled={loading || busy}
          size="sm"
          minMenuWidth={300}
          maxMenuWidth={380}
          style={{ width: 256, maxWidth: "100%" }}
          ariaLabel={pick("手机远程签批网络监听模式", "Remote approval listener mode")}
          onChange={(val) => void handleChangeMode(val)}
        />
      </div>

      {status && (
        <div className="ra-ip-strip">
          <div className="ra-ip-group">
            <span className="ra-ip-label">Tailscale</span>
            {status.tailscale_ips.length > 0 ? (
              status.tailscale_ips.map((ip) => (
                <span key={ip} className="ra-ip-chip mono is-primary" title={ip}>
                  {ip}
                </span>
              ))
            ) : (
              <span className="ra-ip-chip">{pick("未检测到 100.x 网卡", "No 100.x interface detected")}</span>
            )}
          </div>
          <div className="ra-ip-group">
            <span className="ra-ip-label">{pick("局域网 LAN", "LAN")}</span>
            {status.lan_ips.length > 0 ? (
              status.lan_ips.map((ip) => (
                <span
                  key={ip}
                  className={`ra-ip-chip mono ${ip === status.default_lan_ip ? "is-primary" : ""}`}
                  title={ip}
                >
                  {ip}
                </span>
              ))
            ) : (
              <span className="ra-ip-chip">{pick("未检测到内网 IP", "No LAN IP detected")}</span>
            )}
          </div>
        </div>
      )}

      {status?.listener_error && (
        <div className="ra-callout-error" role="alert">
          <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{status.listener_error}</span>
        </div>
      )}

      {status?.enabled && status.mobile_token_active && (
        <div className="ra-pairing-strip">
          <div className="ra-qr-col">
            <div className="ra-qr-frame">
              {qrRender ? (
                <svg
                  data-testid="remote-access-qr-svg"
                  viewBox={`0 0 ${qrRender.size + 8} ${qrRender.size + 8}`}
                  width="138"
                  height="138"
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label={pick("手机远程签批配对二维码", "Mobile remote approval pairing QR code")}
                >
                  <rect width={qrRender.size + 8} height={qrRender.size + 8} fill="#ffffff" />
                  <path d={qrRender.path} transform="translate(4 4)" fill="#111317" />
                </svg>
              ) : (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                  {pick("QR 暂不可用", "QR unavailable")}
                </span>
              )}
            </div>
            <span className="ra-qr-caption">{pick("离线生成 · 扫码即连", "Offline QR · Scan to pair")}</span>
          </div>

          <div className="ra-meta-col">
            <div className="ra-hairline-rows">
              <div className="ra-hairline-row">
                <span className="ra-row-key">{pick("配对链接", "Pairing URL")}</span>
                <span className="ra-row-val mono" title={effectivePairingUrl}>
                  {effectivePairingUrl || pick("尚未生成", "Not generated")}
                </span>
              </div>
              <div className="ra-hairline-row">
                <span className="ra-row-key">{pick("隔离令牌预览", "Scoped Token")}</span>
                <span className="ra-row-val mono" title={status.token_preview}>
                  {status.token_preview || "—"}
                </span>
              </div>
              <div className="ra-hairline-row">
                <span className="ra-row-key">{pick("安全边界", "Scope Boundary")}</span>
                <span className="ra-row-val-wrap">
                  {pick("仅限待办读取与人工签批，禁止修改设置/插件/隐私开关", "Read-only inbox & L2 approvals only; cannot modify settings, plugins, or privacy")}
                </span>
              </div>
            </div>

            <div className="ra-actions">
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!effectivePairingUrl || busy}
                onClick={() => void handleCopyUrl()}
              >
                <Copy size={11} />
                <span>{pick("复制配对链接", "Copy Link")}</span>
              </button>
              <a
                className="btn btn-xs btn-secondary"
                data-testid="remote-access-preview-link"
                href={status.loopback_preview_url || effectivePairingUrl || "#"}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={11} />
                <span>{pick("本机预览移动页", "Preview Mobile UI")}</span>
              </a>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={busy}
                onClick={() => void handleRotateToken()}
              >
                <KeyRound size={11} />
                <span>{pick("轮换令牌", "Rotate Token")}</span>
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={busy}
                onClick={() => void handleRevokeTokens()}
              >
                <ShieldOff size={11} />
                <span>{pick("一键吊销", "Revoke All")}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {status?.enabled && !status.mobile_token_active && (
        <div className="ra-actions">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={busy}
            onClick={() => void handleRotateToken()}
          >
            <KeyRound size={11} />
            <span>{pick("生成隔离配对令牌", "Generate Scoped Token")}</span>
          </button>
        </div>
      )}
    </section>
  );
};
