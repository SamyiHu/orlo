import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { DiffView, DiffModeEnum, SplitSide } from "@git-diff-view/react";
import { generateDiffFile } from "@git-diff-view/file";
import "@git-diff-view/react/styles/diff-view.css";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Columns2,
  FileCode2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
  Send,
  Trash2,
  WrapText,
  X,
  Zap,
} from "lucide-react";

import type { DiffInlineComment } from "../utils/diffComments";
import { useI18n } from "../i18n";
export type { DiffInlineComment };
export { formatDiffCommentsMarkdown } from "../utils/diffComments";

const MAX_RICH_DIFF_LINES = 1200;
const MAX_RICH_DIFF_CHARS = 80_000;
const INITIAL_CHUNK_LINES = 350;
const CHUNK_STEP_LINES = 500;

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
  comments?: DiffInlineComment[];
  onAddComment?: (item: Omit<DiffInlineComment, "id">) => void;
  onRemoveComment?: (id: string) => void;
  onClearComments?: () => void;
  onSendCommentsToChat?: (items: DiffInlineComment[], sendNow?: boolean) => void;
  onToggleLayout: () => void;
  onRefresh: () => void;
  onRevert: (path: string) => void;
  onQuoteToChat: (fileDetail: DiffFileDetail) => void;
  onClose: () => void;
}

function extractLineSnippet(
  detail: DiffFileDetail | null,
  side: "old" | "new",
  startLine: number,
  endLine: number
): string {
  if (!detail) return "";
  const s = Math.max(1, Math.min(startLine, endLine));
  const e = Math.max(s, Math.max(startLine, endLine));
  const source = side === "old" ? detail.old_content || "" : detail.new_content || "";
  if (source) {
    const lines = source.split(/\r?\n/);
    if (s <= lines.length) {
      const slice = lines.slice(s - 1, Math.min(lines.length, e));
      const numbered = slice.map((ln, i) => `${s + i}: ${ln}`).join("\n");
      return numbered.length > 1200 ? `${numbered.slice(0, 1200)}\n...` : numbered;
    }
  }
  const patchLines = (detail.patch || "").split(/\r?\n/);
  const fallback = patchLines.slice(Math.max(0, s - 1), Math.min(patchLines.length, e + 2)).join("\n");
  return fallback.length > 1200 ? `${fallback.slice(0, 1200)}\n...` : fallback;
}

interface InlineCommentEditorProps {
  side: "old" | "new";
  initialStart: number;
  initialEnd: number;
  maxLine: number;
  onQueue: (startLine: number, endLine: number, text: string) => void;
  onSendDirect: (startLine: number, endLine: number, text: string) => void;
  onCancel: () => void;
}

