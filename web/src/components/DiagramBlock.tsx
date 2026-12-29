import React, { useEffect, useId, useMemo, useState } from "react";
import { Code2, Copy, Eye, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { buildAsciiDiagramModel } from "../utils/asciiDiagram";
import { MorphActionButton } from "./MorphActionButton";
import { useI18n } from "../i18n";

function useHostTheme(): "dark" | "light" {
  const read = () =>
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-theme") === "dark"
      ? "dark"
      : "light";
  const [theme, setTheme] = useState<"dark" | "light">(read);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => setTheme(read()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  return theme;
}

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "marker",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "pattern",
  "title",
  "desc",
  "use",
]);

const ALLOWED_SVG_ATTRS = new Set([
  "id",
  "viewbox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "transform",
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "letter-spacing",
  "dx",
  "dy",
  "marker-start",
  "marker-mid",
  "marker-end",
  "markerwidth",
  "markerheight",
  "refx",
  "refy",
  "orient",
  "clip-path",
  "mask",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "preserveaspectratio",
  "xmlns",
  "href",
  "xlink:href",
]);

function sanitizeSvgMarkup(raw: string): string | null {
  if (typeof DOMParser === "undefined") return null;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(raw.trim(), "image/svg+xml");
    if (doc.querySelector("parsererror")) return null;
    const root = doc.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg") return null;

    const cleanNode = (node: Element) => {
      const tag = node.tagName.toLowerCase();
      if (!ALLOWED_SVG_TAGS.has(tag)) {
        node.remove();
        return;
      }
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name.startsWith("on") || !ALLOWED_SVG_ATTRS.has(name)) {
          node.removeAttribute(attr.name);
          continue;
        }
        if (
          (name === "href" || name === "xlink:href") &&
          !val.startsWith("#")
        ) {
          node.removeAttribute(attr.name);
          continue;
        }
        if (/url\s*\(\s*['"]?(?!#)/i.test(val) || /javascript:/i.test(val)) {
          node.removeAttribute(attr.name);
        }
      }
      for (const child of Array.from(node.children)) {
        cleanNode(child);
      }
    };

    cleanNode(root);
    return new XMLSerializer().serializeToString(root);
  } catch {
    return null;
  }
}

function normalizeMermaidSvgSizing(rawSvg: string): string {
  const vbMatch = rawSvg.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  if (!vbMatch) return rawSvg;
  const vbW = Number.parseFloat(vbMatch[1]);
  const vbH = Number.parseFloat(vbMatch[2]);
  if (!Number.isFinite(vbW) || !Number.isFinite(vbH) || vbW <= 0 || vbH <= 0) return rawSvg;

  const naturalW = Math.round(vbW);
  const minReadableW = Math.round(Math.min(vbW, Math.max(vbW * 0.65, Math.min(vbW, 420)), 720));
  return rawSvg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let existingStyle = "";
    const styleMatch = attrs.match(/\sstyle\s*=\s*"([^"]*)"/i) || attrs.match(/\sstyle\s*=\s*'([^']*)'/i);
    if (styleMatch) {
      existingStyle = styleMatch[1]
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part && !/^(max-width|min-width|width|height)\s*:/i.test(part))
        .join(";");
    }
    const cleaned = attrs
      .replace(/\sstyle\s*=\s*"[^"]*"/gi, "")
      .replace(/\sstyle\s*=\s*'[^']*'/gi, "")
      .replace(/\swidth\s*=\s*["'][^"']*["']/gi, "")
      .replace(/\sheight\s*=\s*["'][^"']*["']/gi, "");
    const sizing = `width:${naturalW}px;max-width:100%;min-width:${minReadableW}px;height:auto;`;
    const mergedStyle = existingStyle ? `${existingStyle};${sizing}` : sizing;
    return `<svg${cleaned} style="${mergedStyle}">`;
  });
}

let mermaidLoaderPromise: Promise<typeof import("mermaid")["default"]> | null = null;
function loadMermaid() {
  if (!mermaidLoaderPromise) {
    mermaidLoaderPromise = import("mermaid").then((m) => m.default);
  }
  return mermaidLoaderPromise;
}

