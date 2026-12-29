import React, { useState } from "react";
import {
  Copy,
  ExternalLink,
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Globe,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { openUrlInBuiltinBrowser, openUrlInExternalBrowser } from "../utils/browserNav";
import { setFileRefDragData } from "../utils/droppedFileRefs";
import { parseWebAddressCandidate, splitInlineTextLinks } from "../utils/webLinks";
import {
  matchDisplayMathBlock,
  parseInlineMathSpan,
  splitMarkdownFences,
} from "../utils/markdownStream";
import { isAsciiDiagram } from "../utils/asciiDiagram";
import {
  AsciiDiagramBlock,
  MermaidDiagramBlock,
  SanitizedSvgDiagramBlock,
} from "./DiagramBlock";
import { BlockMathFormula, InlineMathFormula } from "./MathFormula";
import { MorphActionButton } from "./MorphActionButton";
import { useI18n } from "../i18n";

interface ParsedFileHref {
  localPath: string;
  displayPath: string;
  lineTag: string;
  ext: string;
  isDir: boolean;
}

function parseFileHref(rawHref: string): ParsedFileHref {
  const hashIdx = rawHref.indexOf("#");
  const baseHref = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref;
  const rawHash = hashIdx >= 0 ? rawHref.slice(hashIdx + 1) : "";
  const lineMatch = rawHash.match(/^(L\d+(?:-L?\d+)?)$/i);
  const lineTag = lineMatch ? lineMatch[1] : "";

  let pathPart = baseHref.replace(/^file:\/\//i, "");
  try {
    pathPart = decodeURIComponent(pathPart);
  } catch {
    // Keep raw path if malformed escape sequence
  }
  if (/^\/[A-Za-z]:\//.test(pathPart)) {
    pathPart = pathPart.slice(1);
  }
  const isDir = pathPart.endsWith("/") || pathPart.endsWith("\\");
  const cleanName = pathPart.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
  const dotIdx = cleanName.lastIndexOf(".");
  const ext = dotIdx > 0 ? cleanName.slice(dotIdx + 1).toLowerCase() : "";
  const displayPath = /^[A-Za-z]:\//.test(pathPart) ? pathPart.replace(/\//g, "\\") : pathPart;

  return {
    localPath: pathPart,
    displayPath,
    lineTag,
    ext,
    isDir,
  };
}

function renderFileLinkIcon(ext: string, isDir: boolean): React.ReactNode {
  if (isDir) return <FolderOpen size={13.5} className="md-file-icon" aria-hidden="true" />;
  if (["xlsx", "xls", "csv", "tsv"].includes(ext)) {
    return <FileSpreadsheet size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"].includes(ext)) {
    return <FileArchive size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "svg"].includes(ext)) {
    return <FileImage size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (["mp4", "m4v", "webm", "mov", "mp3", "wav", "ogg"].includes(ext)) {
    return <Film size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (["html", "htm"].includes(ext)) {
    return <Globe size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (["json", "jsonl", "yaml", "yml", "toml", "xml", "svd"].includes(ext)) {
    return <FileJson size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (
    ["rs", "ts", "tsx", "js", "jsx", "py", "c", "h", "cpp", "hpp", "css", "html", "sh", "ps1", "sql"].includes(ext)
  ) {
    return <FileCode2 size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  if (["md", "txt", "log"].includes(ext)) {
    return <FileText size={13.5} className="md-file-icon" aria-hidden="true" />;
  }
  return <File size={13.5} className="md-file-icon" aria-hidden="true" />;
}

const BINARY_EXECUTABLE_EXTS = new Set(["exe", "msi", "dll", "sys", "bin", "iso", "dmg", "app"]);
const BARE_FILE_URI_RE = /(file:\/\/\/[^\s<>)"'`]+)/gi;

const FileLinkChip: React.FC<{ label: string; href: string }> = ({ label, href }) => {
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);
  const parsed = React.useMemo(() => parseFileHref(href), [href]);
  const cleanLabel = label.replace(/^`(.+)`$/, "$1").trim() || parsed.displayPath;

  const handleClick = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (e.shiftKey) {
      try {
        await navigator.clipboard?.writeText(parsed.displayPath);
        showToast(pick(`已复制路径：${cleanLabel}`, `Copied path: ${cleanLabel}`), "ok");
      } catch {
        showToast(pick("复制路径失败", "Failed to copy path"), "error");
      }
      return;
    }
    const isBinaryExec = BINARY_EXECUTABLE_EXTS.has(parsed.ext);
    if (!e.altKey && !parsed.isDir && !isBinaryExec) {
      const ev = new CustomEvent("wf:preview-local-file", {
        cancelable: true,
        detail: {
          href,
          path: parsed.localPath,
          displayPath: parsed.displayPath,
          label: cleanLabel,
          lineTag: parsed.lineTag,
        },
      });
      const notHandled = window.dispatchEvent(ev);
      if (!notHandled) {
        return;
      }
    }
    try {
      const activeCwd = (window as unknown as { __WF_ACTIVE_WORKSPACE_CWD__?: string })
        .__WF_ACTIVE_WORKSPACE_CWD__;
      const res = await api.revealLocalPath(href, activeCwd);
      showToast(
        isBinaryExec
          ? pick(
              `出于安全限制不直接运行可执行文件，已在资源管理器中定位：${cleanLabel}`,
              `Blocked direct execution for safety — revealed in Explorer: ${cleanLabel}`
            )
          : res.fallback_parent
            ? pick(`未找到原文件，已打开所在目录：${cleanLabel}`, `File not found — opened parent folder: ${cleanLabel}`)
            : pick(`已在资源管理器中定位：${cleanLabel}`, `Revealed in File Explorer: ${cleanLabel}`),
        isBinaryExec ? "info" : "ok"
      );
    } catch {
      try {
        await navigator.clipboard?.writeText(parsed.displayPath);
        showToast(pick(`无法定位文件，已复制路径：${cleanLabel}`, `Cannot reveal file — copied path: ${cleanLabel}`), "info");
      } catch {
        showToast(pick(`无法打开路径：${parsed.displayPath}`, `Unable to open path: ${parsed.displayPath}`), "error");
      }
    }
  };

  return (
    <button
      type="button"
      className="md-file-link"
      draggable
      onDragStart={(e) => {
        setFileRefDragData(
          e.dataTransfer,
          {
            path: parsed.localPath,
            label: cleanLabel,
            lineTag: parsed.lineTag || undefined,
          },
          href
        );
      }}
      title={`${parsed.displayPath}${parsed.lineTag ? ` (${parsed.lineTag})` : ""}\n${
        parsed.isDir
          ? pick(
              "点击在资源管理器中打开 · 拖拽至输入框引用 · Shift+点击复制路径",
              "Click to open in File Explorer · Drag to composer · Shift+Click to copy path"
            )
          : ["md", "mdx", "markdown"].includes(parsed.ext)
            ? pick(
                "点击在右侧渲染预览与编辑 Markdown · 拖拽至输入框引用 · Alt+点击定位 · Shift+点击复制路径",
                "Click to preview/edit Markdown · Drag to composer · Alt+Click to reveal · Shift+Click to copy path"
              )
            : ["html", "htm", "png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "pdf", "mp4", "webm", "mov", "mp3", "wav"].includes(parsed.ext)
              ? pick(
                  "点击在右侧直接内联预览 · 拖拽至输入框引用 · Alt+点击定位 · Shift+点击复制路径",
                  "Click to preview inline · Drag to composer · Alt+Click to reveal · Shift+Click to copy path"
                )
              : pick(
                  "点击在右侧内联预览代码 · 拖拽至输入框引用 · Alt+点击定位 · Shift+点击复制路径",
                  "Click to preview code · Drag to composer · Alt+Click to reveal · Shift+Click to copy path"
                )
      }`}
      onClick={(e) => void handleClick(e)}
    >
      {renderFileLinkIcon(parsed.ext, parsed.isDir)}
      <span className="md-file-label">{cleanLabel}</span>
      {parsed.lineTag && <span className="md-file-line mono">{parsed.lineTag}</span>}
    </button>
  );
};

const WebLinkInline: React.FC<{
  href: string;
  children: React.ReactNode;
  codeChip?: boolean;
  isBareUrl?: boolean;
}> = ({ href, children, codeChip = false, isBareUrl = false }) => {
  const { pick } = useI18n();
  const showToast = useRunStore((s) => s.showToast);

  const handlePrimaryClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (e.shiftKey) {
      void navigator.clipboard
        ?.writeText(href)
        .then(() => showToast(pick("已复制网址到剪贴板", "URL copied to clipboard"), "ok"))
        .catch(() => showToast(pick("复制网址失败", "Failed to copy URL"), "error"));
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) {
      void openUrlInExternalBrowser(href);
      return;
    }
    void openUrlInBuiltinBrowser(href);
  };

  return (
    <span className={`md-web-link-group ${codeChip ? "is-chip" : ""}`}>
      <a
        href={href}
        className={codeChip ? "md-addr-link mono" : `md-link ${isBareUrl ? "is-bare" : ""}`}
        title={`${href}\n${pick(
          "点击在内置浏览器中打开 · 点击右侧图标或 Alt+点击在外部浏览器打开 · Shift+点击复制",
          "Click to open in built-in browser · Alt+Click or icon for external browser · Shift+Click to copy"
        )}`}
        onClick={handlePrimaryClick}
      >
        {codeChip && <Globe size={11.5} className="md-addr-icon" aria-hidden="true" />}
        <span className="md-link-text">{children}</span>
      </a>
      <button
        type="button"
        className="md-link-ext-btn"
        data-testid="md-link-ext-btn"
        title={pick(`在外部浏览器中打开 ${href}`, `Open in external browser: ${href}`)}
        aria-label={pick(`在外部浏览器中打开 ${href}`, `Open in external browser: ${href}`)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void openUrlInExternalBrowser(href);
        }}
      >
        <ExternalLink size={11} aria-hidden="true" />
      </button>
    </span>
  );
};

function findClosingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    } else if (ch === "\n") {
      return -1;
    }
  }
  return -1;
}