const InlineCommentEditor: React.FC<InlineCommentEditorProps> = ({
  side,
  initialStart,
  initialEnd,
  maxLine,
  onQueue,
  onSendDirect,
  onCancel,
}) => {
  const { pick, t } = useI18n();
  const [startLine, setStartLine] = useState(initialStart);
  const [endLine, setEndLine] = useState(initialEnd);
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setStartLine(initialStart);
    setEndLine(initialEnd);
  }, [initialStart, initialEnd]);

  useEffect(() => {
    const id = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  const normalizedRange = () => {
    const cap = Math.max(1, maxLine || 99999);
    const a = Math.max(1, Math.min(cap, Number(startLine) || initialStart));
    const b = Math.max(1, Math.min(cap, Number(endLine) || initialEnd));
    return [Math.min(a, b), Math.max(a, b)] as const;
  };

  const handleSubmitQueue = () => {
    const clean = text.trim();
    if (!clean) return;
    const [s, e] = normalizedRange();
    onQueue(s, e, clean);
  };

  const handleSubmitDirect = () => {
    const clean = text.trim();
    if (!clean) return;
    const [s, e] = normalizedRange();
    onSendDirect(s, e, clean);
  };

  return (
    <div
      className="ade-diff-comment-box"
      data-testid="diff-inline-comment-editor"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ade-diff-comment-box-head">
        <span className="ade-diff-comment-range-tag mono">
          <MessageSquare size={11} />
          <span>{side === "old" ? pick("原代码", "Original") : pick("变更后", "Modified")}</span>
        </span>
        <label className="ade-diff-range-inputs mono" title={pick("可调整起止行号，或按住 Shift 点击行号快速选范围", "Adjust line range, or Shift+Click another line")}>
          <span>L</span>
          <input
            type="number"
            min={1}
            max={Math.max(1, maxLine || 99999)}
            value={startLine}
            aria-label={pick("起始行号", "Start line")}
            onChange={(e) => setStartLine(Number(e.target.value) || 1)}
          />
          <span>–</span>
          <input
            type="number"
            min={1}
            max={Math.max(1, maxLine || 99999)}
            value={endLine}
            aria-label={pick("结束行号", "End line")}
            onChange={(e) => setEndLine(Number(e.target.value) || startLine)}
          />
        </label>
        <span className="ade-diff-comment-hint">{pick("Shift+点击可选范围 · Ctrl+Enter 加入", "Shift+Click for range · Ctrl+Enter to queue")}</span>
        <button
          type="button"
          className="ade-icon-btn sm"
          style={{ marginLeft: "auto" }}
          title={pick("取消批注", "Cancel comment")}
          onClick={onCancel}
        >
          <X size={12} />
        </button>
      </div>
      <textarea
        ref={textareaRef}
        className="ade-diff-comment-textarea"
        rows={2}
        placeholder={pick("输入对所选代码行的修改意见或审查批注…", "Add a review comment or requested change for these lines…")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            handleSubmitQueue();
          }
        }}
      />
      <div className="ade-diff-comment-box-foot">
        <button type="button" className="btn btn-xs btn-ghost" onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          data-testid="diff-comment-queue-btn"
          disabled={!text.trim()}
          onClick={handleSubmitQueue}
        >
          <MessageSquarePlus size={11} />
          <span>{pick("加入批注队列", "Queue Comment")}</span>
        </button>
        <button
          type="button"
          className="btn btn-xs btn-primary"
          data-testid="diff-comment-send-btn"
          disabled={!text.trim()}
          onClick={handleSubmitDirect}
        >
          <Send size={11} />
          <span>{pick("注入对话", "Send to Chat")}</span>
        </button>
      </div>
    </div>
  );
};

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  M: { label: "M", cls: "diff-st-m" },
  A: { label: "A", cls: "diff-st-a" },
  D: { label: "D", cls: "diff-st-d" },
  R: { label: "R", cls: "diff-st-r" },
  "?": { label: "?", cls: "diff-st-u" },
};

