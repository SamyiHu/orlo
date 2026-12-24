import React, { useCallback, useEffect, useState } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { useI18n } from "../i18n";

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  if (typeof w.__TAURI__?.core?.invoke === "function") {
    return (cmd, args = {}) => w.__TAURI__.core.invoke(cmd, args);
  }
  if (typeof w.__TAURI_INTERNALS__?.invoke === "function") {
    return (cmd, args = {}) => w.__TAURI_INTERNALS__.invoke(cmd, args);
  }
  return null;
}

function getCurrentTauriWindow(): any | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  try {
    if (typeof w.__TAURI__?.window?.getCurrentWindow === "function") {
      return w.__TAURI__.window.getCurrentWindow();
    }
  } catch {
    // ignore
  }
  return null;
}

function isDesktopUrlHint(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("frameless") === "1" || params.has("token");
}

export const WindowTitlebar: React.FC = () => {
  const { t } = useI18n();
  const [frameless, setFrameless] = useState<boolean>(() => isDesktopUrlHint());
  const [maximized, setMaximized] = useState(false);

  const syncMaximized = useCallback(async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.isMaximized === "function") {
      try {
        const res = await win.isMaximized();
        setMaximized(Boolean(res));
        return;
      } catch {
        // ignore
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      try {
        const res = await fn("plugin:window|is_maximized");
        setMaximized(Boolean(res));
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    const init = async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.isDecorated === "function") {
        try {
          const decorated = await win.isDecorated();
          if (alive) setFrameless(!decorated);
        } catch {
          if (alive && isDesktopUrlHint()) setFrameless(true);
        }
      } else {
        const fn = getTauriInvoke();
        if (fn) {
          try {
            const decorated = await fn("plugin:window|is_decorated");
            if (alive) setFrameless(!decorated);
          } catch {
            if (alive && isDesktopUrlHint()) setFrameless(true);
          }
        }
      }

      if (alive) await syncMaximized();

      if (win && typeof win.onResized === "function") {
        try {
          unlisten = await win.onResized(() => {
            if (alive) void syncMaximized();
          });
        } catch {
          // ignore
        }
      }
    };

    void init();

    const onWinResize = () => {
      if (alive) void syncMaximized();
    };
    window.addEventListener("resize", onWinResize);

    return () => {
      alive = false;
      window.removeEventListener("resize", onWinResize);
      if (typeof unlisten === "function") unlisten();
    };
  }, [syncMaximized]);

  if (!frameless) return null;

  const handleDrag = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.startDragging === "function") {
      try {
        await win.startDragging();
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      await fn("window_start_dragging").catch(() => undefined);
    }
  };

  const handleMinimize = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.minimize === "function") {
      try {
        await win.minimize();
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      await fn("window_minimize").catch(() => undefined);
    }
  };

  const handleToggleMaximize = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.toggleMaximize === "function") {
      try {
        await win.toggleMaximize();
        // Flip immediately, then confirm real state from native window
        setMaximized((prev) => !prev);
        window.setTimeout(() => void syncMaximized(), 60);
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      try {
        const res = await fn("window_toggle_maximize");
        if (typeof res === "boolean") setMaximized(res);
      } catch {
        // ignore
      }
    }
  };

  const handleClose = async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.hide === "function") {
      try {
        await win.hide();
        return;
      } catch {
        // fall back
      }
    }
    const fn = getTauriInvoke();
    if (fn) {
      await fn("window_close").catch(() => undefined);
    }
  };

  return (
    <div className="ade-titlebar" role="banner">
      <div
        className="ade-titlebar-drag"
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button === 0 && e.detail === 1) {
            void handleDrag();
          }
        }}
        onDoubleClick={() => void handleToggleMaximize()}
      />
      <div className="ade-titlebar-controls">
        <button
          type="button"
          className="ade-win-btn"
          title={t("win.minimize")}
          aria-label={t("win.minimize")}
          onClick={() => void handleMinimize()}
        >
          <Minus size={13} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="ade-win-btn"
          title={maximized ? t("win.restore") : t("win.maximize")}
          aria-label={maximized ? t("win.restore") : t("win.maximize")}
          onClick={() => void handleToggleMaximize()}
        >
          {maximized ? <Copy size={11} strokeWidth={1.8} /> : <Square size={11} strokeWidth={1.8} />}
        </button>
        <button
          type="button"
          className="ade-win-btn close"
          title={t("win.hideToTray")}
          aria-label={t("common.close")}
          onClick={() => void handleClose()}
        >
          <X size={14} strokeWidth={1.8} />
        </button>
      </div>
    </div>
  );
};
