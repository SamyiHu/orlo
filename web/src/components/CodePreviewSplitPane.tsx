import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Copy,
  FileCode2,
  FolderOpen,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  RefreshCw,
  X,
} from "lucide-react";
import { api } from "../api/client";
import { MorphActionButton } from "./MorphActionButton";
import { useRunStore } from "../stores/runStore";

export interface CodePreviewTarget {
  path: string;
  label: string;
  lineTag?: string;
  href?: string;
}

export interface QuotedCodePayload {
  path: string;
  fileName: string;
  lineRange: string;
  language: string;
  snippet: string;
}

interface CodePreviewSplitPaneProps {
  target: CodePreviewTarget | null;
  layoutMode: "split" | "full";
  style?: React.CSSProperties;
  onToggleLayout: () => void;
  onQuoteToChat: (payload: QuotedCodePayload) => void;
  onClose: () => void;
}

interface PreviewFileData {
  path: string;
  name: string;
  language: string;
  encoding?: string;
  size_bytes: number;
  is_binary: boolean;
  is_truncated: boolean;
  total_lines: number;
  content: string;
}

function parseLineRange(tag?: string): { start: number; end: number } | null {
  if (!tag) return null;
  const m = tag.trim().match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (!m) return null;
  const a = Math.max(1, Number(m[1]) || 1);
  const b = m[2] ? Math.max(1, Number(m[2]) || a) : a;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

export const CodePreviewSplitPane: React.FC<CodePreviewSplitPaneProps> = ({
  target,
  layoutMode,
  style,
  onToggleLayout,
  onQuoteToChat,
  onClose,
}) => {
  const showToast = useRunStore((s) => s.showToast);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<PreviewFileData | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number } | null>(null);
  const anchorLineRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const parsed = parseLineRange(target?.lineTag);
    setSelectedRange(parsed);
    anchorLineRef.current = parsed?.start ?? null;
  }, [target?.path, target?.lineTag]);

  useEffect(() => {
    if (!target?.path) {
      setData(null);
      setErrorMsg(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setErrorMsg(null);
    void api
      .previewLocalFile(target.path)
      .then((res) => {
        if (!alive) return;
        setData(res);
      })
      .catch((err: any) => {
        if (!alive) return;
        setData(null);
        setErrorMsg(err?.message || "无法加载文件预览");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [target?.path, reloadNonce]);

  const lines = useMemo(() => {
    if (!data || data.is_binary) return [];
    return data.content.split(/\r?\n/);
  }, [data]);

  // Scroll highlighted anchor line smoothly into view when content loads or anchor updates
  useEffect(() => {
    if (!data || data.is_binary || !selectedRange?.start) return;
    const targetLine = Math.min(lines.length, selectedRange.start);
    const raf = requestAnimationFrame(() => {
      const row = bodyRef.current?.querySelector<HTMLElement>(`[data-preview-line="${targetLine}"]`);
      row?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [data?.path, lines.length, target?.lineTag]);

  if (!target) return null;

  const displayPath = data?.path || target.path;
  const pathParts = displayPath.replace(/\\/g, "/").split("/");
  const fileName = data?.name || pathParts.pop() || target.label || "文件预览";
  const fileDir = pathParts.join("/");

  const handleLineClick = (lineNo: number, shiftKey: boolean) => {
    if (shiftKey && anchorLineRef.current !== null) {
      const s = Math.min(anchorLineRef.current, lineNo);
      const e = Math.max(anchorLineRef.current, lineNo);
      setSelectedRange({ start: s, end: e });
    } else {
      anchorLineRef.current = lineNo;
      setSelectedRange({ start: lineNo, end: lineNo });
    }
  };

  const handleQuote = () => {
    if (!data || data.is_binary || lines.length === 0) return;
    const start = selectedRange ? Math.max(1, Math.min(selectedRange.start, lines.length)) : 1;
    const end = selectedRange
      ? Math.max(start, Math.min(selectedRange.end, lines.length))
      : Math.min(lines.length, 60);
    const snippet = lines.slice(start - 1, end).join("\n");
    const rangeLabel = start === end ? `L${start}` : `L${start}-L${end}`;
    onQuoteToChat({
      path: displayPath,
      fileName,
      lineRange: rangeLabel,
      language: data.language || "plaintext",
      snippet,
    });
    showToast(`已添加引用片段：${fileName} (${rangeLabel})`, "ok");
  };

  const handleReveal = async () => {
    try {
      const res = await api.revealLocalPath(target.href || target.path);
      showToast(
        res.fallback_parent
          ? `已打开所在目录：${fileName}`
          : `已在资源管理器中定位：${fileName}`,
        "ok"
      );
    } catch (err: any) {
      showToast(err?.message || "无法在资源管理器中打开", "error");
    }
  };

  const rangeBadge = selectedRange
    ? selectedRange.start === selectedRange.end
      ? `L${selectedRange.start}`
      : `L${selectedRange.start}-L${selectedRange.end}`
    : null;

  return (
    <section
      className={`ade-diff-review ade-code-preview ${layoutMode === "full" ? "full" : "split"}`}
      style={layoutMode === "split" ? style : undefined}
      data-testid="code-preview-split-pane"
      aria-label={`代码预览：${fileName}`}
    >
      <header className="ade-diff-toolbar">
        <div className="ade-diff-controls-left">
          <span className="badge mono">{data?.language || "text"}</span>
          {data?.encoding && !data.is_binary && (
            <span
              className="badge badge-muted mono"
              data-testid="code-preview-encoding-badge"
              title={`当前文件解码编码：${data.encoding}`}
            >
              {data.encoding}
            </span>
          )}
          {data && !data.is_binary && (
            <span className="ade-code-preview-lines-meta mono">{lines.length} 行</span>
          )}
          {rangeBadge && (
            <span className="badge badge-accent mono" data-testid="code-preview-range-badge">
              {rangeBadge}
            </span>
          )}
        </div>

        <div className="ade-diff-controls-right">
          {data && !data.is_binary && (
            <>
              <button
                type="button"
                className="btn btn-xs btn-tinted"
                data-testid="code-preview-quote-btn"
                title={
                  rangeBadge
                    ? `引用选中范围 ${rangeBadge} 到对话输入框`
                    : "引用代码片段到对话输入框（点击行号或 Shift+点击可精准选行）"
                }
                onClick={handleQuote}
              >
                <MessageSquarePlus size={12} />
                <span>{rangeBadge ? `引用 ${rangeBadge}` : "引用代码"}</span>
              </button>
              <MorphActionButton
                status={copied ? "done" : "idle"}
                idleLabel="复制"
                doneLabel="已复制"
                idleIcon={<Copy size={11} />}
                className="btn btn-xs btn-ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(data.content);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                }}
              />
            </>
          )}

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="在系统资源管理器中定位此文件"
            aria-label="在资源管理器中定位"
            onClick={() => void handleReveal()}
          >
            <FolderOpen size={12} />
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="刷新文件内容"
            disabled={loading}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={layoutMode === "full" ? "恢复左右分屏" : "全宽代码预览"}
            onClick={onToggleLayout}
          >
            {layoutMode === "full" ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>

          <button
            type="button"
            className="btn btn-xs btn-ghost ade-split-close-btn"
            data-testid="code-preview-close-btn"
            title="关闭代码预览"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </header>

      <div className="ade-diff-file-bar">
        <div className="ade-diff-file-meta">
          <FileCode2 size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span className="ade-diff-filename mono" title={displayPath}>
            {fileName}
          </span>
          {fileDir && (
            <span className="ade-diff-dir mono" title={displayPath}>
              {fileDir}
            </span>
          )}
        </div>
        <div className="ade-diff-file-bar-right">
          <span className="ade-diff-annotate-tip">点击行号选行 · Shift 多行</span>
        </div>
      </div>

      {data?.is_truncated && (
        <div className="ade-code-preview-notice">
          <AlertTriangle size={12} style={{ color: "var(--amber)", flexShrink: 0 }} />
          <span>文件超过 256 KB，当前仅展示前段内容以保持流畅。</span>
        </div>
      )}

      <div ref={bodyRef} className="ade-code-preview-body">
        {loading ? (
          <div className="ade-diff-placeholder">
            <RefreshCw size={16} className="spin" style={{ color: "var(--accent)" }} />
            <span>正在加载代码预览…</span>
          </div>
        ) : errorMsg ? (
          <div className="ade-diff-placeholder">
            <AlertTriangle size={18} style={{ color: "var(--amber)" }} />
            <div style={{ fontWeight: 600, color: "var(--text)" }}>{errorMsg}</div>
            <button type="button" className="btn btn-xs btn-secondary" onClick={() => void handleReveal()}>
              <FolderOpen size={12} />
              <span>在资源管理器中查看</span>
            </button>
          </div>
        ) : data?.is_binary ? (
          <div className="ade-diff-placeholder">
            <AlertTriangle size={18} style={{ color: "var(--amber)" }} />
            <div style={{ fontWeight: 600, color: "var(--text)" }}>二进制文件暂不支持文本预览</div>
            <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {fileName} · {(data.size_bytes / 1024).toFixed(1)} KB
            </div>
            <button type="button" className="btn btn-xs btn-secondary" onClick={() => void handleReveal()}>
              <FolderOpen size={12} />
              <span>在资源管理器中打开</span>
            </button>
          </div>
        ) : (
          <div className="ade-code-preview-lines mono" role="region" aria-label="代码内容">
            {lines.map((lineText, idx) => {
              const lineNo = idx + 1;
              const isSelected = Boolean(
                selectedRange && lineNo >= selectedRange.start && lineNo <= selectedRange.end
              );
              return (
                <div
                  key={lineNo}
                  data-preview-line={lineNo}
                  className={`ade-code-line ${isSelected ? "is-selected" : ""}`}
                >
                  <button
                    type="button"
                    className="ade-code-gutter"
                    title={`选择第 ${lineNo} 行（Shift+点击选择范围）`}
                    onClick={(e) => handleLineClick(lineNo, e.shiftKey)}
                  >
                    {lineNo}
                  </button>
                  <span className="ade-code-text">{lineText || " "}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