const ChunkedPatchViewer: React.FC<{
  patch: string;
  newContent: string;
  status: string;
  wrap: boolean;
  onPickLine?: (lineNumber: number, shiftKey: boolean) => void;
  activeEditor?: {
    anchorLine: number;
    startLine: number;
    endLine: number;
    side: "old" | "new";
  } | null;
  renderEditor?: () => React.ReactNode;
  commentsByLine?: Map<number, DiffInlineComment[]>;
  onRemoveComment?: (id: string) => void;
}> = React.memo(({
  patch,
  newContent,
  status,
  wrap,
  onPickLine,
  activeEditor,
  renderEditor,
  commentsByLine,
  onRemoveComment,
}) => {
  const { pick } = useI18n();
  const lines = useMemo(() => {
    if (patch && patch.length > 0) {
      return patch.split(/\r?\n/);
    }
    if (status === "?" && newContent) {
      return newContent.split(/\r?\n/).map((ln) => `+${ln}`);
    }
    return [];
  }, [patch, newContent, status]);

  const [visibleCount, setVisibleCount] = useState(INITIAL_CHUNK_LINES);
  useEffect(() => {
    setVisibleCount(INITIAL_CHUNK_LINES);
  }, [patch, newContent, status]);

  const slice = useMemo(() => lines.slice(0, visibleCount), [lines, visibleCount]);
  const remaining = Math.max(0, lines.length - slice.length);

  return (
    <div className={`ade-diff-chunked mono ${wrap ? "is-wrap" : ""}`}>
      {slice.map((line, idx) => {
        const lineNo = idx + 1;
        const isHunk = line.startsWith("@@");
        const isMeta =
          line.startsWith("diff --git") ||
          line.startsWith("+++") ||
          line.startsWith("---") ||
          line.startsWith("new file mode");
        const isAdd = !isMeta && line.startsWith("+");
        const isDel = !isMeta && line.startsWith("-");
        const cls = isHunk
          ? "ade-diff-line diff-hunk diff-line-hunk"
          : isMeta
          ? "ade-diff-line diff-head"
          : isAdd
          ? "ade-diff-line diff-add"
          : isDel
          ? "ade-diff-line diff-del"
          : "ade-diff-line diff-ctx";
        const lineComments = commentsByLine?.get(lineNo) || [];
        return (
          <React.Fragment key={idx}>
            <div className={cls}>
              {onPickLine && !isHunk && !isMeta ? (
                <button
                  type="button"
                  className="ade-diff-chunk-add-btn"
                  title={pick("点击批注此行（Shift+点击选择行范围）", "Comment on this line (Shift+Click for range)")}
                  onClick={(e) => onPickLine(lineNo, e.shiftKey)}
                >
                  <Plus size={10} />
                </button>
              ) : (
                <span className="ade-diff-chunk-add-spacer" />
              )}
              <span className="ade-diff-chunk-ln">{lineNo}</span>
              <span className="ade-diff-chunk-txt">{line || " "}</span>
            </div>
            {lineComments.map((c) => (
              <div key={c.id} className="ade-diff-comment-saved">
                <span className="ade-diff-comment-range-tag mono">
                  L{c.startLine === c.endLine ? c.startLine : `${c.startLine}-${c.endLine}`}
                </span>
                <span className="ade-diff-comment-saved-txt">{c.comment}</span>
                {onRemoveComment && (
                  <button
                    type="button"
                    className="ade-icon-btn sm"
                    title={pick("移除该条批注", "Remove comment")}
                    onClick={() => onRemoveComment(c.id)}
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            ))}
            {activeEditor && activeEditor.anchorLine === lineNo && renderEditor?.()}
          </React.Fragment>
        );
      })}
      {remaining > 0 && (
        <div className="ade-diff-chunk-more">
          <button
            type="button"
            className="btn btn-xs btn-secondary"
            onClick={() => setVisibleCount((c) => c + CHUNK_STEP_LINES)}
          >
            {pick(
              `加载更多 (+${Math.min(CHUNK_STEP_LINES, remaining)} 行 · 剩余 ${remaining} 行)`,
              `Load more (+${Math.min(CHUNK_STEP_LINES, remaining)} lines · ${remaining} left)`
            )}
          </button>
          {remaining <= 2500 && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setVisibleCount(lines.length)}
            >
              {pick(`全部展开 (${lines.length} 行)`, `Expand all (${lines.length} lines)`)}
            </button>
          )}
        </div>
      )}
    </div>
  );
});
ChunkedPatchViewer.displayName = "ChunkedPatchViewer";

