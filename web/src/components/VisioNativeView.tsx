import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FilePlus2,
  FolderOpen,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { appendAuthToken } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import type { PluginInfo } from "../types";
import { SelectPopover } from "./SelectPopover";

interface VisioFileEntry {
  name: string;
  path: string;
  size: number;
  mtime: number;
}

interface VisioPageMeta {
  index: number;
  name: string;
  width: number;
  height: number;
}

interface VisioDocState {
  path: string;
  name: string;
  folder: string;
  page: number;
  pageCount: number;
  pageName: string;
  pages: VisioPageMeta[];
  shapesCount: number;
  svg: string;
  mtime: number;
}

const VISIO_DIR_STORAGE_KEY = "wf_visio_widget_dir_v1";

async function callVisioBridge(pluginId: string, body: Record<string, unknown>): Promise<any> {
  const resp = await fetch(appendAuthToken(`/api/plugins/${encodeURIComponent(pluginId)}/bridge`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data?.ok === false) {
    throw new Error(data?.error || data?.detail || `Visio 桥接失败 (HTTP ${resp.status})`);
  }
  return data;
}

export const VisioNativeView: React.FC<{
  plugin: PluginInfo;
  compact?: boolean;
  onOpenFloating?: () => void;
  onShowToast?: (text: string, tone?: "info" | "ok" | "error") => void;
}> = ({ plugin, compact = false, onOpenFloating, onShowToast }) => {
  const pluginId = plugin.tool_id || plugin.id || "dsh-visio";
  const projects = useWorkbenchStore((s) => s.projects);
  const selectedProjectId = useWorkbenchStore((s) => s.selectedProjectId);
  const openFsPicker = useRunStore((s) => s.openFsPicker);

  const activeProjectDir = useMemo(() => {
    const p = projects.find((x) => x.id === selectedProjectId) || projects[0];
    return p?.path || "";
  }, [projects, selectedProjectId]);

  const [manualDir, setManualDir] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    try {
      return window.localStorage.getItem(VISIO_DIR_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  });

  const activeDir = manualDir || activeProjectDir;

  const [files, setFiles] = useState<VisioFileEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState("");
  const [doc, setDoc] = useState<VisioDocState | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState<"fit" | number>("fit");
  const mtimeRef = useRef<number>(0);

  const openDrawing = useCallback(
    async (filePath: string, page?: number, silent = false) => {
      if (!filePath) return;
      if (!silent) setLoading(true);
      setError("");
      try {
        const res = await callVisioBridge(pluginId, {
          action: "open",
          path: filePath,
          ...(page ? { page } : {}),
        });
        const nextDoc: VisioDocState = {
          path: String(res.path || filePath),
          name: String(res.name || filePath.split(/[\\/]/).pop() || ""),
          folder: String(res.folder || ""),
          page: Number(res.page || 1),
          pageCount: Number(res.pageCount || 1),
          pageName: String(res.pageName || "Page-1"),
          pages: Array.isArray(res.pages) ? res.pages : [],
          shapesCount: Array.isArray(res.shapes) ? res.shapes.length : 0,
          svg: String(res.svg || ""),
          mtime: Number(res.mtime || 0),
        };
        mtimeRef.current = nextDoc.mtime;
        setDoc(nextDoc);
      } catch (e: any) {
        setError(e?.message || "打开图纸失败");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [pluginId]
  );

  const loadFolder = useCallback(
    async (dir: string) => {
      if (!dir) {
        setFiles([]);
        setDoc(null);
        return;
      }
      setLoading(true);
      setError("");
      try {
        const res = await callVisioBridge(pluginId, { action: "list", dir });
        const list: VisioFileEntry[] = Array.isArray(res.files) ? res.files : [];
        setFiles(list);
        if (list.length === 0) {
          setSelectedPath("");
          setDoc(null);
        } else {
          const keep = list.find((f) => f.path === selectedPath)?.path || list[0].path;
          setSelectedPath(keep);
          await openDrawing(keep, undefined, true);
        }
      } catch (e: any) {
        setFiles([]);
        setDoc(null);
        setError(e?.message || "读取目录失败");
      } finally {
        setLoading(false);
      }
    },
    [pluginId, selectedPath, openDrawing]
  );

  useEffect(() => {
    if (!activeDir) return;
    void loadFolder(activeDir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDir]);

  // Lightweight mtime watch so agent-generated/edited drawings live-refresh
  useEffect(() => {
    if (!doc?.path) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      if (stopped || document.hidden) return;
      try {
        const st = await callVisioBridge(pluginId, { action: "stat", path: doc.path });
        const mt = Number(st?.mtime || 0);
        if (!stopped && mt > 0 && mt !== mtimeRef.current) {
          await openDrawing(doc.path, doc.page, true);
        }
      } catch {
        // ignore transient poll errors
      }
    }, 4000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [pluginId, doc?.path, doc?.page, openDrawing]);

  const handlePickFolder = () => {
    openFsPicker({
      title: "选择 Visio (.vsdx) 图纸目录",
      initialPath: activeDir || undefined,
      mode: "dir",
      onPick: (picked) => {
        setManualDir(picked);
        try {
          window.localStorage.setItem(VISIO_DIR_STORAGE_KEY, picked);
        } catch {
          // ignore
        }
      },
    });
  };

  const handleCreateBlank = async () => {
    if (!activeDir) {
      handlePickFolder();
      return;
    }
    setCreating(true);
    setError("");
    try {
      const ts = new Date().toISOString().slice(11, 19).replace(/:/g, "");
      const name = `diagram_${ts}.vsdx`;
      const res = await callVisioBridge(pluginId, {
        action: "create",
        dir: activeDir,
        name,
        title: "新建架构图",
      });
      const createdPath = String(res.path || "");
      onShowToast?.(`已创建 ${name}`, "ok");
      await loadFolder(activeDir);
      if (createdPath) {
        setSelectedPath(createdPath);
        await openDrawing(createdPath, 1);
      }
    } catch (e: any) {
      setError(e?.message || "创建图纸失败");
    } finally {
      setCreating(false);
    }
  };

  const zoomPercent = zoom === "fit" ? null : Math.round(zoom * 100);

  return (
    <div className={`ade-visio-native ${compact ? "is-compact" : ""}`}>
      {/* Top toolbar: file selector + folder + create + refresh */}
      <div className="ade-visio-bar">
        <SelectPopover
          size="xs"
          className="ade-serial-select"
          style={{ flex: 1, minWidth: 0 }}
          minMenuWidth={200}
          ariaLabel="选择 Visio 图纸"
          placeholder="当前目录暂无 .vsdx 图纸"
          disabled={files.length === 0 || loading}
          value={selectedPath}
          options={
            files.length === 0
              ? [{ value: "", label: "当前目录暂无 .vsdx 图纸", disabled: true }]
              : files.map((f) => ({ value: f.path, label: f.name }))
          }
          onChange={(next) => {
            setSelectedPath(next);
            void openDrawing(next, 1);
          }}
        />
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          title={activeDir ? `切换目录（当前：${activeDir}）` : "选择图纸文件夹"}
          onClick={handlePickFolder}
        >
          <FolderOpen size={12} />
        </button>
        {!compact && (
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="新建空白 .vsdx 图纸"
            disabled={creating}
            onClick={() => void handleCreateBlank()}
          >
            <FilePlus2 size={12} />
          </button>
        )}
        <button
          type="button"
          className="btn btn-xs btn-ghost"
          title="刷新当前目录与画布"
          disabled={loading}
          onClick={() => void loadFolder(activeDir)}
        >
          <RefreshCw size={11.5} className={loading ? "spin" : ""} />
        </button>
      </div>

      {error && <div className="ade-serial-error">{error}</div>}

      {/* Native SVG Canvas Stage */}
      <div className={`ade-visio-stage ${zoom === "fit" ? "is-fit" : ""}`}>
        {!doc ? (
          <div className="ade-serial-empty">
            {loading
              ? "正在加载 Visio 引擎与图纸…"
              : activeDir
                ? compact
                  ? "当前目录暂无 .vsdx 图纸，可切换目录或打开完整编辑器"
                  : `目录中暂无 .vsdx 文件，可点右上角新建图纸或选择其他文件夹。`
                : "请先选择一个项目或文件夹以预览 .vsdx 图纸。"}
          </div>
        ) : (
          <div
            className="ade-visio-svg-sheet"
            style={
              zoom === "fit"
                ? undefined
                : { width: `${Math.round(zoom * 100)}%` }
            }
            dangerouslySetInnerHTML={{ __html: doc.svg }}
          />
        )}
      </div>

      {/* Bottom strip: pages + zoom + open floating */}
      {(!compact || Boolean(doc)) && (
        <div className="ade-serial-foot">
          {doc && doc.pages.length > 1 ? (
            <div className="ade-visio-pages">
              {doc.pages.map((pg) => (
                <button
                  key={pg.index}
                  type="button"
                  className={`ade-serial-fmt-btn ${doc.page === pg.index ? "active" : ""}`}
                  onClick={() => void openDrawing(doc.path, pg.index)}
                >
                  {pg.name || `P${pg.index}`}
                </button>
              ))}
            </div>
          ) : (
            <span className="ade-serial-foot-lbl mono truncate" title={activeDir}>
              {doc ? `${doc.shapesCount} 图形` : activeDir ? activeDir.split(/[\\/]/).pop() : "未选目录"}
            </span>
          )}
          <span style={{ flex: 1 }} />
          {doc && (
            <div className="ade-visio-zoom">
              <button
                type="button"
                className="ade-serial-fmt-btn"
                title="缩小"
                onClick={() =>
                  setZoom((z) => Math.max(0.5, Number(((z === "fit" ? 1 : z) - 0.2).toFixed(2))))
                }
              >
                <ZoomOut size={11} />
              </button>
              <button
                type="button"
                className={`ade-serial-fmt-btn mono ${zoom === "fit" ? "active" : ""}`}
                title="适应窗口"
                onClick={() => setZoom("fit")}
              >
                {zoomPercent ? `${zoomPercent}%` : "适应"}
              </button>
              <button
                type="button"
                className="ade-serial-fmt-btn"
                title="放大"
                onClick={() =>
                  setZoom((z) => Math.min(2.4, Number(((z === "fit" ? 1 : z) + 0.2).toFixed(2))))
                }
              >
                <ZoomIn size={11} />
              </button>
            </div>
          )}
          {!compact && onOpenFloating && (
            <button type="button" className="ade-serial-link-btn" onClick={onOpenFloating}>
              完整编辑器
            </button>
          )}
        </div>
      )}
    </div>
  );
};