function renderInline(text: string, depth = 0): React.ReactNode[] {
  if (!text || depth > 4) return [text];
  const out: React.ReactNode[] = [];
  let i = 0;
  let plain = "";
  let keySeq = 0;

  const flushPlain = () => {
    if (!plain) return;
    const segments = splitInlineTextLinks(plain);
    for (const seg of segments) {
      if (seg.type === "text") {
        if (/file:\/\/\//i.test(seg.text)) {
          let lastIdx = 0;
          BARE_FILE_URI_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = BARE_FILE_URI_RE.exec(seg.text)) !== null) {
            if (m.index > lastIdx) {
              out.push(
                <React.Fragment key={`t-${depth}-${keySeq++}`}>
                  {seg.text.slice(lastIdx, m.index)}
                </React.Fragment>
              );
            }
            const uri = m[1].replace(/[.,;!?]+$/, "");
            const trimmedLen = m[1].length - uri.length;
            const parsedUri = parseFileHref(uri);
            const shortName =
              parsedUri.displayPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ||
              parsedUri.displayPath;
            out.push(
              <FileLinkChip key={`bf-${depth}-${keySeq++}`} label={shortName} href={uri} />
            );
            lastIdx = m.index + m[1].length - trimmedLen;
          }
          if (lastIdx < seg.text.length) {
            out.push(
              <React.Fragment key={`t-${depth}-${keySeq++}`}>
                {seg.text.slice(lastIdx)}
              </React.Fragment>
            );
          }
        } else {
          out.push(<React.Fragment key={`t-${depth}-${keySeq++}`}>{seg.text}</React.Fragment>);
        }
      } else {
        out.push(
          <WebLinkInline
            key={`u-${depth}-${keySeq++}`}
            href={seg.target.url}
            codeChip={seg.target.kind === "address"}
            isBareUrl={seg.target.kind === "url"}
          >
            {seg.target.display}
          </WebLinkInline>
        );
      }
    }
    plain = "";
  };

  while (i < text.length) {
    const ch = text[i];

    // 1. Inline code `...` (clickable chip when content is a valid URL, host:port, or file:/// URI)
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flushPlain();
        const codeContent = text.slice(i + 1, end);
        const trimmedCode = codeContent.trim();
        if (/^file:\/\/\/\S+$/i.test(trimmedCode)) {
          const parsedUri = parseFileHref(trimmedCode);
          const shortName =
            parsedUri.displayPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ||
            parsedUri.displayPath;
          out.push(
            <FileLinkChip key={`cf-${depth}-${keySeq++}`} label={shortName} href={trimmedCode} />
          );
          i = end + 1;
          continue;
        }
        const webTarget = parseWebAddressCandidate(codeContent);
        if (webTarget) {
          out.push(
            <WebLinkInline
              key={`cu-${depth}-${keySeq++}`}
              href={webTarget.url}
              codeChip
            >
              {webTarget.display}
            </WebLinkInline>
          );
        } else {
          out.push(
            <code key={`c-${depth}-${keySeq++}`} className="md-inline-code mono">
              {codeContent}
            </code>
          );
        }
        i = end + 1;
        continue;
      }
    }

    // 1b. Escaped literal \$
    if (ch === "\\" && text[i + 1] === "$") {
      plain += "$";
      i += 2;
      continue;
    }

    // 1c. Inline math \(...\) or $...$
    if (ch === "$" || (ch === "\\" && text[i + 1] === "(")) {
      const mathHit = parseInlineMathSpan(text, i);
      if (mathHit) {
        flushPlain();
        out.push(
          <InlineMathFormula key={`m-${depth}-${keySeq++}`} tex={mathHit.tex} />
        );
        i = mathHit.endIdx;
        continue;
      }
    }

    // 2. Markdown link [label](url) — supports file:///, http(s)://, CJK paths, balanced parens
    if (ch === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const rawLabel = text.slice(i + 1, closeBracket);
          const rawHref = text.slice(closeBracket + 2, closeParen).trim();
          const lowHref = rawHref.toLowerCase();
          if (lowHref.startsWith("file://")) {
            flushPlain();
            out.push(
              <FileLinkChip key={`f-${depth}-${keySeq++}`} label={rawLabel} href={rawHref} />
            );
            i = closeParen + 1;
            continue;
          }
          if (lowHref.startsWith("https://") || lowHref.startsWith("http://")) {
            flushPlain();
            out.push(
              <WebLinkInline key={`a-${depth}-${keySeq++}`} href={rawHref}>
                {renderInline(rawLabel, depth + 1)}
              </WebLinkInline>
            );
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 3. Bold **...** (recursively parses inline code & links inside bold!)
    if (ch === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        flushPlain();
        out.push(
          <strong key={`b-${depth}-${keySeq++}`}>
            {renderInline(text.slice(i + 2, end), depth + 1)}
          </strong>
        );
        i = end + 2;
        continue;
      }
    }

    // 4. Strikethrough ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const end = text.indexOf("~~", i + 2);
      if (end > i + 2) {
        flushPlain();
        out.push(
          <del key={`d-${depth}-${keySeq++}`} className="md-del">
            {renderInline(text.slice(i + 2, end), depth + 1)}
          </del>
        );
        i = end + 2;
        continue;
      }
    }

    // 5. Italic *...* (only when tightly wrapped around non-space characters)
    if (ch === "*" && text[i + 1] !== "*" && text[i + 1] && !/\s/.test(text[i + 1])) {
      const end = text.indexOf("*", i + 1);
      if (end > i + 1 && !/\s/.test(text[end - 1]) && text[end + 1] !== "*") {
        flushPlain();
        out.push(
          <em key={`e-${depth}-${keySeq++}`}>
            {renderInline(text.slice(i + 1, end), depth + 1)}
          </em>
        );
        i = end + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return out;
}



function splitTableRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function tableAlign(cell: string): "left" | "center" | "right" | undefined {
  const t = cell.trim();
  const left = t.startsWith(":");
  const right = t.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return undefined;
}

const CODE_FOLD_THRESHOLD = 36;
const CODE_FOLD_PREVIEW = 24;

const PlainFencedCode: React.FC<{ lang: string; code: string }> = React.memo(({ lang, code }) => {
  const { pick } = useI18n();
  const [copied, setCopied] = useState(false);
  const lines = React.useMemo(() => code.split("\n"), [code]);
  const isLong = lines.length > CODE_FOLD_THRESHOLD;
  const [expanded, setExpanded] = useState(false);
  const displayed = isLong && !expanded ? lines.slice(0, CODE_FOLD_PREVIEW).join("\n") : code;

  return (
    <div className="code-block">
      <div className="code-block-head">
        <span className="mono">
          {lang || "text"}
          {isLong ? pick(` · ${lines.length} 行`, ` · ${lines.length} lines`) : ""}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {isLong && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setExpanded((e) => !e)}
            >
              {expanded
                ? pick("折叠代码", "Collapse")
                : pick(`展开全部 (${lines.length} 行)`, `Expand all (${lines.length} lines)`)}
            </button>
          )}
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
      <pre className="mono">{displayed}</pre>
      {isLong && !expanded && (
        <button
          type="button"
          className="code-fold-btn"
          onClick={() => setExpanded(true)}
        >
          {pick(
            `已折叠其余 ${lines.length - CODE_FOLD_PREVIEW} 行 · 点击展开`,
            `${lines.length - CODE_FOLD_PREVIEW} more lines hidden · Click to expand`
          )}
        </button>
      )}
    </div>
  );
});

