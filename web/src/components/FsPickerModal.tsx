import React, { useEffect, useState } from "react";
import { ArrowUp, Check, FileText, Folder, HardDrive, X } from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import type { FsBrowseResult } from "../types";
import { ModalDialog } from "./ModalDialog";

export const FsPickerModal: React.FC = () => {
  const fsPicker = useRunStore((s) => s.fsPicker);
  const openFsPicker = useRunStore((s) => s.openFsPicker);
  const showToast = useRunStore((s) => s.showToast);

  const [data, setData] = useState<FsBrowseResult | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [showFallbackModal, setShowFallbackModal] = useState(false);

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
    if (!fsPicker) {
      setShowFallbackModal(false);
      return;
    }

    let cancelled = false;
    setShowFallbackModal(false);

    const openWebFallback = () => {
      if (cancelled) return;
      setShowFallbackModal(true);
      void loadDir(fsPicker.initialPath);
    };

    const canUseNativeDialog = fsPicker.mode === "file" || fsPicker.mode === "dir";
    const w = window as any;
    const tauriInvoke = w?.__TAURI__?.core?.invoke || w?.__TAURI_INTERNALS__?.invoke;
    const desktopApi = w?.pywebview?.api;

    if (typeof tauriInvoke === "function" && canUseNativeDialog) {
      const invokeTauri = async () => {
        try {
          const cmd = fsPicker.mode === "file" ? "pick_file" : "pick_directory";
          const picked = await tauriInvoke(cmd, {
            initialDir: fsPicker.initialPath || null,
            title: fsPicker.title || null,
            ...(fsPicker.mode === "file" ? { accept: fsPicker.accept || null } : {}),
          });
          if (cancelled) return;
          if (picked && typeof picked === "string") {
            fsPicker.onPick(picked);
          }
          openFsPicker(null);
          return;
        } catch {
          // Fallback to backend/web picker below
        }
        openWebFallback();
      };
      void invokeTauri();
      return () => {
        cancelled = true;
      };
    }

    if (desktopApi && canUseNativeDialog) {
      const invokeNative = async () => {
        try {
          const picked =
            fsPicker.mode === "file"
              ? await desktopApi.pick_file?.(fsPicker.initialPath)
              : await desktopApi.pick_directory?.(fsPicker.initialPath);
          if (cancelled) return;
          if (picked && typeof picked === "string") {
            fsPicker.onPick(picked);
          }
          openFsPicker(null);
          return;
        } catch {
          // Fallback to Web directory browser below
        }
        openWebFallback();
      };
      void invokeNative();
      return () => {
        cancelled = true;
      };
    }

    // Local browser mode: ask local wf server to open the OS native Explorer/Finder dialog directly
    // (Skip in automated webdriver browsers or when ?fs_picker=web / localStorage override is set.)
    const isAutomated = typeof navigator !== "undefined" && Boolean((navigator as any).webdriver);
    let forceWebFallback = false;
    try {
      const qs = new URLSearchParams(window.location.search);
      forceWebFallback =
        qs.get("fs_picker") === "web" || window.localStorage.getItem("wf_fs_picker_mode") === "web";
    } catch {
      forceWebFallback = false;
    }
    if (canUseNativeDialog && !isAutomated && !forceWebFallback) {
      const invokeLocalServerNative = async () => {
        try {
          const res = await api.pickFs({
            mode: fsPicker.mode === "file" ? "file" : "dir",
            initial_path: fsPicker.initialPath || undefined,
            title: fsPicker.title || undefined,
            accept: fsPicker.accept,
          });
          if (cancelled) return;
          if (res?.supported) {
            if (res.busy) {
              showToast("系统文件选择窗口已打开，请先完成或关闭当前系统窗口", "info");
            } else if (res.path) {
              fsPicker.onPick(res.path);
            }
            openFsPicker(null);
            return;
          }
        } catch {
          // Fallback cleanly if remote or older server doesn't expose /api/fs/pick
        }
        openWebFallback();
      };
      void invokeLocalServerNative();
      return () => {
        cancelled = true;
      };
    }

    openWebFallback();
    return () => {
      cancelled = true;
    };
  }, [fsPicker]);

  if (!fsPicker || !showFallbackModal) return null;

  return (
    <ModalDialog
      open={Boolean(fsPicker)}
      onClose={() => openFsPicker(null)}
      ariaLabel={fsPicker.title}
      testId="fs-picker-modal"
    >
      <div className="modal-card" style={{ width: "min(720px, 94vw)" }}>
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
    </ModalDialog>
  );
};
