import React, { useEffect, useMemo, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  RotateCcw,
  Search,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api } from "../api/client";
import { AgentMarkdown } from "./AgentMarkdown";
import { useRunStore } from "../stores/runStore";
import { useWindowStore } from "../stores/windowStore";

export type ArtifactKind = "svg" | "csv" | "json" | "markdown" | "html" | "image" | "video" | "code";

export interface ArtifactPayload {
  id?: string;
  title: string;
  kind: ArtifactKind;
  content: string;
  language?: string;
  filePath?: string;
  mimeType?: string;
  externalUrl?: string;
}

export function detectArtifactKind(title: string, content: string, language?: string): ArtifactKind {
  const low = (title || "").toLowerCase();
  const lang = (language || "").toLowerCase();
  const trimmed = (content || "").trim();
  if (low.endsWith(".svg") || lang === "svg" || trimmed.startsWith("<svg") || trimmed.includes("<svg ")) {
    return "svg";
  }
  if (low.endsWith(".html") || low.endsWith(".htm") || lang === "html" || trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
    return "html";
  }
  if (low.endsWith(".csv") || low.endsWith(".tsv") || lang === "csv" || lang === "tsv") {
    return "csv";
  }
  if (low.endsWith(".json") || lang === "json") {
    return "json";
  }
  if (low.endsWith(".md") || low.endsWith(".markdown") || lang === "md" || lang === "markdown") {
    return "markdown";
  }
  if (/\.(mp4|webm|mov)$/i.test(low) || lang === "video") {
    return "video";
  }
  if (/\.(png|jpe?g|webp|gif)$/i.test(low) || trimmed.startsWith("data:image/")) {
    return "image";
  }
  return "code";
}

function parseCsvRows(raw: string): string[][] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return [];
  const delim = lines[0].includes("\t") && !lines[0].includes(",") ? "\t" : ",";
  return lines.slice(0, 200).map((line) => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delim && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  });
}

export function extractInlineArtifacts(markdown: string): ArtifactPayload[] {
  if (!markdown) return [];
  const found: ArtifactPayload[] = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = fenceRe.exec(markdown)) !== null) {
    const lang = (match[1] || "").toLowerCase();
    const body = (match[2] || "").trim();
    if (!body || body.length < 24) continue;
    const isSvg = lang === "svg" || body.startsWith("<svg");
    const isHtml = lang === "html" && (body.includes("<body") || body.includes("<div") || body.includes("<table") || body.length > 140);
    const isCsv = (lang === "csv" || lang === "tsv") && body.split(/\r?\n/).length >= 2;
    const isLargeJson = lang === "json" && body.length > 120;
    if (isSvg || isHtml || isCsv || isLargeJson) {
      idx += 1;
      const kind: ArtifactKind = isSvg ? "svg" : isHtml ? "html" : isCsv ? "csv" : "json";
      const labelMap: Record<ArtifactKind, string> = {
        svg: `SVG 矢量图 #${idx}`,
        html: `HTML 交互预览 #${idx}`,
        csv: `表格数据预览 #${idx}`,
        json: `结构化 JSON #${idx}`,
        markdown: `文档预览 #${idx}`,
        image: `图像预览 #${idx}`,
        video: `视频预览 #${idx}`,
        code: `代码片段 #${idx}`,
      };
      found.push({
        id: `inline-${kind}-${idx}`,
        title: labelMap[kind],
        kind,
        content: body,
        language: lang || kind,
      });
    }
  }
  return found;
}

export const ArtifactKindIcon: React.FC<{ kind: ArtifactKind; size?: number }> = ({ kind, size = 14 }) => {
  switch (kind) {
    case "svg":
      return <Sparkles size={size} style={{ color: "var(--violet)" }} />;
    case "csv":
      return <FileSpreadsheet size={size} style={{ color: "var(--emerald)" }} />;
    case "html":
      return <Eye size={size} style={{ color: "var(--accent)" }} />;
    case "image":
      return <ImageIcon size={size} style={{ color: "var(--cyan)" }} />;
    case "video":
      return <Film size={size} style={{ color: "var(--violet)" }} />;
    case "markdown":
      return <FileText size={size} style={{ color: "var(--accent)" }} />;
    default:
      return <FileCode2 size={size} style={{ color: "var(--amber)" }} />;
  }
};

