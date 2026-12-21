import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { DiffView, DiffModeEnum } from "@git-diff-view/react";
import { generateDiffFile } from "@git-diff-view/file";
import "@git-diff-view/react/styles/diff-view.css";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Columns2,
  FileCode2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  RefreshCw,
  RotateCcw,
  Rows2,
  WrapText,
  X,
} from "lucide-react";

export interface DiffFileDetail {
  project_id: string;
  path: string;
  status: "M" | "A" | "D" | "R" | "?";
  language: string;
  old_content: string;
  new_content: string;
  patch: string;
  additions: number;
  deletions: number;
  is_binary: boolean;
  is_lockfile: boolean;
  is_truncated: boolean;
  file_size: number;
  reason: string;
}

interface DiffReviewPaneProps {
  fileDetail: DiffFileDetail | null;
  loading: boolean;
  layoutMode: "split" | "full";
  style?: React.CSSProperties;
  onToggleLayout: () => void;
  onRefresh: () => void;
  onRevert: (path: string) => void;
  onQuoteToChat: (fileDetail: DiffFileDetail) => void;
  onClose: () => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  M: { label: "M", cls: "diff-st-m" },
  A: { label: "A", cls: "diff-st-a" },
  D: { label: "D", cls: "diff-st-d" },
  R: { label: "R", cls: "diff-st-r" },
  "?": { label: "?", cls: "diff-st-u" },
};