const DiagramCardShell: React.FC<{
  badge: string;
  code: string;
  testId: string;
  showSource: boolean;
  onToggleSource: () => void;
  zoom: number;
  onZoomChange: (next: number) => void;
  children: React.ReactNode;
}> = ({ badge, code, testId, showSource, onToggleSource, zoom, onZoomChange, children }) => {
  const { pick } = useI18n();
  const [copied, setCopied] = useState(false);

  return (
    <div className="md-diagram-card" data-testid={testId}>
      <div className="md-diagram-head">
        <span className="md-diagram-badge mono">{badge}</span>
        <div className="md-diagram-actions">
          {!showSource && (
            <div className="md-diagram-zoom">
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title={pick("缩小", "Zoom out")}
                aria-label={pick("缩小图形", "Zoom out diagram")}
                onClick={() => onZoomChange(Math.max(0.5, Number((zoom - 0.15).toFixed(2))))}
              >
                <ZoomOut size={11} />
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost mono"
                title={pick("重置缩放", "Reset zoom")}
                onClick={() => onZoomChange(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                title={pick("放大", "Zoom in")}
                aria-label={pick("放大图形", "Zoom in diagram")}
                onClick={() => onZoomChange(Math.min(2.2, Number((zoom + 0.15).toFixed(2))))}
              >
                <ZoomIn size={11} />
              </button>
              {zoom !== 1 && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  title={pick("复位", "Reset")}
                  aria-label={pick("复位缩放", "Reset zoom")}
                  onClick={() => onZoomChange(1)}
                >
                  <RotateCcw size={10.5} />
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={onToggleSource}
          >
            {showSource ? <Eye size={11} /> : <Code2 size={11} />}
            <span>{showSource ? pick("图形", "Diagram") : pick("源码", "Source")}</span>
          </button>
          <MorphActionButton
            status={copied ? "done" : "idle"}
            idleLabel={pick("复制", "Copy")}
            doneLabel={pick("已复制", "Copied")}
            idleIcon={<Copy size={11} />}
            className="btn btn-xs btn-ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(code);
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            }}
          />
        </div>
      </div>
      {showSource ? (
        <pre className="md-diagram-source mono">{code}</pre>
      ) : (
        <div className="md-diagram-stage" role="region" tabIndex={0}>
          <div
            className="md-diagram-zoom-inner"
            style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: "top left" } : undefined}
          >
            {children}
          </div>
        </div>
      )}
    </div>
  );
};

export const MermaidDiagramBlock: React.FC<{ code: string; open?: boolean }> = React.memo(
  ({ code, open = false }) => {
    const reactId = useId().replace(/[:]/g, "_");
    const theme = useHostTheme();
    const [showSource, setShowSource] = useState(false);
    const [zoom, setZoom] = useState(1);
    const [svg, setSvg] = useState<string>("");
    const [errorMsg, setErrorMsg] = useState<string>("");

    useEffect(() => {
      if (open || !code.trim()) return;
      let cancelled = false;
      const timer = window.setTimeout(async () => {
        try {
          const mermaid = await loadMermaid();
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: theme === "dark" ? "dark" : "neutral",
            fontFamily: "var(--font-sans)",
            themeVariables: {
              fontSize: "14px",
            },
            flowchart: {
              useMaxWidth: false,
              padding: 14,
              nodeSpacing: 34,
              rankSpacing: 44,
            },
            sequence: {
              useMaxWidth: false,
            },
          });
          const renderId = `wf_mmd_${reactId}_${theme}`;
          const { svg: rendered } = await mermaid.render(renderId, code.trim());
          if (!cancelled) {
            setSvg(normalizeMermaidSvgSizing(rendered));
            setErrorMsg("");
          }
        } catch (err: any) {
          if (!cancelled) {
            setSvg("");
            setErrorMsg(err?.message || "Mermaid 语法暂无法解析");
          }
        }
      }, 60);

      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [code, open, theme, reactId]);

    if (open) {
      return (
        <div className="md-diagram-card" data-testid="md-diagram-mermaid">
          <div className="md-diagram-head">
            <span className="md-diagram-badge mono">mermaid · 生成中</span>
          </div>
          <pre className="md-diagram-source mono">{code}</pre>
        </div>
      );
    }

    if (errorMsg && !svg) {
      return (
        <div className="md-diagram-card" data-testid="md-diagram-mermaid">
          <div className="md-diagram-head">
            <span className="md-diagram-badge mono">mermaid · 源码回退</span>
          </div>
          <div className="md-diagram-err">{errorMsg}</div>
          <pre className="md-diagram-source mono">{code}</pre>
        </div>
      );
    }

    return (
      <DiagramCardShell
        badge="mermaid"
        code={code}
        testId="md-diagram-mermaid"
        showSource={showSource}
        onToggleSource={() => setShowSource((v) => !v)}
        zoom={zoom}
        onZoomChange={setZoom}
      >
        {svg ? (
          <div
            className="md-diagram-svg"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : (
          <div className="md-diagram-loading">正在渲染图形…</div>
        )}
      </DiagramCardShell>
    );
  }
);

export const SanitizedSvgDiagramBlock: React.FC<{ code: string }> = React.memo(({ code }) => {
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const safeSvg = useMemo(() => sanitizeSvgMarkup(code), [code]);

  if (!safeSvg) {
    return (
      <div className="md-diagram-card" data-testid="md-diagram-svg">
        <div className="md-diagram-head">
          <span className="md-diagram-badge mono">svg · 源码回退</span>
        </div>
        <pre className="md-diagram-source mono">{code}</pre>
      </div>
    );
  }

  return (
    <DiagramCardShell
      badge="svg"
      code={code}
      testId="md-diagram-svg"
      showSource={showSource}
      onToggleSource={() => setShowSource((v) => !v)}
      zoom={zoom}
      onZoomChange={setZoom}
    >
      <div
        className="md-diagram-svg"
        dangerouslySetInnerHTML={{ __html: safeSvg }}
      />
    </DiagramCardShell>
  );
});

export const AsciiDiagramBlock: React.FC<{ code: string; lang: string }> = React.memo(
  ({ code, lang }) => {
    const [showSource, setShowSource] = useState(false);
    const [zoom, setZoom] = useState(1);
    const model = useMemo(() => buildAsciiDiagramModel(code), [code]);
    const badge = lang ? `${lang} · 矢量对齐` : "接线/框图 · 矢量对齐";

    return (
      <DiagramCardShell
        badge={badge}
        code={code}
        testId="md-diagram-ascii"
        showSource={showSource}
        onToggleSource={() => setShowSource((v) => !v)}
        zoom={zoom}
        onZoomChange={setZoom}
      >
        <svg
          className="md-ascii-svg"
          viewBox={`0 0 ${model.width} ${model.height}`}
          width={model.width}
          height={model.height}
          role="img"
          aria-label="结构示意图"
        >
          {model.lines.map((ln, idx) => (
            <line
              key={`ln-${idx}`}
              className="md-ascii-wire"
              x1={ln.x1}
              y1={ln.y1}
              x2={ln.x2}
              y2={ln.y2}
            />
          ))}
          {model.boxes.map((box) => (
            <g key={box.id}>
              <rect
                className="md-ascii-box"
                x={box.x}
                y={box.y}
                width={box.width}
                height={box.height}
                rx={6}
                ry={6}
              />
              {box.lines.map((line, li) => (
                <text
                  key={`bl-${box.id}-${li}`}
                  className="md-ascii-box-text"
                  x={line.x}
                  y={line.y}
                  textAnchor={line.anchor}
                >
                  {line.text}
                </text>
              ))}
            </g>
          ))}
          {model.arrows.map((ar, idx) => (
            <polygon key={`ar-${idx}`} className="md-ascii-arrow" points={ar.points} />
          ))}
          {model.labels.map((lb, idx) => (
            <text
              key={`lb-${idx}`}
              className="md-ascii-label"
              x={lb.x}
              y={lb.y}
              textAnchor="start"
            >
              {lb.text}
            </text>
          ))}
        </svg>
      </DiagramCardShell>
    );
  }
);
