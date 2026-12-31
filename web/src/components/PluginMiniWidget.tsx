import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Blocks,
  Bot,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Compass,
  Cpu,
  Database,
  ExternalLink,
  Film,
  FolderKanban,
  GitBranch,
  Globe,
  Layers,
  Maximize2,
  Monitor,
  PanelRight,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  Send,
  Sparkles,
  SquareTerminal,
  Wrench,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api, appendAuthToken, getAuthToken, resolveApiUrl } from "../api/client";
import { isLocalHttpUrl, usePluginUiStore } from "../stores/pluginUiStore";
import type { PluginInfo } from "../types";
import { DshPluginHost } from "./DshPluginHost";
import { SelectPopover } from "./SelectPopover";
import { VisioNativeView } from "./VisioNativeView";

export function getPluginProxyUrl(toolId: string, subpath: string): string {
  const clean = subpath.replace(/^\/+/, "");
  return appendAuthToken(`/api/plugins/${encodeURIComponent(toolId)}/proxy/${clean}`);
}

export function getPluginFrameProxyUrl(toolId: string): string {
  const tid = encodeURIComponent(toolId.trim());
  const token = getAuthToken();
  if (token) {
    return resolveApiUrl(`/api/plugins/${tid}/frame/${encodeURIComponent(token)}/`);
  }
  return resolveApiUrl(`/api/plugins/${tid}/proxy/`);
}

export function resolvePluginIframeUrl(
  plugin?: PluginInfo | null,
  fallbackUrl?: string | null
): string {
  const rawUrl = (fallbackUrl || plugin?.web_url || "").trim();
  const pid = (plugin?.tool_id || plugin?.id || "").trim();
  if (
    pid &&
    rawUrl &&
    isLocalHttpUrl(rawUrl) &&
    (plugin?.ui?.iframe_via_proxy === true || getNativePluginRenderer(plugin) === "serialkit")
  ) {
    return getPluginFrameProxyUrl(pid);
  }
  return rawUrl;
}

export type NativePluginRendererKind = "serialkit" | "visio";

export function getNativePluginRenderer(plugin?: PluginInfo | null): NativePluginRendererKind | null {
  if (!plugin) return null;
  const renderer = plugin.ui?.renderer;
  const id = (plugin.tool_id || plugin.id || "").toLowerCase();
  if (renderer === "serialkit" || id === "serialkit") return "serialkit";
  if (renderer === "visio" || id === "dsh-visio") return "visio";
  return null;
}

export function hasNativePluginRenderer(plugin?: PluginInfo | null): boolean {
  return getNativePluginRenderer(plugin) !== null;
}

export const VisioGlyph: React.FC<{ size?: number; className?: string }> = ({
  size = 14,
  className = "",
}) => (
  <svg
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <rect x="2" y="2.2" width="5.2" height="4.2" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
    <rect x="8.8" y="9.6" width="5.2" height="4.2" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
    <path
      d="M7.2 4.3h3.2a1 1 0 0 1 1 1v4.3M4.6 6.4v4.3a1 1 0 0 0 1 1h3.2"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      opacity="0.78"
    />
  </svg>
);

