import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import {
  Eraser,
  Loader2,
  MessageSquarePlus,
  RotateCw,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { api, appendAuthToken } from "../api/client";

export interface TerminalDrawerProps {
  projectId?: string;
  projectName?: string;
  worktreePath?: string;
  height: number;
  onChangeHeight: (nextHeight: number) => void;
  onQuoteOutputToChat: (text: string, cwd: string) => void;
  onClose: () => void;
}

function readCssVar(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function buildXtermTheme(mode: "dark" | "light") {
  const isLight = mode === "light";
  const bg = readCssVar("--bg-code", isLight ? "#f8fafc" : "#111317");
  const fg = readCssVar("--text", isLight ? "#1e293b" : "#e5e7eb");
  const accent = readCssVar("--accent", isLight ? "#2563eb" : "#60a5fa");
  const accentRgb = readCssVar("--accent-rgb", isLight ? "37, 99, 235" : "96, 165, 250");
  const emerald = readCssVar("--emerald", isLight ? "#047857" : "#34d399");
  const amber = readCssVar("--amber", isLight ? "#b45309" : "#fbbf24");
  const danger = readCssVar("--danger", isLight ? "#dc2626" : "#f87171");
  const violet = readCssVar("--violet", isLight ? "#7c3aed" : "#a78bfa");
  const cyan = readCssVar("--cyan", isLight ? "#0e7490" : "#22d3ee");
  const muted = readCssVar("--text-muted", isLight ? "#64748b" : "#9ca3af");

  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: `rgba(${accentRgb}, ${isLight ? 0.17 : 0.26})`,
    black: isLight ? "#1e293b" : "#1f2937",
    red: danger,
    green: isLight ? "#047857" : emerald,
    yellow: isLight ? "#b45309" : amber,
    blue: accent,
    magenta: violet,
    cyan: isLight ? "#0e7490" : cyan,
    // Keep ANSI white high-contrast on light surfaces (PSReadLine arguments & flags)
    white: isLight ? "#475569" : "#e5e7eb",
    brightBlack: muted,
    brightRed: danger,
    brightGreen: isLight ? "#059669" : emerald,
    brightYellow: isLight ? "#a16207" : amber,
    brightBlue: accent,
    brightMagenta: violet,
    brightCyan: isLight ? "#0891b2" : cyan,
    brightWhite: fg,
  };
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function getCurrentThemeMode(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

export const TerminalDrawer: React.FC<TerminalDrawerProps> = ({
  projectId,
  projectName,
  worktreePath,
  height,
  onChangeHeight,
  onQuoteOutputToChat,
  onClose,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const writeQueueRef = useRef<string>("");
  const writeTimerRef = useRef<number | null>(null);

  const [status, setStatus] = useState<"connecting" | "online" | "exited" | "error">("connecting");
  const [sessionMeta, setSessionMeta] = useState<{
    session_id: string;
    pid: number;
    cwd: string;
    shell: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [restartNonce, setRestartNonce] = useState(0);

  const flushInputQueue = useCallback(() => {
    const sid = sessionIdRef.current;
    const chunk = writeQueueRef.current;
    writeQueueRef.current = "";
    if (!sid || !chunk) return;
    void api.sendPtyInput(sid, chunk).catch(() => {});
  }, []);

  const enqueueInput = useCallback(
    (data: string) => {
      writeQueueRef.current += data;
      if (writeTimerRef.current === null) {
        writeTimerRef.current = window.setTimeout(() => {
          writeTimerRef.current = null;
          flushInputQueue();
        }, 12);
      }
    },
    [flushInputQueue]
  );

  // Sync xterm colors live when user toggles Dark/Light mode or applies a custom theme
  useEffect(() => {
    const root = document.documentElement;
    const syncColors = () => {
      if (!xtermRef.current) return;
      const nextTheme = buildXtermTheme(getCurrentThemeMode());
      xtermRef.current.options.theme = nextTheme;
      const vp = hostRef.current?.querySelector(".xterm-viewport") as HTMLElement | null;
      if (vp) vp.style.backgroundColor = nextTheme.background;
    };
    const obs = new MutationObserver(syncColors);
    obs.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme", "data-style", "style"],
    });
    return () => obs.disconnect();
  }, []);

  // Main mount & PTY lifecycle: spawn on open, kill immediately on unmount or project/worktree switch
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let disposed = false;
    setStatus("connecting");
    setErrorMsg("");

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.32,
      fontFamily:
        '"JetBrains Mono", "Cascadia Code", "Fira Code", Consolas, "Microsoft YaHei Mono", monospace',
      theme: buildXtermTheme(getCurrentThemeMode()),
      scrollback: 3000,
      convertEol: false,
      allowTransparency: false,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    const vpEl = container.querySelector(".xterm-viewport") as HTMLElement | null;
    if (vpEl) {
      vpEl.style.backgroundColor = buildXtermTheme(getCurrentThemeMode()).background;
    }
    xtermRef.current = term;
    fitRef.current = fitAddon;

    const doFit = () => {
      if (disposed) return;
      try {
        fitAddon.fit();
        const sid = sessionIdRef.current;
        if (sid && term.cols >= 20 && term.rows >= 6) {
          void api.resizePtySession(sid, term.cols, term.rows).catch(() => {});
        }
      } catch {
        // ignore layout transition fit error
      }
    };

    requestAnimationFrame(() => {
      doFit();
      term.focus();
    });

    const dataSub = term.onData((data) => {
      enqueueInput(data);
    });

    const ro = new ResizeObserver(() => {
      requestAnimationFrame(doFit);
    });
    ro.observe(container);

    const killCurrentSession = () => {
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
      if (sid) {
        void api.killPtySession(sid).catch(() => {});
      }
    };

    const onBeforeUnload = () => {
      const sid = sessionIdRef.current;
      if (sid) {
        const url = appendAuthToken(`/api/pty/sessions/${encodeURIComponent(sid)}`);
        try {
          void fetch(url, { method: "DELETE", keepalive: true });
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    void (async () => {
      try {
        try {
          fitAddon.fit();
        } catch {
          // ignore
        }
        const res = await api.spawnPtySession({
          project_id: projectId,
          worktree_path: worktreePath,
          cols: Math.max(40, term.cols || 100),
          rows: Math.max(8, term.rows || 22),
        });
        if (disposed) {
          void api.killPtySession(res.session.session_id).catch(() => {});
          return;
        }
        sessionIdRef.current = res.session.session_id;
        setSessionMeta(res.session);
        setStatus("online");

        const es = new EventSource(
          appendAuthToken(`/api/pty/sessions/${encodeURIComponent(res.session.session_id)}/stream`)
        );
        esRef.current = es;
        es.onmessage = (ev) => {
          if (disposed) return;
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "ready" && msg.initial_b64) {
              term.write(decodeBase64ToBytes(msg.initial_b64));
            } else if (msg.type === "data" && msg.b64) {
              term.write(decodeBase64ToBytes(msg.b64));
            } else if (msg.type === "exit") {
              setStatus("exited");
              term.writeln(
                `\r\n\x1b[90m[进程已退出${
                  msg.exit_code !== null && msg.exit_code !== undefined
                    ? ` · exit ${msg.exit_code}`
                    : ""
                }]\x1b[0m`
              );
              es.close();
            }
          } catch {
            // ignore keepalive
          }
        };
        es.onerror = () => {
          if (!disposed && sessionIdRef.current) {
            // EventSource retries automatically unless closed
          }
        };
      } catch (err: any) {
        if (disposed) return;
        setStatus("error");
        setErrorMsg(err?.message || "启动本地 ConPTY 终端失败");
      }
    })();

    return () => {
      disposed = true;
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (writeTimerRef.current !== null) {
        window.clearTimeout(writeTimerRef.current);
        writeTimerRef.current = null;
      }
      writeQueueRef.current = "";
      ro.disconnect();
      dataSub.dispose();
      killCurrentSession();
      term.dispose();
      xtermRef.current = null;
      fitRef.current = null;
    };
  }, [projectId, worktreePath, restartNonce, enqueueInput]);

  // Refit smoothly whenever user drags drawer height
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        const sid = sessionIdRef.current;
        const term = xtermRef.current;
        if (sid && term && term.cols >= 20 && term.rows >= 6) {
          void api.resizePtySession(sid, term.cols, term.rows).catch(() => {});
        }
      } catch {
        // ignore
      }
    });
    return () => cancelAnimationFrame(id);
  }, [height]);

  const handleQuoteSelection = () => {
    const term = xtermRef.current;
    if (!term) return;
    let snippet = term.getSelection().trim();
    if (!snippet) {
      // Fallback: grab last 30 non-empty buffer lines so 1-click works even without dragging selection
      const buf = term.buffer.active;
      const lines: string[] = [];
      const end = buf.baseY + buf.cursorY;
      const start = Math.max(0, end - 35);
      for (let i = start; i <= end; i++) {
        const line = buf.getLine(i)?.translateToString(true) ?? "";
        lines.push(line);
      }
      snippet = lines.join("\n").trim();
    }
    if (!snippet) return;
    onQuoteOutputToChat(snippet.slice(-2400), sessionMeta?.cwd || projectName || "");
  };

  const handleStartResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(150, Math.min(540, Math.round(startH + (startY - ev.clientY))));
      onChangeHeight(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const cwdDisplay = sessionMeta?.cwd || worktreePath || projectName || "本地终端";

  return (
    <section
      className="ade-term-drawer"
      style={{ height }}
      data-testid="terminal-drawer"
      aria-label="本地终端面板"
    >
      <div
        className="ade-term-resize-bar"
        title="上下拖动调整终端高度"
        onPointerDown={handleStartResize}
      />

      <header className="ade-term-header">
        <div className="ade-term-header-left">
          <TerminalIcon size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span className="ade-term-title">终端</span>
          <span
            className={`ade-term-status mono ${
              status === "online"
                ? "is-online"
                : status === "error"
                ? "is-error"
                : "is-muted"
            }`}
          >
            {status === "connecting" && <Loader2 size={10} className="spin" />}
            {status === "online"
              ? `${sessionMeta?.shell || "shell"} · PID ${sessionMeta?.pid || ""}`
              : status === "connecting"
              ? "启动中…"
              : status === "exited"
              ? "已退出"
              : "异常"}
          </span>
          <span className="ade-term-cwd mono" title={cwdDisplay}>
            {cwdDisplay}
          </span>
        </div>

        <div className="ade-term-header-right">
          <button
            type="button"
            className="btn btn-xs btn-tinted"
            data-testid="terminal-quote-to-chat-btn"
            title="将选中输出（未选中则取最近终端输出）引用到对话输入框"
            onClick={handleQuoteSelection}
          >
            <MessageSquarePlus size={11} />
            <span>引用输出</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="清空终端屏幕"
            onClick={() => xtermRef.current?.clear()}
          >
            <Eraser size={12} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="重启本地终端进程"
            onClick={() => setRestartNonce((n) => n + 1)}
          >
            <RotateCw size={12} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            data-testid="terminal-close-btn"
            title="关闭终端并立即释放子进程 (Ctrl+`)"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </header>

      {status === "error" ? (
        <div className="ade-term-error">
          <span>{errorMsg}</span>
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => setRestartNonce((n) => n + 1)}
          >
            重试启动
          </button>
        </div>
      ) : (
        <div
          ref={hostRef}
          className="ade-term-xterm-host"
          data-testid="terminal-xterm-host"
          onClick={() => xtermRef.current?.focus()}
        />
      )}
    </section>
  );
};