export const DiffReviewPane: React.FC<DiffReviewPaneProps> = ({
  fileDetail,
  loading,
  layoutMode,
  style,
  onToggleLayout,
  onRefresh,
  onRevert,
  onQuoteToChat,
  onClose,
}) => {
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light"
      ? "light"
      : "dark"
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const el = document.documentElement;
    const sync = () => setTheme(el.getAttribute("data-theme") === "light" ? "light" : "dark");
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  const [viewMode, setViewMode] = useState<DiffModeEnum>(DiffModeEnum.Unified);
  const [wrap, setWrap] = useState(false);
  const [hunkIdx, setHunkIdx] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);

  const deferredDetail = useDeferredValue(fileDetail);
  const isLargeFile =
    ((deferredDetail?.old_content?.length || 0) + (deferredDetail?.new_content?.length || 0)) > 45000;

  const diffFile = useMemo(() => {
    if (!deferredDetail || deferredDetail.is_binary || deferredDetail.is_truncated) return null;
    try {
      const lang = isLargeFile ? "plaintext" : deferredDetail.language || "plaintext";
      const file = generateDiffFile(
        deferredDetail.path,
        deferredDetail.old_content || "",
        deferredDetail.path,
        deferredDetail.new_content || "",
        lang,
        lang
      );
      file.initTheme(theme === "light" ? "light" : "dark");
      file.init();
      if (viewMode === DiffModeEnum.Split) {
        file.buildSplitDiffLines();
      } else {
        file.buildUnifiedDiffLines();
      }
      return file;
    } catch {
      return null;
    }
  }, [deferredDetail, theme, viewMode, isLargeFile]);

  useEffect(() => {
    setHunkIdx(0);
  }, [fileDetail?.path, viewMode]);

  const jumpHunk = (dir: 1 | -1) => {
    const container = bodyRef.current;
    if (!container) return;
    const hunks = Array.from(container.querySelectorAll(".diff-line-hunk, tr[data-line-kind='hunk']"));
    if (hunks.length === 0) return;
    const nextIdx = (hunkIdx + dir + hunks.length) % hunks.length;
    setHunkIdx(nextIdx);
    hunks[nextIdx]?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const stMeta = STATUS_BADGE[fileDetail?.status || "M"] || STATUS_BADGE.M;
  const pathParts = (fileDetail?.path || "").split("/");
  const fileName = pathParts.pop() || fileDetail?.path || "选择文件";
  const fileDir = pathParts.join("/");

  return (
    <section
      className={`ade-diff-review ${layoutMode === "full" ? "full" : "split"}`}
      style={layoutMode === "split" ? style : undefined}
    >
      <header className="ade-diff-toolbar">
        <div className="ade-diff-controls-left">
          <div className="seg-control" title="切换 Diff 视图模式">
            <button
              type="button"
              className={`seg-btn ${viewMode === DiffModeEnum.Unified ? "active" : ""}`}
              style={{ height: 22, padding: "0 8px", fontSize: 11 }}
              onClick={() => setViewMode(DiffModeEnum.Unified)}
            >
              <Rows2 size={11} />
              <span>Unified</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === DiffModeEnum.Split ? "active" : ""}`}
              style={{ height: 22, padding: "0 8px", fontSize: 11 }}
              onClick={() => setViewMode(DiffModeEnum.Split)}
            >
              <Columns2 size={11} />
              <span>Split</span>
            </button>
          </div>

          <button
            type="button"
            className={`btn btn-xs ${wrap ? "btn-tinted" : "btn-ghost"}`}
            title="自动换行"
            onClick={() => setWrap((w) => !w)}
          >
            <WrapText size={12} />
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="上一个改动块 (Prev Hunk)"
            onClick={() => jumpHunk(-1)}
          >
            <ArrowUp size={12} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="下一个改动块 (Next Hunk)"
            onClick={() => jumpHunk(1)}
          >
            <ArrowDown size={12} />
          </button>
        </div>

        <div className="ade-diff-controls-right">
          {fileDetail && (
            <>
              <button
                type="button"
                className="btn btn-xs btn-tinted"
                title="引用此 Diff 片段到对话输入框"
                onClick={() => onQuoteToChat(fileDetail)}
              >
                <MessageSquarePlus size={12} />
                <span>引用</span>
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger-tinted"
                title="回滚此文件到 HEAD 状态"
                onClick={() => onRevert(fileDetail.path)}
              >
                <RotateCcw size={11} />
                <span>回滚</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="刷新当前文件 Diff"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={layoutMode === "full" ? "切换为与对话左右分屏" : "展开全宽 Diff 审阅"}
            onClick={onToggleLayout}
          >
            {layoutMode === "full" ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="关闭 Diff 审阅视图"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </header>

      <div className="ade-diff-file-bar">
        <div className="ade-diff-file-meta">
          <FileCode2 size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span className={`diff-st-pill mono ${stMeta.cls}`}>{stMeta.label}</span>
          <span className="ade-diff-filename mono" title={fileDetail?.path}>
            {fileName}
          </span>
          {fileDir && (
            <span className="ade-diff-dir mono" title={fileDetail?.path}>
              {fileDir}
            </span>
          )}
        </div>
        {fileDetail && !fileDetail.is_binary && (
          <span className="ade-diff-counts mono">
            <span className="diff-add">+{fileDetail.additions}</span>
            <span className="diff-del">-{fileDetail.deletions}</span>
          </span>
        )}
      </div>

      <div ref={bodyRef} className="ade-diff-canvas">
        {loading ? (
          <div className="ade-diff-placeholder">
            <RefreshCw size={16} className="spin" style={{ color: "var(--accent)" }} />
            <span>正在加载结构化 Diff...</span>
          </div>
        ) : !fileDetail ? (
          <div className="ade-diff-placeholder">
            <span>在右侧变更列表中点击任意文件即可展开宽屏 Diff 审阅</span>
          </div>
        ) : fileDetail.is_binary || fileDetail.is_truncated ? (
          <div className="ade-diff-placeholder">
            <AlertTriangle size={18} style={{ color: "var(--amber)" }} />
            <div style={{ fontWeight: 600, color: "var(--text)" }}>{fileDetail.reason || "文件已折叠"}</div>
            <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {fileDetail.path} · {(fileDetail.file_size / 1024).toFixed(1)} KB
            </div>
          </div>
        ) : diffFile ? (
          <div className={`ade-git-diff-host theme-${theme}`}>
            <DiffView
              diffFile={diffFile}
              diffViewMode={viewMode}
              diffViewTheme={theme === "light" ? "light" : "dark"}
              diffViewHighlight={!isLargeFile}
              diffViewWrap={wrap}
              diffViewFontSize={12}
            />
          </div>
        ) : (
          <pre className="ade-diff-fallback mono">{fileDetail.patch || "(无文本差异)"}</pre>
        )}
      </div>
    </section>
  );
};