export const SerialGlyph: React.FC<{ size?: number; className?: string }> = ({
  size = 14,
  className = "",
}) => (
  <svg
    viewBox="0 0 16 16"
    width={size}
    height={size}
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="1.2"
      y="2.2"
      width="13.6"
      height="11.6"
      rx="2.4"
      stroke="currentColor"
      strokeWidth="1.25"
      opacity="0.62"
    />
    <path
      d="M3.2 10.4h2.1V6.2h2.3v4.2h2.2V6.2h2.4"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export function renderPluginIcon(
  iconName?: string | null,
  pluginId?: string | null,
  size = 14,
  className = ""
): React.ReactNode {
  switch ((iconName || "").trim().toLowerCase()) {
    case "globe":
      return <Globe size={size} className={className} />;
    case "compass":
      return <Compass size={size} className={className} />;
    case "terminal":
    case "square-terminal":
      return <SquareTerminal size={size} className={className} />;
    case "cpu":
      return <Cpu size={size} className={className} />;
    case "folder-kanban":
    case "kanban":
      return <FolderKanban size={size} className={className} />;
    case "blocks":
      return <Blocks size={size} className={className} />;
    case "layers":
      return <Layers size={size} className={className} />;
    case "monitor":
      return <Monitor size={size} className={className} />;
    case "sparkles":
      return <Sparkles size={size} className={className} />;
    case "bot":
      return <Bot size={size} className={className} />;
    case "database":
      return <Database size={size} className={className} />;
    case "wrench":
      return <Wrench size={size} className={className} />;
    case "panel-right":
      return <PanelRight size={size} className={className} />;
    case "git-branch":
      return <GitBranch size={size} className={className} />;
    case "activity":
      return <Activity size={size} className={className} />;
    case "film":
    case "video":
    case "clapperboard":
      return <Film size={size} className={className} />;
    case "zap":
    case "flame":
      return <Zap size={size} className={className} />;
    case "serial":
      return <SerialGlyph size={size} className={className} />;
    case "visio":
      return <VisioGlyph size={size} className={className} />;
    default:
      break;
  }

  const low = (pluginId || "").toLowerCase();
  if (low.includes("flow") || low.includes("video")) {
    return <Film size={size} className={className} />;
  }
  if (low.includes("colab")) {
    return <Cpu size={size} className={className} />;
  }
  if (low.includes("serial") || low.includes("uart")) {
    return <SerialGlyph size={size} className={className} />;
  }
  if (low.includes("mcu") || low.includes("svd") || low.includes("cdb")) {
    return <Cpu size={size} className={className} />;
  }
  if (low.includes("scope") || low.includes("instrument")) {
    return <Activity size={size} className={className} />;
  }
  if (low.includes("visio")) {
    return <VisioGlyph size={size} className={className} />;
  }
  if (low.includes("media")) {
    return <Globe size={size} className={className} />;
  }
  return <Blocks size={size} className={className} />;
}

export const PluginGlyph: React.FC<{
  iconName?: string | null;
  pluginId?: string;
  plugin?: PluginInfo | null;
  size?: number;
  className?: string;
}> = ({ iconName, pluginId, plugin, size = 14, className = "" }) => {
  const resolvedIcon = iconName || plugin?.ui?.header_icon || plugin?.ui?.nav_icon;
  const resolvedId = pluginId || plugin?.tool_id || plugin?.id;
  return <>{renderPluginIcon(resolvedIcon, resolvedId, size, className)}</>;
};

interface SerialPortEntry {
  path: string;
  manufacturer?: string;
  friendlyName?: string;
}

interface SerialFrameEntry {
  seq?: number;
  timestamp?: string;
  direction?: "tx" | "rx" | string;
  text?: string;
  hex?: string;
  raw?: string;
  bytes?: number[];
}

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

function formatFrameTime(ts?: string): string {
  const s = String(ts || "");
  const m = s.match(/T(\d{2}:\d{2}:\d{2})\.?(\d{0,3})/);
  if (m) return `${m[1]}.${(m[2] || "000").padEnd(3, "0").slice(0, 3)}`;
  return s.slice(11, 23) || "--:--:--";
}

function formatHexString(raw: string): string {
  const clean = raw.replace(/\s+/g, "").toUpperCase();
  return clean.replace(/(.{2})(?=.)/g, "$1 ");
}

function decodeSerialFrame(frame: SerialFrameEntry, mode: "auto" | "text" | "hex"): string {
  const hexRaw =
    typeof frame.hex === "string"
      ? frame.hex
      : typeof frame.raw === "string"
        ? frame.raw
        : Array.isArray(frame.bytes)
          ? frame.bytes.map((b) => b.toString(16).padStart(2, "0")).join("")
          : "";
  const textRaw = typeof frame.text === "string" ? frame.text : "";

  if (mode === "hex") {
    return hexRaw ? formatHexString(hexRaw) : textRaw;
  }
  if (mode === "text") {
    if (textRaw) return textRaw;
    if (!hexRaw) return "";
    try {
      const clean = hexRaw.replace(/\s+/g, "");
      const bytes = new Uint8Array(clean.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      }
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return formatHexString(hexRaw);
    }
  }
  // auto: prefer printable text, fall back to HEX if control chars dominate
  if (textRaw) {
    const nonPrint = (textRaw.match(/[\x00-\x08\x0E-\x1F\uFFFD]/g) || []).length;
    if (nonPrint === 0 || nonPrint * 4 < textRaw.length) {
      return textRaw;
    }
  }
  return hexRaw ? formatHexString(hexRaw) : textRaw;
}

export const SerialkitNativeView: React.FC<{
  plugin: PluginInfo;
  compact?: boolean;
  onOpenFloating?: () => void;
  onSwitchToWeb?: () => void;
  onShowToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}> = ({ plugin, compact = false, onOpenFloating, onSwitchToWeb, onShowToast }) => {
  const pluginId = plugin.tool_id || plugin.id || "serialkit";
  const serialDecode = usePluginUiStore((s) => s.serialDecode);
  const setSerialDecode = usePluginUiStore((s) => s.setSerialDecode);
  const setLiveDockSummary = usePluginUiStore((s) => s.setLiveDockSummary);

  const [hubOnline, setHubOnline] = useState(false);
  const [connected, setConnected] = useState(false);
  const [ownsPort, setOwnsPort] = useState(true);
  const [statusLabel, setStatusLabel] = useState("检测中…");
  const [rate, setRate] = useState(0);
  const [ports, setPorts] = useState<SerialPortEntry[]>([]);
  const [selectedPort, setSelectedPort] = useState("");
  const [baud, setBaud] = useState(115200);
  const [frames, setFrames] = useState<SerialFrameEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [startingHub, setStartingHub] = useState(false);
  const [error, setError] = useState("");
  const [txInput, setTxInput] = useState("");
  const [txHex, setTxHex] = useState(false);
  const [txCrLf, setTxCrLf] = useState(true);

  const lastSeqRef = useRef<number | null>(null);
  const lastAtRef = useRef<number>(Date.now());
  const listRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);

  const loadPorts = useCallback(async () => {
    try {
      const resp = await fetch(getPluginProxyUrl(pluginId, "api/ports"));
      if (!resp.ok) return;
      const data = await resp.json();
      const list: SerialPortEntry[] = Array.isArray(data?.ports) ? data.ports : [];
      setPorts(list);
      setSelectedPort((cur) => (list.some((p) => p.path === cur) ? cur : list[0]?.path || ""));
    } catch {
      setPorts([]);
    }
  }, [pluginId]);

  const pollStatus = useCallback(async () => {
    if (document.hidden) return;
    try {
      const resp = await fetch(getPluginProxyUrl(pluginId, "api/status"));
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) {
          setError(`代理访问受限 (HTTP ${resp.status})`);
        }
        throw new Error(`HTTP ${resp.status}`);
      }
      setError((cur) => (cur.startsWith("代理访问受限") ? "" : cur));
      const data = await resp.json();
      const active = data?.active ?? null;
      const seq = Number(data?.seq ?? 0);
      const now = Date.now();
      const elapsed = Math.max(0.2, (now - lastAtRef.current) / 1000);
      const nextRate =
        lastSeqRef.current === null ? 0 : Math.max(0, Math.round((seq - lastSeqRef.current) / elapsed));
      lastSeqRef.current = seq;
      lastAtRef.current = now;

      const isConn = Boolean(active);
      const nextLabel = isConn
        ? `${active?.config?.path ?? ""} · ${active?.config?.baudRate ?? ""}`
        : "未连接";
      setHubOnline(true);
      setConnected(isConn);
      setOwnsPort(active?.ownsPort !== false);
      setStatusLabel(nextLabel);
      setRate(nextRate);
      setLiveDockSummary(pluginId, {
        online: true,
        connected: isConn,
        label: nextLabel,
        rate: nextRate,
      });
    } catch {
      setHubOnline(false);
      setConnected(false);
      setStatusLabel("Hub 离线");
      setRate(0);
      setLiveDockSummary(pluginId, {
        online: false,
        connected: false,
        label: "Hub 离线",
        rate: 0,
      });
    }
  }, [pluginId, setLiveDockSummary]);

  const pollFrames = useCallback(async () => {
    if (document.hidden) return;
    try {
      const limit = compact ? 18 : 40;
      const resp = await fetch(getPluginProxyUrl(pluginId, `api/frames?limit=${limit}`));
      if (!resp.ok) return;
      const data = await resp.json();
      setFrames(Array.isArray(data?.frames) ? data.frames : []);
    } catch {
      // ignore transient errors
    }
  }, [pluginId, compact]);

  useEffect(() => {
    void pollStatus();
    const t = window.setInterval(() => void pollStatus(), 2000);
    return () => window.clearInterval(t);
  }, [pollStatus]);

  useEffect(() => {
    if (!hubOnline) return;
    if (!connected) void loadPorts();
  }, [hubOnline, connected, loadPorts]);

  useEffect(() => {
    if (!hubOnline) {
      setFrames([]);
      return;
    }
    followRef.current = true;
    void pollFrames();
    const t = window.setInterval(() => void pollFrames(), 1200);
    return () => window.clearInterval(t);
  }, [hubOnline, pollFrames]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || !serialDecode.follow || !followRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [frames, serialDecode.follow]);

  const handleStartHub = async () => {
    setStartingHub(true);
    setError("");
    try {
      await api.startSerialkit();
      onShowToast?.("serialkit Hub 已启动", "ok");
      await pollStatus();
      await loadPorts();
    } catch (e: any) {
      setError(e?.message || "启动 uartd Hub 失败");
    } finally {
      setStartingHub(false);
    }
  };

  const handleConnect = async () => {
    if (!selectedPort) return;
    setBusy(true);
    setError("");
    try {
      const resp = await fetch(getPluginProxyUrl(pluginId, "api/connect"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: selectedPort,
          baudRate: baud,
          encoding: "utf8",
          protocol: "line",
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.ok === false) {
        throw new Error(data?.error || `连接失败 (HTTP ${resp.status})`);
      }
      await pollStatus();
      await pollFrames();
    } catch (e: any) {
      setError(e?.message || "连接串口失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError("");
    try {
      const resp = await fetch(getPluginProxyUrl(pluginId, "api/disconnect"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      await pollStatus();
    } catch (e: any) {
      setError(e?.message || "断开失败");
    } finally {
      setBusy(false);
    }
  };

  const handleSend = async () => {
    const raw = txInput;
    if (!raw.trim() || !connected) return;
    setError("");
    try {
      const payload = txHex
        ? { data: raw.replace(/\s+/g, ""), encoding: "hex" }
        : { data: txCrLf ? `${raw}\r\n` : raw, encoding: "utf8" };
      const resp = await fetch(getPluginProxyUrl(pluginId, "api/write"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.ok === false) {
        throw new Error(data?.error || `发送失败 (HTTP ${resp.status})`);
      }
      setTxInput("");
      void pollFrames();
    } catch (e: any) {
      setError(e?.message || "发送失败");
    }
  };

  if (compact && !hubOnline) {
    return (
      <div className="ade-serial-native is-compact">
        <div className="ade-serial-offline-card">
          <div className="ade-serial-offline-title">
            <span className="dot error" />
            <span>本地串口 Hub 未启动</span>
          </div>
          <div className="ade-serial-offline-hint">
            启动后即可在此快速连接并收发串口数据
          </div>
          {error && <div className="ade-serial-offline-err">{error}</div>}
          <button
            type="button"
            className="btn btn-xs btn-secondary ade-serial-start-btn"
            disabled={startingHub}
            onClick={() => void handleStartHub()}
          >
            <Play size={11} />
            <span>{startingHub ? "启动中…" : "启动 Hub"}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`ade-serial-native ${compact ? "is-compact" : ""}`}>
      {/* Connection / Hub control row (hidden when compact & disconnected to keep single toolbar) */}
      {!(compact && hubOnline && !connected) && (
        <div className="ade-serial-ctrl-row">
          <span className={`dot ${connected ? "online" : hubOnline ? "" : "error"}`} />
          <span className="ade-serial-status-txt mono">{statusLabel}</span>
          {connected && rate > 0 && <span className="ade-serial-rate mono">{rate}/s</span>}
          <span style={{ flex: 1 }} />
          {!hubOnline ? (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={startingHub}
              onClick={() => void handleStartHub()}
            >
              <Play size={11} />
              <span>{startingHub ? "启动中…" : "启动 Hub"}</span>
            </button>
          ) : connected ? (
            <button
              type="button"
              className="btn btn-xs btn-ghost ade-serial-disconnect"
              disabled={busy}
              onClick={() => void handleDisconnect()}
            >
              {busy ? "断开中…" : "断开"}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title="刷新可用串口"
              onClick={() => void loadPorts()}
            >
              <RefreshCw size={11} />
            </button>
          )}
        </div>
      )}

      {hubOnline && !connected && (
        <div className="ade-serial-connect-row">
          <SelectPopover
            size="xs"
            mono
            className="ade-serial-select"
            style={{ flex: 1, minWidth: 0 }}
            minMenuWidth={200}
            ariaLabel="选择串口"
            placeholder="无可用串口"
            disabled={ports.length === 0}
            value={selectedPort}
            options={
              ports.length === 0
                ? [{ value: "", label: "无可用串口", disabled: true }]
                : ports.map((pt) => ({
                    value: pt.path,
                    label: pt.path,
                    subtitle: pt.friendlyName || undefined,
                  }))
            }
            onChange={(val) => setSelectedPort(val)}
          />
          <SelectPopover
            size="xs"
            mono
            className="ade-serial-select ade-serial-baud"
            style={{ width: 92, flexShrink: 0 }}
            minMenuWidth={100}
            ariaLabel="波特率"
            value={String(baud)}
            options={BAUD_RATES.map((b) => ({ value: String(b), label: String(b) }))}
            onChange={(val) => setBaud(Number(val))}
          />
          <button
            type="button"
            className={`btn btn-xs ${compact ? "btn-secondary" : "btn-primary"}`}
            disabled={busy || !selectedPort}
            onClick={() => void handleConnect()}
          >
            {busy ? "连接中…" : "连接"}
          </button>
          {compact && (
            <button
              type="button"
              className="ade-widget-ico-btn"
              title="刷新可用串口"
              onClick={() => void loadPorts()}
            >
              <RefreshCw size={11} />
            </button>
          )}
        </div>
      )}

      {connected && !ownsPort && (
        <div className="ade-serial-agent-banner">
          Agent 正在占用此串口：当前为只读监视模式
        </div>
      )}

      {error && <div className="ade-serial-error">{error}</div>}

      {/* Frame stream */}
      <div
        ref={listRef}
        className="ade-serial-frames"
        onScroll={(e) => {
          const el = e.currentTarget;
          followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {!hubOnline ? (
          <div className="ade-serial-empty">
            uartd 本地 Hub（{plugin.web_url || "127.0.0.1:8787"}）尚未运行，点击右上角「启动 Hub」即可接入。
          </div>
        ) : frames.length === 0 ? (
          <div className="ade-serial-empty">
            {compact
              ? connected
                ? "等待收发数据…"
                : "选择串口后点击连接"
              : connected
                ? "串口已连接，等待收发数据…"
                : "选择串口并点击连接，或等待 Agent 打开串口。"}
          </div>
        ) : (
          frames.map((frame, i) => {
            const isTx = String(frame.direction || "").toLowerCase() === "tx";
            return (
              <div key={`${frame.seq ?? i}`} className="ade-serial-frame-row mono">
                <span className="ade-serial-ts">{formatFrameTime(frame.timestamp)}</span>
                <span className={`ade-serial-dir ${isTx ? "tx" : "rx"}`}>
                  {isTx ? "TX" : "RX"}
                </span>
                <span className="ade-serial-payload">
                  {decodeSerialFrame(frame, serialDecode.format)}
                </span>
              </div>
            );
          })
        )}
      </div>

      {/* Quick TX row when connected */}
      {connected && ownsPort && (
        <form
          className="ade-serial-tx-row"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
        >
          <input
            type="text"
            className="ade-serial-tx-input mono"
            placeholder={txHex ? "发送 HEX（如 AA 55 01）…" : "发送串口指令…"}
            value={txInput}
            onChange={(e) => setTxInput(e.target.value)}
          />
          <button
            type="button"
            className={`ade-serial-tx-opt ${txHex ? "active" : ""}`}
            title="切换 HEX 发送"
            onClick={() => setTxHex((v) => !v)}
          >
            HEX
          </button>
          {!txHex && (
            <button
              type="button"
              className={`ade-serial-tx-opt ${txCrLf ? "active" : ""}`}
              title="末尾附加 CRLF (\\r\\n)"
              onClick={() => setTxCrLf((v) => !v)}
            >
              \r\n
            </button>
          )}
          <button
            type="submit"
            className="btn btn-xs btn-primary"
            disabled={!txInput.trim()}
            title="发送"
          >
            <Send size={11} />
          </button>
        </form>
      )}

      {/* Footer decode & follow controls */}
      {compact ? (
        (connected || frames.length > 0) && (
          <div className="ade-serial-foot">
            <div className="ade-mgr-seg-group" role="group" aria-label="解码格式">
              {(["auto", "text", "hex"] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  className={`ade-mgr-toggle ${serialDecode.format === fmt ? "on" : ""}`}
                  aria-pressed={serialDecode.format === fmt}
                  onClick={() => setSerialDecode({ format: fmt })}
                >
                  {fmt === "auto" ? "自动" : fmt === "text" ? "文本" : "HEX"}
                </button>
              ))}
            </div>
          </div>
        )
      ) : (
        <div className="ade-serial-foot">
          <span className="ade-serial-foot-lbl">解码</span>
          {(["auto", "text", "hex"] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              className={`ade-serial-fmt-btn ${serialDecode.format === fmt ? "active" : ""}`}
              onClick={() => setSerialDecode({ format: fmt })}
            >
              {fmt === "auto" ? "自动" : fmt === "text" ? "文本" : "HEX"}
            </button>
          ))}
          <button
            type="button"
            className={`ade-serial-fmt-btn ${serialDecode.follow ? "active" : ""}`}
            title="收到新帧时自动滚到底部"
            onClick={() => setSerialDecode({ follow: !serialDecode.follow })}
          >
            自动滚底
          </button>
          <span style={{ flex: 1 }} />
          {onSwitchToWeb && (
            <button type="button" className="ade-serial-fmt-btn" onClick={onSwitchToWeb}>
              网页版
            </button>
          )}
          {onOpenFloating && (
            <button
              type="button"
              className="ade-serial-link-btn"
              onClick={onOpenFloating}
            >
              完整控制台
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export const IframeMiniView: React.FC<{
  url: string;
  title: string;
  height?: number;
  initialZoom?: number;
  compact?: boolean;
  externalReloadKey?: number;
  onZoomChange?: (zoom: number) => void;
}> = ({
  url,
  title,
  height = 280,
  initialZoom = 0.85,
  compact = false,
  externalReloadKey = 0,
  onZoomChange,
}) => {
  const [zoom, setZoom] = useState(compact ? 1 : initialZoom);
  const [reloadKey, setReloadKey] = useState(0);

  const changeZoom = (next: number) => {
    const clamped = Math.min(1.6, Math.max(0.5, Number(next.toFixed(2))));
    setZoom(clamped);
    onZoomChange?.(clamped);
  };

  return (
    <div className="ade-plugin-mini-iframe-wrap">
      {!compact && (
        <div className="ade-plugin-mini-toolbar">
          <span className="mono truncate" style={{ flex: 1, fontSize: 10.5, color: "var(--text-subtle)" }}>
            {url}
          </span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="缩小"
            onClick={() => changeZoom(zoom - 0.1)}
          >
            <ZoomOut size={11} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost mono"
            title="重置 100%"
            onClick={() => changeZoom(1)}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="放大"
            onClick={() => changeZoom(zoom + 0.1)}
          >
            <ZoomIn size={11} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="刷新"
            onClick={() => setReloadKey((k) => k + 1)}
          >
            <RefreshCw size={11} />
          </button>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="btn btn-xs btn-ghost"
            title="在外部浏览器打开"
          >
            <ExternalLink size={11} />
          </a>
        </div>
      )}
      <div className="ade-plugin-mini-frame-box" style={{ height }}>
        <iframe
          key={`${reloadKey}-${externalReloadKey}`}
          src={url}
          title={title}
          style={{
            width: `${100 / zoom}%`,
            height: `${100 / zoom}%`,
            transform: `scale(${zoom})`,
            transformOrigin: "top left",
            border: "none",
            background: "var(--bg-canvas)",
          }}
        />
      </div>
    </div>
  );
};

export interface PluginWidgetCardProps {
  plugin: PluginInfo;
  mode: "popover" | "inline";
  defaultCollapsed?: boolean;
  isPinned?: boolean;
  isBubbleOn?: boolean;
  onTogglePin?: () => void;
  onToggleBubble?: () => void;
  onOpenFloating: () => void;
  onClose?: () => void;
  onShowToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}

export const NativePluginView: React.FC<{
  plugin: PluginInfo;
  compact?: boolean;
  onOpenFloating?: () => void;
  onSwitchToWeb?: () => void;
  onShowToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}> = ({ plugin, compact = false, onOpenFloating, onSwitchToWeb, onShowToast }) => {
  const kind = getNativePluginRenderer(plugin);
  if (kind === "visio") {
    return (
      <VisioNativeView
        plugin={plugin}
        compact={compact}
        onOpenFloating={onOpenFloating}
        onShowToast={onShowToast}
      />
    );
  }
  return (
    <SerialkitNativeView
      plugin={plugin}
      compact={compact}
      onOpenFloating={onOpenFloating}
      onSwitchToWeb={onSwitchToWeb}
      onShowToast={onShowToast}
    />
  );
};

export const PluginWidgetCard: React.FC<PluginWidgetCardProps> = ({
  plugin,
  mode,
  defaultCollapsed = false,
  isPinned = false,
  isBubbleOn = false,
  onTogglePin,
  onToggleBubble,
  onOpenFloating,
  onClose,
  onShowToast,
}) => {
  const pluginId = plugin.tool_id || plugin.id || "";
  const isNative = hasNativePluginRenderer(plugin);
  const hasClientBundle = Boolean(plugin.has_client_bundle && pluginId);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [renderMode, setRenderMode] = useState<"native" | "web">(
    isNative || hasClientBundle ? "native" : "web"
  );
  const [iframeRefreshKey, setIframeRefreshKey] = useState(0);

  return (
    <div className={`ade-plugin-widget-card mode-${mode} ${collapsed ? "is-collapsed" : ""}`}>
      <div className="ade-plugin-widget-head">
        {mode === "inline" && (
          <button
            type="button"
            className="ade-plugin-widget-collapse-btn"
            title={collapsed ? "展开插件小窗" : "收起插件小窗"}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
        )}
        <span className="ade-plugin-widget-glyph">
          <PluginGlyph plugin={plugin} pluginId={pluginId} size={13.5} />
        </span>
        <span className="ade-plugin-widget-title">{plugin.label || pluginId}</span>
        <span style={{ flex: 1 }} />
        {(isNative || hasClientBundle) && plugin.web_url && renderMode === "web" && !collapsed && (
          <button
            type="button"
            className="ade-serial-link-btn"
            style={{ marginRight: 4 }}
            onClick={() => setRenderMode("native")}
          >
            切原生
          </button>
        )}
        {hasClientBundle && !isNative && plugin.web_url && renderMode === "native" && !collapsed && (
          <button
            type="button"
            className="ade-serial-link-btn"
            style={{ marginRight: 4 }}
            onClick={() => setRenderMode("web")}
          >
            切网页
          </button>
        )}
        {mode === "inline" && onTogglePin && (
          <button
            type="button"
            className={`ade-widget-ico-btn ${isPinned ? "active" : ""}`}
            title={isPinned ? "取消固定在对话中" : "钉入当前对话"}
            onClick={onTogglePin}
          >
            {isPinned ? <PinOff size={12} /> : <Pin size={12} />}
          </button>
        )}
        {mode === "inline" && onToggleBubble && (
          <button
            type="button"
            className={`ade-widget-ico-btn ${isBubbleOn ? "active" : ""}`}
            title={isBubbleOn ? "关闭三态悬浮球" : "开启三态悬浮球"}
            onClick={onToggleBubble}
          >
            <CircleDot size={12} />
          </button>
        )}
        {mode === "popover" && (!isNative || renderMode === "web") && (
          <button
            type="button"
            className="ade-widget-ico-btn"
            title="刷新"
            onClick={() => setIframeRefreshKey((k) => k + 1)}
          >
            <RefreshCw size={11.5} />
          </button>
        )}
        <button
          type="button"
          className="ade-widget-ico-btn"
          title="打开完整窗口"
          onClick={onOpenFloating}
        >
          <Maximize2 size={11.5} />
        </button>
        {onClose && (
          <button
            type="button"
            className="ade-widget-ico-btn"
            title="关闭"
            onClick={onClose}
          >
            <X size={12} />
          </button>
        )}
      </div>

      {!collapsed && (
        <div className="ade-plugin-widget-body">
          {renderMode === "native" && isNative ? (
            <NativePluginView
              plugin={plugin}
              compact={mode === "popover"}
              onOpenFloating={mode === "popover" ? undefined : onOpenFloating}
              onSwitchToWeb={
                mode === "popover" || !plugin.web_url ? undefined : () => setRenderMode("web")
              }
              onShowToast={onShowToast}
            />
          ) : renderMode === "native" && hasClientBundle ? (
            <div className={`ade-plugin-dsh-slot is-${mode}`}>
              <DshPluginHost
                key={iframeRefreshKey}
                pluginId={pluginId}
                routePrefix={pluginId}
              />
            </div>
          ) : plugin.web_url ? (
            <IframeMiniView
              url={resolvePluginIframeUrl(plugin, plugin.web_url)}
              title={plugin.label || pluginId}
              height={mode === "popover" ? 290 : 320}
              compact={mode === "popover"}
              initialZoom={mode === "popover" ? 1 : 0.85}
              externalReloadKey={iframeRefreshKey}
            />
          ) : (
            <div className="ade-serial-empty">
              当前插件未配置本地 `web_url`，可在「引擎与插件」或 `registry/local.overrides.json` 中配置。
            </div>
          )}
        </div>
      )}
    </div>
  );
};