export const DiffReviewPane: React.FC<DiffReviewPaneProps> = React.memo(({
  fileDetail,
  loading,
  layoutMode,
  style,
  comments = [],
  onAddComment,
  onRemoveComment,
  onClearComments,
  onSendCommentsToChat,
  onToggleLayout,
  onRefresh,
  onRevert,
  onQuoteToChat,
  onClose,
}) => {
  const { pick, t } = useI18n();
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
  const [forceRichView, setForceRichView] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Inline comment range tracking (supports single click + Shift+click range selection)
  const shiftHeldRef = useRef(false);
  const lastClickAnchorRef = useRef<{ side: "old" | "new"; lineNumber: number } | null>(null);
  const [pendingRange, setPendingRange] = useState<{
    side: "old" | "new";
    startLine: number;
    endLine: number;
    anchorLine: number;
  } | null>(null);

  useEffect(() => {
    setForceRichView(false);
    setPendingRange(null);
    lastClickAnchorRef.current = null;
  }, [fileDetail?.path]);

  const currentFileComments = useMemo(
    () => (fileDetail ? comments.filter((c) => c.path === fileDetail.path) : []),
    [comments, fileDetail]
  );

  const extendData = useMemo(() => {
    const oldFile: Record<string, { data: DiffInlineComment[] }> = {};
    const newFile: Record<string, { data: DiffInlineComment[] }> = {};
    for (const c of currentFileComments) {
      const bucket = c.side === "old" ? oldFile : newFile;
      const key = String(c.endLine);
      if (!bucket[key]) bucket[key] = { data: [] };
      bucket[key].data.push(c);
    }
    return { oldFile, newFile };
  }, [currentFileComments]);

  const chunkCommentsByLine = useMemo(() => {
    const map = new Map<number, DiffInlineComment[]>();
    for (const c of currentFileComments) {
      const list = map.get(c.endLine) || [];
      list.push(c);
      map.set(c.endLine, list);
    }
    return map;
  }, [currentFileComments]);

  const maxNewLines = useMemo(
    () => (fileDetail?.new_content ? fileDetail.new_content.split(/\r?\n/).length : 9999),
    [fileDetail?.new_content]
  );
  const maxOldLines = useMemo(
    () => (fileDetail?.old_content ? fileDetail.old_content.split(/\r?\n/).length : 9999),
    [fileDetail?.old_content]
  );

  const openRangeAtLine = useCallback((side: "old" | "new", lineNumber: number, isShift: boolean) => {
    const prev = lastClickAnchorRef.current;
    let startLine = lineNumber;
    let endLine = lineNumber;
    if (isShift && prev && prev.side === side) {
      startLine = Math.min(prev.lineNumber, lineNumber);
      endLine = Math.max(prev.lineNumber, lineNumber);
    } else {
      lastClickAnchorRef.current = { side, lineNumber };
    }
    setPendingRange({ side, startLine, endLine, anchorLine: lineNumber });
  }, []);

  const handleWidgetButtonClick = useCallback(
    (lineNumber: number, side: SplitSide) => {
      const sideStr: "old" | "new" = side === SplitSide.old ? "old" : "new";
      openRangeAtLine(sideStr, lineNumber, shiftHeldRef.current);
    },
    [openRangeAtLine]
  );

  const buildCommentPayload = useCallback(
    (side: "old" | "new", startLine: number, endLine: number, text: string): Omit<DiffInlineComment, "id"> | null => {
      if (!fileDetail) return null;
      return {
        path: fileDetail.path,
        side,
        startLine,
        endLine,
        language: fileDetail.language || "plaintext",
        snippet: extractLineSnippet(fileDetail, side, startLine, endLine),
        comment: text,
      };
    },
    [fileDetail]
  );

  const deferredDetail = useDeferredValue(fileDetail);
  const totalChars =
    (deferredDetail?.old_content?.length || 0) + (deferredDetail?.new_content?.length || 0);
  const estimatedLines = useMemo(() => {
    if (!deferredDetail) return 0;
    const statLines = (deferredDetail.additions || 0) + (deferredDetail.deletions || 0);
    if (statLines > 0) return statLines;
    let count = 0;
    const s1 = deferredDetail.new_content || "";
    const s2 = deferredDetail.old_content || "";
    for (let i = 0; i < s1.length; i++) if (s1.charCodeAt(i) === 10) count++;
    for (let i = 0; i < s2.length; i++) if (s2.charCodeAt(i) === 10) count++;
    return count;
  }, [deferredDetail]);

  const useFastChunkedView =
    !forceRichView &&
    Boolean(deferredDetail && !deferredDetail.is_binary && !deferredDetail.is_truncated) &&
    (estimatedLines > MAX_RICH_DIFF_LINES || totalChars > MAX_RICH_DIFF_CHARS);

  const isMediumOrLargeFile = estimatedLines > 400 || totalChars > 30_000;

  const diffFile = useMemo(() => {
    if (!deferredDetail || deferredDetail.is_binary || deferredDetail.is_truncated || useFastChunkedView) {
      return null;
    }
    try {
      const lang = isMediumOrLargeFile ? "plaintext" : deferredDetail.language || "plaintext";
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
  }, [deferredDetail, theme, viewMode, isMediumOrLargeFile, useFastChunkedView]);

  const handleEnableRich = useCallback(() => setForceRichView(true), []);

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
  const fileName = pathParts.pop() || fileDetail?.path || pick("选择文件", "Select File");
  const fileDir = pathParts.join("/");

  return (
    <section
      className={`ade-diff-review ${layoutMode === "full" ? "full" : "split"}`}
      style={layoutMode === "split" ? style : undefined}
    >
      <header className="ade-diff-toolbar">
        <div className="ade-diff-controls-left">
          <div className="seg-control" title={pick("切换 Diff 视图模式", "Switch diff view mode")}>
            <button
              type="button"
              className={`seg-btn ${viewMode === DiffModeEnum.Unified ? "active" : ""}`}
              title={pick("统一视图", "Unified")}
              style={{ height: 22, padding: "0 7px", fontSize: 11 }}
              onClick={() => setViewMode(DiffModeEnum.Unified)}
            >
              <Rows2 size={11} />
              <span className="ade-diff-seg-label">{pick("统一视图", "Unified")}</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${viewMode === DiffModeEnum.Split ? "active" : ""}`}
              title={pick("分栏视图", "Split")}
              style={{ height: 22, padding: "0 7px", fontSize: 11 }}
              onClick={() => setViewMode(DiffModeEnum.Split)}
            >
              <Columns2 size={11} />
              <span className="ade-diff-seg-label">{pick("分栏对比", "Split")}</span>
            </button>
          </div>

          <button
            type="button"
            className={`btn btn-xs ${wrap ? "btn-tinted" : "btn-ghost"}`}
            title={pick("自动换行", "Word Wrap")}
            onClick={() => setWrap((w) => !w)}
          >
            <WrapText size={12} />
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("上一个改动块", "Previous Hunk")}
            onClick={() => jumpHunk(-1)}
          >
            <ArrowUp size={12} />
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("下一个改动块", "Next Hunk")}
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
                title={pick("引用此 Diff 片段到对话输入框", "Quote this diff into composer")}
                onClick={() => onQuoteToChat(fileDetail)}
              >
                <MessageSquarePlus size={12} />
                <span>{pick("引用", "Quote")}</span>
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger-tinted"
                title={pick("回滚此文件到 HEAD 状态", "Revert file to HEAD")}
                onClick={() => onRevert(fileDetail.path)}
              >
                <RotateCcw size={11} />
                <span>{pick("回滚", "Revert")}</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={pick("刷新当前文件 Diff", "Refresh diff")}
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={layoutMode === "full" ? pick("切换为与对话左右分屏", "Switch to split view") : pick("展开全宽 Diff 审阅", "Expand full width")}
            onClick={onToggleLayout}
          >
            {layoutMode === "full" ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost ade-split-close-btn"
            data-testid="diff-review-close-btn"
            title={pick("关闭 Diff 审阅视图", "Close diff review")}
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
        <div className="ade-diff-file-bar-right">
          {fileDetail && !fileDetail.is_binary && !fileDetail.is_truncated && onAddComment && (
            <span
              className="ade-diff-annotate-tip"
              title={pick("悬停代码行点击 + 发起批注，按住 Shift 再点另一行可选中多行范围", "Hover a line and click + to comment; Shift+Click another line for multi-line range")}
            >
              {pick("+ 行级批注 · Shift 多行", "+ Comment · Shift range")}
            </span>
          )}
          {fileDetail && !fileDetail.is_binary && (
            <span className="ade-diff-counts mono">
              <span className="diff-add">+{fileDetail.additions}</span>
              <span className="diff-del">-{fileDetail.deletions}</span>
            </span>
          )}
        </div>
      </div>

      {comments.length > 0 && (
        <div className="ade-diff-comment-bar" data-testid="diff-comment-queue-bar">
          <MessageSquare size={12} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span className="ade-diff-comment-bar-text">
            {pick("待发批注 ", "Queued comments ")}
            <strong className="mono">{comments.length}</strong>
            {pick(" 条", "")}
            {fileDetail && currentFileComments.length > 0 && currentFileComments.length < comments.length
              ? pick(`（当前文件 ${currentFileComments.length} 条）`, ` (${currentFileComments.length} in this file)`)
              : ""}
          </span>
          <div className="ade-diff-comment-bar-actions">
            {onSendCommentsToChat && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                data-testid="diff-send-all-comments-btn"
                onClick={() => onSendCommentsToChat(comments, false)}
              >
                <Send size={11} />
                <span>{pick("注入对话输入框", "Send to Composer")}</span>
              </button>
            )}
            {onClearComments && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                onClick={onClearComments}
              >
                {t("common.clear")}
              </button>
            )}
          </div>
        </div>
      )}

      <div
        ref={bodyRef}
        className="ade-diff-canvas"
        onMouseDownCapture={(e) => {
          shiftHeldRef.current = e.shiftKey;
        }}
      >
        {loading ? (
          <div className="ade-diff-placeholder">
            <RefreshCw size={16} className="spin" style={{ color: "var(--accent)" }} />
            <span>{pick("正在加载结构化 Diff...", "Loading structured diff…")}</span>
          </div>
        ) : !fileDetail ? (
          <div className="ade-diff-placeholder">
            <span>{pick("在右侧变更列表中点击任意文件即可展开宽屏 Diff 审阅", "Select any file in the changed-files list to inspect its diff")}</span>
          </div>
        ) : fileDetail.is_binary || fileDetail.is_truncated ? (
          <div className="ade-diff-placeholder">
            <AlertTriangle size={18} style={{ color: "var(--amber)" }} />
            <div style={{ fontWeight: 600, color: "var(--text)" }}>{fileDetail.reason || pick("文件已折叠", "File collapsed")}</div>
            <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {fileDetail.path} · {(fileDetail.file_size / 1024).toFixed(1)} KB
            </div>
          </div>
        ) : useFastChunkedView && deferredDetail ? (
          <div className="ade-diff-fast-wrap">
            <div className="ade-diff-fast-banner">
              <Zap size={13} style={{ color: "var(--emerald)", flexShrink: 0 }} />
              <span>
                {pick(
                  `大文件高性能预览（${estimatedLines.toLocaleString()} 行 · ${(totalChars / 1024).toFixed(0)} KB）· 已分块渲染以保持 60 FPS`,
                  `Fast chunked preview (${estimatedLines.toLocaleString()} lines · ${(totalChars / 1024).toFixed(0)} KB) to stay at 60 FPS`
                )}
              </span>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                style={{ marginLeft: "auto" }}
                onClick={handleEnableRich}
              >
                {pick("切换完整语法视图", "Switch to Full Syntax View")}
              </button>
            </div>
            <ChunkedPatchViewer
              patch={deferredDetail.patch}
              newContent={deferredDetail.new_content}
              status={deferredDetail.status}
              wrap={wrap}
              onPickLine={
                onAddComment
                  ? (lineNo, isShift) => openRangeAtLine("new", lineNo, isShift)
                  : undefined
              }
              activeEditor={pendingRange}
              commentsByLine={chunkCommentsByLine}
              onRemoveComment={onRemoveComment}
              renderEditor={() =>
                pendingRange ? (
                  <InlineCommentEditor
                    side={pendingRange.side}
                    initialStart={pendingRange.startLine}
                    initialEnd={pendingRange.endLine}
                    maxLine={pendingRange.side === "old" ? maxOldLines : maxNewLines}
                    onCancel={() => setPendingRange(null)}
                    onQueue={(s, e, text) => {
                      const payload = buildCommentPayload(pendingRange.side, s, e, text);
                      if (payload && onAddComment) onAddComment(payload);
                      setPendingRange(null);
                    }}
                    onSendDirect={(s, e, text) => {
                      const payload = buildCommentPayload(pendingRange.side, s, e, text);
                      if (payload && onSendCommentsToChat) {
                        onSendCommentsToChat([{ ...payload, id: `direct_${Date.now()}` }], false);
                      }
                      setPendingRange(null);
                    }}
                  />
                ) : null
              }
            />
          </div>
        ) : diffFile ? (
          <div className={`ade-git-diff-host theme-${theme}`}>
            <DiffView<DiffInlineComment[]>
              diffFile={diffFile}
              diffViewMode={viewMode}
              diffViewTheme={theme === "light" ? "light" : "dark"}
              diffViewHighlight={!isMediumOrLargeFile}
              diffViewWrap={wrap}
              diffViewFontSize={12}
              diffViewAddWidget={Boolean(onAddComment)}
              extendData={extendData}
              onAddWidgetClick={handleWidgetButtonClick}
              renderWidgetLine={({ side, lineNumber, onClose: closeWidget }) => {
                const sideStr: "old" | "new" = side === SplitSide.old ? "old" : "new";
                const usePending =
                  pendingRange &&
                  pendingRange.side === sideStr &&
                  pendingRange.anchorLine === lineNumber;
                const initStart = usePending ? pendingRange.startLine : lineNumber;
                const initEnd = usePending ? pendingRange.endLine : lineNumber;
                return (
                  <InlineCommentEditor
                    side={sideStr}
                    initialStart={initStart}
                    initialEnd={initEnd}
                    maxLine={sideStr === "old" ? maxOldLines : maxNewLines}
                    onCancel={() => {
                      setPendingRange(null);
                      closeWidget();
                    }}
                    onQueue={(s, e, text) => {
                      const payload = buildCommentPayload(sideStr, s, e, text);
                      if (payload && onAddComment) onAddComment(payload);
                      setPendingRange(null);
                      closeWidget();
                    }}
                    onSendDirect={(s, e, text) => {
                      const payload = buildCommentPayload(sideStr, s, e, text);
                      if (payload && onSendCommentsToChat) {
                        onSendCommentsToChat([{ ...payload, id: `direct_${Date.now()}` }], false);
                      }
                      setPendingRange(null);
                      closeWidget();
                    }}
                  />
                );
              }}
              renderExtendLine={({ data }) => {
                if (!Array.isArray(data) || data.length === 0) return null;
                return (
                  <div className="ade-diff-comment-saved-stack">
                    {data.map((c) => (
                      <div key={c.id} className="ade-diff-comment-saved" data-testid="diff-saved-comment-row">
                        <span className="ade-diff-comment-range-tag mono">
                          {c.side === "old" ? pick("原", "Old") : pick("新", "New")} L
                          {c.startLine === c.endLine ? c.startLine : `${c.startLine}-${c.endLine}`}
                        </span>
                        <span className="ade-diff-comment-saved-txt">{c.comment}</span>
                        {onRemoveComment && (
                          <button
                            type="button"
                            className="ade-icon-btn sm"
                            title={pick("移除该条批注", "Remove comment")}
                            onClick={() => onRemoveComment(c.id)}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                );
              }}
            />
          </div>
        ) : (
          <pre className="ade-diff-fallback mono">{fileDetail.patch || pick("(无文本差异)", "(No textual diff)")}</pre>
        )}
      </div>
    </section>
  );
});
DiffReviewPane.displayName = "DiffReviewPane";
