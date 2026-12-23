import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Check, FileText, Folder, HardDrive, X } from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import type { FsBrowseResult } from "../types";

export const FsPickerModal: React.FC = () => {
  const fsPicker = useRunStore((s) => s.fsPicker);
  const openFsPicker = useRunStore((s) => s.openFsPicker);

  const [data, setData] = useState<FsBrowseResult | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const loadDir = async (targetPath?: string) => {
    if (!fsPicker) return;
    setLoading(true);
    setErr("");
    try {
      const res = await api.browseFs({
        path: targetPath,
        mode: fsPicker.mode,
        accept: fsPicker.accept,
      });
      setData(res);
      setPathInput(res.current);
    } catch (e: any) {
      setErr(e?.message || "无法读取目录");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!fsPicker) return;
    const tauriInvoke = (window as any)?.__TAURI__?.core?.invoke;
    const desktopApi = (window as any)?.pywebview?.api;

    if (typeof tauriInvoke === "function") {
      const invokeTauri = async () => {
        try {
          const cmd = fsPicker.mode === "file" ? "pick_file" : "pick_directory";
          const picked = await tauriInvoke(cmd, { initialDir: fsPicker.initialPath || null });
          if (picked && typeof picked === "string") {
            fsPicker.onPick(picked);
            openFsPicker(null);
            return;
          }
          openFsPicker(null);
          return;
        } catch {
          // Fallback to Web directory browser below
        }
        void loadDir(fsPicker.initialPath);
      };
      void invokeTauri();
      return;
    }

    if (desktopApi) {
      const invokeNative = async () => {
        try {
          const picked =
            fsPicker.mode === "file"
              ? await desktopApi.pick_file?.(fsPicker.initialPath)
              : await desktopApi.pick_directory?.(fsPicker.initialPath);
          if (picked && typeof picked === "string") {
            fsPicker.onPick(picked);
            openFsPicker(null);
            return;
          }
          // User cancelled native dialog -> close picker cleanly
          openFsPicker(null);
          return;
        } catch {
          // Fallback to Web directory browser below
        }
        void loadDir(fsPicker.initialPath);
      };
      void invokeNative();
      return;
    }
    void loadDir(fsPicker.initialPath);
  }, [fsPicker]);

  useEffect(() => {
    if (!fsPicker) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        openFsPicker(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fsPicker, openFsPicker]);

  if (!fsPicker) return null;

  return createPortal(
    <div className="modal-backdrop" onClick={() => openFsPicker(null)}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={fsPicker.title} style={{ width: "min(720px, 94vw)" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <Folder size={16} style={{ color: "var(--accent)" }} />
            <span>{fsPicker.title}</span>
          </div>
          <button type="button" className="btn btn-xs btn-ghost" aria-label="关闭" onClick={() => openFsPicker(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 10 }}>
          <div className="field-row">
            <button
              type="button"
              className="btn btn-sm btn-icon"
              disabled={!data?.parent}
              title="上级目录"
              onClick={() => data?.parent && void loadDir(data.parent)}
            >
              <ArrowUp size={14} />
            </button>
            <input
              className="input mono"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void loadDir(pathInput);
              }}
            />
            <button type="button" className="btn btn-sm" onClick={() => void loadDir(pathInput)}>
              跳转
            </button>
          </div>

          {data?.drives && data.drives.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {data.drives.map((drv) => (
                <button
                  key={drv}
                  type="button"
                  className="btn btn-xs"
                  onClick={() => void loadDir(drv)}
                >
                  <HardDrive size={11} />
                  <span className="mono">{drv}</span>
                </button>
              ))}
            </div>
          )}

          {err && <div style={{ color: "var(--danger)", fontSize: 12 }}>{err}</div>}

          <div
            style={{
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-card)",
              background: "var(--bg-input)",
              maxHeight: 340,
              overflowY: "auto",
            }}
          >
            {loading && (
              <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)" }}>读取目录中...</div>
            )}
            {!loading && data?.entries.length === 0 && (
              <div style={{ padding: 20, textAlign: "center", color: "var(--text-subtle)" }}>此目录下无匹配条目</div>
            )}
            {!loading &&
              data?.entries.map((entry) => (
                <div
                  key={entry.path}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "7px 10px",
                    borderBottom: "1px solid var(--border)",
                    cursor: "pointer",
                  }}
                  onClick={() => {
                    if (entry.kind === "dir") {
                      void loadDir(entry.path);
                    } else {
                      fsPicker.onPick(entry.path);
                      openFsPicker(null);
                    }
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    {entry.kind === "dir" ? (
                      <Folder size={14} style={{ color: "var(--amber)", flexShrink: 0 }} />
                    ) : (
                      <FileText size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
                    )}
                    <span className="mono" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {entry.name}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {entry.kind === "file" && entry.size != null && (
                      <span style={{ fontSize: 11, color: "var(--text-subtle)" }}>
                        {entry.size > 1024 ? `${(entry.size / 1024).toFixed(1)} KB` : `${entry.size} B`}
                      </span>
                    )}
                    {entry.kind === "dir" && fsPicker.mode !== "file" && (
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        onClick={(e) => {
                          e.stopPropagation();
                          fsPicker.onPick(entry.path);
                          openFsPicker(null);
                        }}
                      >
                        选定目录
                      </button>
                    )}
                  </div>
                </div>
              ))}
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={() => openFsPicker(null)}>
            取消
          </button>
          {fsPicker.mode !== "file" && data?.current && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                fsPicker.onPick(data.current);
                openFsPicker(null);
              }}
            >
              <Check size={14} />
              <span>使用当前目录</span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