const FencedCode: React.FC<{ lang: string; code: string; open?: boolean }> = React.memo(
  ({ lang, code, open = false }) => {
    const normLang = (lang || "").trim().toLowerCase();
    if (normLang === "mermaid") {
      return <MermaidDiagramBlock code={code} open={open} />;
    }
    if (normLang === "svg" && !open) {
      return <SanitizedSvgDiagramBlock code={code} />;
    }
    if (["math", "latex", "tex", "katex"].includes(normLang) && !open) {
      return <BlockMathFormula tex={code} showHeader label={normLang} />;
    }
    if (!open && isAsciiDiagram(normLang, code)) {
      return <AsciiDiagramBlock code={code} lang={normLang} />;
    }
    return <PlainFencedCode lang={lang} code={code} />;
  }
);

const AgentMarkdownInner: React.FC<{ content: string }> = ({ content }) => {
  if (!content) return null;
  const segments = splitMarkdownFences(content);

  return (
    <div className="md-root">
      {segments.map((segment, segIdx) => {
        if (segment.type === "code") {
          return (
            <FencedCode
              key={segIdx}
              lang={segment.lang}
              code={segment.code}
              open={segment.open}
            />
          );
        }

        const lines = segment.text.split("\n");
        const nodes: React.ReactNode[] = [];
        let listItems: React.ReactNode[] = [];
        let ordered = false;
        let tableSkipUntil = -1;

        const flushList = (keyPrefix: string) => {
          if (!listItems.length) return;
          nodes.push(
            ordered ? (
              <ol key={`${keyPrefix}-ol`} className="md-list">
                {listItems}
              </ol>
            ) : (
              <ul key={`${keyPrefix}-ul`} className="md-list">
                {listItems}
              </ul>
            )
          );
          listItems = [];
        };

        lines.forEach((rawLine, lineIdx) => {
          if (lineIdx <= tableSkipUntil) return;
          const line = rawLine.trimEnd();
          const trimmed = line.trim();
          const key = `${segIdx}-${lineIdx}`;

          if (!trimmed) {
            flushList(key);
            return;
          }

          // Horizontal rule: ---, ***, ___
          if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) {
            flushList(key);
            nodes.push(<div key={key} className="md-hr" role="separator" />);
            return;
          }

          // Display math block: $$...$$ or \[...\]
          if (trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
            const mathBlock = matchDisplayMathBlock(lines, lineIdx);
            if (mathBlock) {
              flushList(key);
              tableSkipUntil = mathBlock.endLineIdx;
              nodes.push(<BlockMathFormula key={key} tex={mathBlock.tex} />);
              return;
            }
          }

          // GFM pipe table: header row + delimiter row (|---|---|) + body rows.
          if (
            trimmed.includes("|") &&
            lineIdx + 1 < lines.length &&
            isTableSeparator(lines[lineIdx + 1])
          ) {
            flushList(key);
            const headerCells = splitTableRow(trimmed);
            const aligns = splitTableRow(lines[lineIdx + 1]).map(tableAlign);
            const bodyRows: string[][] = [];
            let j = lineIdx + 2;
            while (j < lines.length) {
              const rowLine = lines[j].trim();
              if (!rowLine || !rowLine.includes("|")) break;
              bodyRows.push(splitTableRow(rowLine));
              j += 1;
            }
            tableSkipUntil = j - 1;
            nodes.push(
              <div key={key} className="md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {headerCells.map((cell, ci) => (
                        <th key={ci} style={{ textAlign: aligns[ci] }}>
                          {renderInline(cell)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  {bodyRows.length > 0 && (
                    <tbody>
                      {bodyRows.map((row, ri) => (
                        <tr key={ri}>
                          {headerCells.map((_, ci) => (
                            <td key={ci} style={{ textAlign: aligns[ci] }}>
                              {renderInline(row[ci] ?? "")}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  )}
                </table>
              </div>
            );
            return;
          }

          const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
          if (h) {
            flushList(key);
            const lvl = h[1].length;
            nodes.push(
              <div key={key} className={`md-h md-h${lvl}`}>
                {renderInline(h[2])}
              </div>
            );
            return;
          }

          const ul = trimmed.match(/^[-*•]\s+(.+)$/);
          if (ul) {
            if (ordered && listItems.length) flushList(key);
            ordered = false;
            listItems.push(<li key={key}>{renderInline(ul[1])}</li>);
            return;
          }

          const ol = trimmed.match(/^\d+\.\s+(.+)$/);
          if (ol) {
            if (!ordered && listItems.length) flushList(key);
            ordered = true;
            listItems.push(<li key={key}>{renderInline(ol[1])}</li>);
            return;
          }

          const bq = trimmed.match(/^>\s?(.*)$/);
          if (bq) {
            flushList(key);
            nodes.push(
              <blockquote key={key} className="md-quote">
                {renderInline(bq[1])}
              </blockquote>
            );
            return;
          }

          flushList(key);
          nodes.push(
            <p key={key} className="md-p">
              {renderInline(trimmed)}
            </p>
          );
        });

        flushList(`${segIdx}-end`);
        return <React.Fragment key={segIdx}>{nodes}</React.Fragment>;
      })}
    </div>
  );
};

export const AgentMarkdown = React.memo(AgentMarkdownInner);