export const ArtifactPreviewPane: React.FC<{
  artifact: ArtifactPayload;
  compact?: boolean;
  onExpandWindow?: () => void;
}> = ({ artifact, compact = false, onExpandWindow }) => {
  const [zoom, setZoom] = useState(1);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [csvQuery, setCsvQuery] = useState("");
  const [checkerBg, setCheckerBg] = useState(true);
  const showToast = useRunStore((s) => s.showToast);

  const kind = artifact.kind || detectArtifactKind(artifact.title, artifact.content, artifact.language);
  const zoomable = kind === "svg" || kind === "image" || kind === "html";

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "ade:copy" && typeof event.data?.text === "string") {
        void navigator.clipboard?.writeText(event.data.text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const csvRows = useMemo(() => (kind === "csv" ? parseCsvRows(artifact.content) : []), [kind, artifact.content]);
  const filteredCsvBody = useMemo(() => {
    if (csvRows.length <= 1) return [];
    const body = csvRows.slice(1);
    const q = csvQuery.trim().toLowerCase();
    if (!q) return body;
    return body.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)));
  }, [csvRows, csvQuery]);

  const formattedJson = useMemo(() => {
    if (kind !== "json") return artifact.content;
    try {
      return JSON.stringify(JSON.parse(artifact.content), null, 2);
    } catch {
      return artifact.content;
    }
  }, [kind, artifact.content]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(artifact.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const handleDownload = () => {
    const extMap: Record<ArtifactKind, string> = {
      svg: "svg",
      csv: "csv",
      json: "json",
      markdown: "md",
      html: "html",
      image: "png",
      video: "mp4",
      code: artifact.language || "txt",
    };
    const filename = artifact.title.includes(".") ? artifact.title : `${artifact.title}.${extMap[kind]}`;
    if (kind === "video") {
      const a = document.createElement("a");
      a.href = artifact.externalUrl || artifact.content;
      a.download = filename;
      a.click();
      return;
    }
    if (kind === "image" && artifact.content.startsWith("data:")) {
      const a = document.createElement("a");
      a.href = artifact.content;
      a.download = filename;
      a.click();
      return;
    }
    if (kind === "image" && artifact.externalUrl) {
      const a = document.createElement("a");
      a.href = artifact.externalUrl;
      a.download = filename;
      a.click();
      return;
    }
    const mimeMap: Record<ArtifactKind, string> = {
      svg: "image/svg+xml;charset=utf-8",
      csv: "text/csv;charset=utf-8",
      json: "application/json;charset=utf-8",
      markdown: "text/markdown;charset=utf-8",
      html: "text/html;charset=utf-8",
      image: "application/octet-stream",
      video: "video/mp4",
      code: "text/plain;charset=utf-8",
    };
    const blob = new Blob([artifact.content], { type: mimeMap[kind] || "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className={`ade-artifact-pane ${compact ? "compact" : ""}`}>
      <div className="ade-artifact-toolbar">
        <div className="ade-artifact-title">
          <ArtifactKindIcon kind={kind} size={13} />
          <span className="truncate">{artifact.title}</span>
          <span className="badge mono" style={{ fontSize: 10 }}>{kind.toUpperCase()}</span>
        </div>

        <div className="ade-artifact-actions">
          {zoomable && !showSource && (
            <div className="ade-zoom-group">
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="缩小"
                onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.15).toFixed(2))))}
              >
                <ZoomOut size={12} />
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost mono"
                title="重置 100%"
                onClick={() => setZoom(1)}
                style={{ minWidth: 44 }}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title="放大"
                onClick={() => setZoom((z) => Math.min(3, Number((z + 0.15).toFixed(2))))}
              >
                <ZoomIn size={12} />
              </button>
              {kind === "svg" && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title="切换透明网格底板"
                  onClick={() => setCheckerBg((v) => !v)}
                >
                  <RotateCcw size={11} />
                </button>
              )}
            </div>
          )}

          {kind !== "code" && kind !== "image" && kind !== "video" && (
            <button
              type="button"
              className={`btn btn-xs ${showSource ? "btn-tinted" : "btn-ghost"}`}
              title={showSource ? "切回可视化预览" : "查看源码"}
              onClick={() => setShowSource((v) => !v)}
            >
              {showSource ? <Eye size={12} /> : <Code2 size={12} />}
              <span>{showSource ? "预览" : "源码"}</span>
            </button>
          )}

          <button type="button" className="btn btn-xs btn-ghost" title="复制内容" onClick={handleCopy}>
            {copied ? <Check size={12} style={{ color: "var(--emerald)" }} /> : <Copy size={12} />}
          </button>

          <button type="button" className="btn btn-xs btn-ghost" title="导出文件" onClick={handleDownload}>
            <Download size={12} />
          </button>

          {artifact.filePath && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              title={`在文件夹中显示 ${artifact.title}`}
              aria-label={`在文件夹中显示 ${artifact.title}`}
              onClick={() => {
                void api
                  .revealLocalPath(artifact.filePath!)
                  .then(() => showToast(`已在文件夹中显示：${artifact.title}`, "ok"))
                  .catch((err: any) => showToast(err?.message || "无法打开所在文件夹", "error"));
              }}
            >
              <FolderOpen size={12} />
            </button>
          )}

          {artifact.externalUrl && (
            <a
              href={artifact.externalUrl}
              target="_blank"
              rel="noreferrer"
              className="btn btn-xs btn-ghost"
              title="在浏览器中打开"
              style={{ textDecoration: "none" }}
            >
              <ExternalLink size={12} />
            </a>
          )}

          {onExpandWindow && (
            <button type="button" className="btn btn-xs btn-ghost" title="在独立浮动窗口中展开缩放" onClick={onExpandWindow}>
              <Maximize2 size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="ade-artifact-body">
        {showSource ? (
          <pre className="ade-artifact-code mono">{kind === "json" ? formattedJson : artifact.content}</pre>
        ) : kind === "svg" ? (
          <div className={`ade-artifact-stage ${checkerBg ? "checker" : ""}`}>
            <div
              className="ade-artifact-zoom-box"
              style={{ transform: `scale(${zoom})`, transformOrigin: "top left" }}
              dangerouslySetInnerHTML={{ __html: artifact.content }}
            />
          </div>
        ) : kind === "image" ? (
          <div className="ade-artifact-stage image-stage">
            <img
              src={artifact.content}
              alt={artifact.title}
              title="点击全屏预览"
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: "center center",
                maxWidth: "100%",
                maxHeight: "100%",
                borderRadius: 8,
                cursor: "zoom-in",
              }}
              onClick={() =>
                useWindowStore.getState().openImageLightbox([
                  {
                    id: artifact.id,
                    src: artifact.content,
                    title: artifact.title,
                    filePath: artifact.filePath,
                    mimeType: artifact.mimeType,
                    externalUrl: artifact.externalUrl,
                  },
                ])
              }
            />
          </div>
        ) : kind === "video" ? (
          <div
            className="ade-artifact-stage"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "#0b0f17",
            }}
          >
            <video
              controls
              playsInline
              preload="metadata"
              src={artifact.externalUrl || artifact.content}
              style={{ maxWidth: "100%", maxHeight: "100%", borderRadius: 8, background: "#000" }}
            />
          </div>
        ) : kind === "html" ? (
          <div className="ade-artifact-iframe-wrap">
            <iframe
              title={artifact.title}
              sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
              srcDoc={artifact.content}
              style={{
                width: `${100 / zoom}%`,
                height: `${100 / zoom}%`,
                transform: `scale(${zoom})`,
                transformOrigin: "top left",
                border: "none",
                background: "#ffffff",
              }}
            />
          </div>
        ) : kind === "csv" && csvRows.length > 0 ? (
          <div className="ade-csv-wrap">
            <div className="ade-csv-bar">
              <div className="ade-csv-search">
                <Search size={12} />
                <input
                  value={csvQuery}
                  onChange={(e) => setCsvQuery(e.target.value)}
                  placeholder="筛选行内容..."
                />
              </div>
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {filteredCsvBody.length} / {Math.max(0, csvRows.length - 1)} 行 · {csvRows[0].length} 列
              </span>
            </div>
            <div className="ade-csv-table-scroll">
              <table className="ade-csv-table mono">
                <thead>
                  <tr>
                    {csvRows[0].map((col, idx) => (
                      <th key={idx}>{col || `Col ${idx + 1}`}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredCsvBody.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {csvRows[0].map((_, cIdx) => (
                        <td key={cIdx}>{row[cIdx] ?? ""}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : kind === "markdown" ? (
          <div style={{ padding: 14, overflow: "auto", height: "100%" }}>
            <AgentMarkdown content={artifact.content} />
          </div>
        ) : (
          <pre className="ade-artifact-code mono">{kind === "json" ? formattedJson : artifact.content}</pre>
        )}
      </div>
    </div>
  );
};
