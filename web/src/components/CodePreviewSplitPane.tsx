import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Columns2,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FileImage,
  FileText,
  Film,
  FolderOpen,
  Globe,
  ListOrdered,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Pencil,
  RefreshCw,
  Save,
  X,
  ZoomIn,
} from "lucide-react";
import { api, resolveApiUrl } from "../api/client";
import { AgentMarkdown } from "./AgentMarkdown";
import { MorphActionButton } from "./MorphActionButton";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";
import { openUrlInExternalBrowser } from "../utils/browserNav";
import { useI18n } from "../i18n";

const EXECUTABLE_SCRIPT_EXTS = new Set(["cmd", "bat", "ps1", "sh", "vbs", "reg", "exe", "msi"]);

export interface CodePreviewTarget {
  path: string;
  label: string;
  lineTag?: string;
  href?: string;
  cwd?: string;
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

type PreviewKind = "markdown" | "html" | "image" | "video" | "audio" | "pdf" | "text" | "binary";

interface PreviewFileData {
  path: string;
  name: string;
  language: string;
  preview_kind?: PreviewKind;
  mime_type?: string;
  read_only?: boolean;
  preview_asset_url?: string;
  encoding?: string;
  size_bytes: number;
  is_binary: boolean;
  is_truncated: boolean;
  total_lines: number;
  content: string;
}

type MdViewMode = "preview" | "split" | "edit" | "lines";

function inferPreviewKind(filePath?: string | null, language?: string | null): PreviewKind {
  if ((language || "").toLowerCase() === "markdown") return "markdown";
  const clean = (filePath || "").split("#")[0].trim().toLowerCase();
  const dotIdx = clean.lastIndexOf(".");
  const ext = dotIdx > 0 ? clean.slice(dotIdx + 1) : "";
  if (["md", "mdx", "markdown"].includes(ext)) return "markdown";
  if (["html", "htm"].includes(ext)) return "html";
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "svg"].includes(ext)) return "image";
  if (["mp4", "m4v", "webm", "mov"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg"].includes(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  return "text";
}

function isMarkdownFile(filePath?: string | null, language?: string | null): boolean {
  return inferPreviewKind(filePath, language) === "markdown";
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
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<PreviewFileData | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const [mdMode, setMdMode] = useState<MdViewMode>("preview");
  const [draftContent, setDraftContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number } | null>(null);
  const anchorLineRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const parsed = parseLineRange(target?.lineTag);
    setSelectedRange(parsed);
    anchorLineRef.current = parsed?.start ?? null;
    const guessedKind = inferPreviewKind(target?.path);
    if (guessedKind === "markdown" || guessedKind === "html" || guessedKind === "image") {
      setMdMode(parsed ? "lines" : "preview");
    } else {
      setMdMode("lines");
    }
  }, [target?.path, target?.lineTag]);

  useEffect(() => {
    if (!target?.path) {
      setData(null);
      setDraftContent("");
      setSavedContent("");
      setErrorMsg(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setErrorMsg(null);
    void api
      .previewLocalFile(target.path, target.cwd)
      .then((res) => {
        if (!alive) return;
        setData(res);
        setDraftContent(res.content || "");
        setSavedContent(res.content || "");
      })
      .catch((err: any) => {
        if (!alive) return;
        const msg = String(err?.message || "");
        const isBoundaryBlocked =
          err?.status === 403 ||
          /安全限制|仅允许访问已登记工程目录|forbidden/i.test(msg);
        if (isBoundaryBlocked) {
          const cleanPath = (target.path || "").split("#")[0];
          const baseName = cleanPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || target.label || cleanPath;
          const dotIdx = baseName.lastIndexOf(".");
          const ext = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : "";
          const isScript = EXECUTABLE_SCRIPT_EXTS.has(ext);
          void api
            .revealLocalPath(target.href || target.path, target.cwd)
            .then((res) => {
              if (!alive) return;
              showToast(
                isScript
                  ? pick(
                      `出于安全限制不会直接执行脚本，已在资源管理器中定位：${baseName}`,
                      `Blocked direct script execution for safety — revealed in Explorer: ${baseName}`
                    )
                  : res.fallback_parent
                    ? pick(
                        `工作区外路径未找到原文件，已打开所在目录：${baseName}`,
                        `External file not found — opened parent folder: ${baseName}`
                      )
                    : pick(
                        `工作区外文件无法内联预览，已在资源管理器中定位：${baseName}`,
                        `External file cannot be previewed inline — revealed in Explorer: ${baseName}`
                      ),
                "info"
              );
              onClose();
            })
            .catch(() => {
              if (!alive) return;
              setData(null);
              setDraftContent("");
              setSavedContent("");
              setErrorMsg(msg || pick("无法加载文件预览", "Unable to load file preview"));
            });
          return;
        }
        setData(null);
        setDraftContent("");
        setSavedContent("");
        setErrorMsg(msg || pick("无法加载文件预览", "Unable to load file preview"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [target?.path, target?.cwd, reloadNonce]);

  const previewKind: PreviewKind =
    data?.preview_kind || inferPreviewKind(data?.path || target?.path, data?.language);
  const isMarkdown = previewKind === "markdown";
  const isHtml = previewKind === "html";
  const isImage = previewKind === "image";
  const isVideo = previewKind === "video";
  const isAudio = previewKind === "audio";
  const isPdf = previewKind === "pdf";
  const isSvg = (data?.path || target?.path || "").split("#")[0].trim().toLowerCase().endsWith(".svg");
  const isRichVisual = isHtml || isImage || isVideo || isAudio || isPdf;
  const assetUrl = data?.preview_asset_url ? resolveApiUrl(data.preview_asset_url) : null;
  const canToggleSource = Boolean((isHtml || (isSvg && data && !data.is_binary)) && assetUrl);
  const effectiveMode: MdViewMode =
    isMarkdown && data && !data.is_binary
      ? mdMode
      : isRichVisual
        ? canToggleSource && mdMode === "lines"
          ? "lines"
          : "preview"
        : "lines";
  const canEditMd = Boolean(
    isMarkdown && data && !data.is_binary && !data.is_truncated && !data.read_only
  );
  const isDirty = canEditMd && draftContent !== savedContent;

  const lines = useMemo(() => {
    if (!data || data.is_binary) return [];
    return (isMarkdown ? draftContent : data.content).split(/\r?\n/);
  }, [data, isMarkdown, draftContent]);

  // Scroll highlighted anchor line smoothly into view when content loads or anchor updates
  useEffect(() => {
    if (!data || data.is_binary || effectiveMode !== "lines" || !selectedRange?.start) return;
    const targetLine = Math.min(lines.length, selectedRange.start);
    const raf = requestAnimationFrame(() => {
      const row = bodyRef.current?.querySelector<HTMLElement>(`[data-preview-line="${targetLine}"]`);
      row?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [data?.path, lines.length, target?.lineTag, effectiveMode]);

  if (!target) return null;

  const displayPath = data?.path || target.path;
  const pathParts = displayPath.replace(/\\/g, "/").split("/");
  const fileName = data?.name || pathParts.pop() || target.label || "文件预览";
  const fileDir = pathParts.join("/");

  const handleSave = async () => {
    if (!canEditMd || !isDirty || saving) return;
    setSaving(true);
    try {
      const res = await api.saveLocalFile(displayPath, draftContent, target.cwd);
      setSavedContent(draftContent);
      setData((prev) =>
        prev
          ? {
              ...prev,
              content: draftContent,
              size_bytes: res.size_bytes,
              total_lines: res.total_lines,
              encoding: res.encoding || "UTF-8",
            }
          : prev
      );
      showToast(`已保存：${fileName}`, "ok");
    } catch (err: any) {
      showToast(err?.message || "保存文件失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave();
      return;
    }
    if (e.key === "Tab" && !e.shiftKey) {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${draftContent.slice(0, start)}  ${draftContent.slice(end)}`;
      setDraftContent(next);
      requestAnimationFrame(() => {
        el.selectionStart = start + 2;
        el.selectionEnd = start + 2;
      });
    }
  };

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
      const res = await api.revealLocalPath(data?.path || target.path || target.href || "", target.cwd);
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
          <span className="badge mono">
            {isRichVisual ? previewKind : data?.language || (isMarkdown ? "markdown" : "text")}
          </span>
          {data?.read_only && (
            <span
              className="badge badge-muted"
              title={pick("该文件位于只读或 Agent 产物目录，支持预览不可直接覆盖保存", "Read-only external or agent artifact — preview supported, direct edit disabled")}
            >
              {pick("只读", "Read-only")}
            </span>
          )}
          {data?.encoding && !data.is_binary && !isRichVisual && (
            <span
              className="badge badge-muted mono"
              data-testid="code-preview-encoding-badge"
              title={`当前文件解码编码：${data.encoding}`}
            >
              {data.encoding}
            </span>
          )}
          {data && !data.is_binary && (!isRichVisual || effectiveMode === "lines") && (
            <span className="ade-code-preview-lines-meta mono">{lines.length} 行</span>
          )}
          {data && isRichVisual && effectiveMode !== "lines" && (
            <span className="ade-code-preview-lines-meta mono">
              {data.size_bytes >= 1024 * 1024
                ? `${(data.size_bytes / (1024 * 1024)).toFixed(2)} MB`
                : `${(data.size_bytes / 1024).toFixed(1)} KB`}
            </span>
          )}
          {isDirty && (
            <span className="ade-md-dirty-pill" data-testid="md-dirty-badge">
              <span className="ade-md-dirty-dot" aria-hidden="true" />
              <span>未保存</span>
            </span>
          )}
          {effectiveMode === "lines" && rangeBadge && (
            <span className="badge badge-accent mono" data-testid="code-preview-range-badge">
              {rangeBadge}
            </span>
          )}
        </div>

        <div className="ade-diff-controls-right">
          {canToggleSource && (
            <div
              className="ade-md-mode-seg"
              role="tablist"
              aria-label={pick("文件预览视图模式", "File preview view mode")}
              data-testid="rich-preview-mode-switch"
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "preview"}
                className={`ade-md-mode-btn ${effectiveMode === "preview" ? "is-active" : ""}`}
                onClick={() => setMdMode("preview")}
              >
                <Eye size={11.5} />
                <span>{pick("预览", "Preview")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "lines"}
                className={`ade-md-mode-btn ${effectiveMode === "lines" ? "is-active" : ""}`}
                onClick={() => setMdMode("lines")}
              >
                <ListOrdered size={11.5} />
                <span>{pick("源码", "Source")}</span>
              </button>
            </div>
          )}

          {isImage && assetUrl && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={pick("在灯箱中放大查看", "Zoom in lightbox")}
              aria-label={pick("在灯箱中放大查看", "Zoom in lightbox")}
              onClick={() =>
                useWindowStore.getState().openImageLightbox([
                  {
                    id: displayPath,
                    src: assetUrl,
                    title: fileName,
                    filePath: displayPath,
                    mimeType: data?.mime_type,
                  },
                ])
              }
            >
              <ZoomIn size={12} />
              <span className="ade-preview-btn-label">{pick("放大", "Zoom")}</span>
            </button>
          )}

          {(isHtml || isPdf) && assetUrl && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={pick("在系统外部浏览器中打开", "Open in external browser")}
              aria-label={pick("在系统外部浏览器中打开", "Open in external browser")}
              onClick={() => void openUrlInExternalBrowser(assetUrl)}
            >
              <ExternalLink size={12} />
              <span className="ade-preview-btn-label">{pick("浏览器打开", "Open in Browser")}</span>
            </button>
          )}

          {isMarkdown && data && !data.is_binary && (
            <div
              className="ade-md-mode-seg"
              role="tablist"
              aria-label="Markdown 视图模式"
              data-testid="md-preview-mode-switch"
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "preview"}
                className={`ade-md-mode-btn ${effectiveMode === "preview" ? "is-active" : ""}`}
                data-testid="md-mode-preview"
                onClick={() => setMdMode("preview")}
              >
                <Eye size={11.5} />
                <span>预览</span>
              </button>
              {canEditMd && (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveMode === "split"}
                    className={`ade-md-mode-btn ${effectiveMode === "split" ? "is-active" : ""}`}
                    data-testid="md-mode-split"
                    title="左侧编辑、右侧实时渲染预览"
                    onClick={() => setMdMode("split")}
                  >
                    <Columns2 size={11.5} />
                    <span>双栏</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveMode === "edit"}
                    className={`ade-md-mode-btn ${effectiveMode === "edit" ? "is-active" : ""}`}
                    data-testid="md-mode-edit"
                    title="纯编辑 Markdown 源码"
                    onClick={() => setMdMode("edit")}
                  >
                    <Pencil size={11.5} />
                    <span>编辑</span>
                  </button>
                </>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "lines"}
                className={`ade-md-mode-btn ${effectiveMode === "lines" ? "is-active" : ""}`}
                data-testid="md-mode-lines"
                onClick={() => setMdMode("lines")}
              >
                <ListOrdered size={11.5} />
                <span>行号</span>
              </button>
            </div>
          )}

          {isDirty && (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              data-testid="md-save-btn"
              title="保存修改到磁盘 (Ctrl+S)"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <Save size={12} />
              <span>{saving ? "保存中…" : "保存"}</span>
            </button>
          )}

          {data && !data.is_binary && (!isRichVisual || effectiveMode === "lines") && (
            <>
              {effectiveMode === "lines" && (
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
                  <span className="ade-preview-btn-label">{rangeBadge ? `引用 ${rangeBadge}` : "引用代码"}</span>
                </button>
              )}
              <MorphActionButton
                status={copied ? "done" : "idle"}
                idleLabel="复制"
                doneLabel="已复制"
                idleIcon={<Copy size={11} />}
                className="btn btn-xs btn-ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(isMarkdown ? draftContent : data.content);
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
          {isMarkdown ? (
            <FileText size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          ) : isImage ? (
            <FileImage size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          ) : isHtml ? (
            <Globe size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          ) : isVideo || isAudio ? (
            <Film size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          ) : (
            <FileCode2 size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
          )}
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
          <span className="ade-diff-annotate-tip">
            {isImage && effectiveMode !== "lines"
              ? pick("点击图片可灯箱放大缩放", "Click image to zoom in lightbox")
              : isHtml && effectiveMode !== "lines"
                ? pick("安全沙箱交互预览 · 可切源码或外部浏览器打开", "Sandboxed live preview · switch to source or open externally")
                : isVideo || isAudio
                  ? pick("原生流式媒体播放", "Native media playback")
                  : isPdf
                    ? pick("原生 PDF 预览", "Native PDF preview")
                    : isMarkdown && effectiveMode !== "lines"
                      ? canEditMd
                        ? pick("Markdown 实时渲染 · 支持 Ctrl+S 保存", "Live Markdown · Ctrl+S to save")
                        : data?.read_only
                          ? pick("只读预览（外部或 Agent 产物）", "Read-only preview (external/agent artifact)")
                          : pick("文件已截断 · 仅限只读预览", "Truncated · read-only preview")
                      : pick("点击行号选行 · Shift 多行", "Click line numbers · Shift for range")}
          </span>
        </div>
      </div>

      {data?.is_truncated && (!isHtml || effectiveMode === "lines") && (
        <div className="ade-code-preview-notice">
          <AlertTriangle size={12} style={{ color: "var(--amber)", flexShrink: 0 }} />
          <span>文件超过 256 KB，当前仅展示前段内容以保持流畅（已禁用保存以防截断覆写）。</span>
        </div>
      )}

      <div ref={bodyRef} className={`ade-code-preview-body ade-md-pane-host ${(isHtml || isPdf) && effectiveMode !== "lines" ? "is-frame-host" : ""}`}>
        {loading ? (
          <div className="ade-diff-placeholder">
            <RefreshCw size={16} className="spin" style={{ color: "var(--accent)" }} />
            <span>正在加载{isMarkdown ? " Markdown 预览" : isImage ? "图片预览" : isHtml ? "网页预览" : "文件预览"}…</span>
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
        ) : isImage && assetUrl && effectiveMode !== "lines" ? (
          <div className="ade-media-preview-stage" data-testid="image-inline-preview">
            <img
              src={assetUrl}
              alt={fileName}
              className="ade-media-preview-img"
              onClick={() =>
                useWindowStore.getState().openImageLightbox([
                  {
                    id: displayPath,
                    src: assetUrl,
                    title: fileName,
                    filePath: displayPath,
                    mimeType: data?.mime_type,
                  },
                ])
              }
            />
            <div className="ade-media-preview-caption mono">
              <span>{fileName}</span>
              {data && (
                <span>
                  {data.size_bytes >= 1024 * 1024
                    ? `${(data.size_bytes / (1024 * 1024)).toFixed(2)} MB`
                    : `${(data.size_bytes / 1024).toFixed(1)} KB`}
                </span>
              )}
            </div>
          </div>
        ) : isHtml && assetUrl && effectiveMode !== "lines" ? (
          <iframe
            key={assetUrl}
            src={assetUrl}
            title={fileName}
            className="ade-html-preview-frame"
            data-testid="html-inline-preview"
            sandbox="allow-scripts allow-forms allow-modals allow-popups"
          />
        ) : isPdf && assetUrl ? (
          <iframe
            key={assetUrl}
            src={assetUrl}
            title={fileName}
            className="ade-html-preview-frame"
            data-testid="pdf-inline-preview"
          />
        ) : isVideo && assetUrl ? (
          <div className="ade-media-preview-stage" data-testid="video-inline-preview">
            <video src={assetUrl} controls playsInline className="ade-media-preview-video" />
            <div className="ade-media-preview-caption mono">
              <span>{fileName}</span>
              {data && <span>{(data.size_bytes / (1024 * 1024)).toFixed(2)} MB</span>}
            </div>
          </div>
        ) : isAudio && assetUrl ? (
          <div className="ade-media-preview-stage" data-testid="audio-inline-preview">
            <audio src={assetUrl} controls className="ade-media-preview-audio" />
            <div className="ade-media-preview-caption mono">
              <span>{fileName}</span>
            </div>
          </div>
        ) : data?.is_binary ? (
          <div className="ade-diff-placeholder">
            <AlertTriangle size={18} style={{ color: "var(--amber)" }} />
            <div style={{ fontWeight: 600, color: "var(--text)" }}>
              {pick("该二进制格式暂不支持直接内联渲染", "This binary format cannot be rendered inline")}
            </div>
            <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {fileName} ·{" "}
              {data.size_bytes >= 1024 * 1024
                ? `${(data.size_bytes / (1024 * 1024)).toFixed(2)} MB`
                : `${(data.size_bytes / 1024).toFixed(1)} KB`}
            </div>
            <button type="button" className="btn btn-xs btn-secondary" onClick={() => void handleReveal()}>
              <FolderOpen size={12} />
              <span>{pick("在资源管理器中定位", "Reveal in Explorer")}</span>
            </button>
          </div>
        ) : effectiveMode === "preview" ? (
          <div className="ade-md-render-view" data-testid="md-rendered-preview">
            <article className="ade-md-split-article">
              <div className="ade-msg-ai-body">
                <AgentMarkdown content={draftContent} />
              </div>
            </article>
          </div>
        ) : effectiveMode === "edit" ? (
          <textarea
            className="ade-md-editor-textarea mono"
            data-testid="md-editor-textarea"
            aria-label={`编辑 ${fileName}`}
            spellCheck={false}
            value={draftContent}
            onChange={(e) => setDraftContent(e.target.value)}
            onKeyDown={handleEditorKeyDown}
          />
        ) : effectiveMode === "split" ? (
          <div className="ade-md-editor-split">
            <textarea
              className="ade-md-editor-textarea mono"
              data-testid="md-editor-textarea"
              aria-label={`编辑 ${fileName}`}
              spellCheck={false}
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              onKeyDown={handleEditorKeyDown}
            />
            <div className="ade-md-render-view is-split-pane" data-testid="md-rendered-preview">
              <article className="ade-md-split-article">
                <div className="ade-msg-ai-body">
                  <AgentMarkdown content={draftContent} />
                </div>
              </article>
            </div>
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
