import React, { useState } from "react";
import {
  Copy,
  ExternalLink,
  File,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  FolderOpen,
} from "lucide-react";
import { api } from "../api/client";
import { useRunStore } from "../stores/runStore";
import { splitMarkdownFences } from "../utils/markdownStream";
import { MorphActionButton } from "./MorphActionButton";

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
  if (isDir) return <FolderOpen size={12} className="md-file-icon" />;
  if (["xlsx", "xls", "csv", "tsv"].includes(ext)) {
    return <FileSpreadsheet size={12} className="md-file-icon" />;
  }
  if (["json", "jsonl", "yaml", "yml", "toml", "xml", "svd"].includes(ext)) {
    return <FileJson size={12} className="md-file-icon" />;
  }
  if (
    ["rs", "ts", "tsx", "js", "jsx", "py", "c", "h", "cpp", "hpp", "css", "html", "sh", "ps1", "sql"].includes(ext)
  ) {
    return <FileCode2 size={12} className="md-file-icon" />;
  }
  if (["md", "txt", "log"].includes(ext)) {
    return <FileText size={12} className="md-file-icon" />;
  }
  return <File size={12} className="md-file-icon" />;
}

const FileLinkChip: React.FC<{ label: string; href: string }> = ({ label, href }) => {
  const showToast = useRunStore((s) => s.showToast);
  const parsed = React.useMemo(() => parseFileHref(href), [href]);
  const cleanLabel = label.replace(/^`(.+)`$/, "$1").trim() || parsed.displayPath;

  const handleClick = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (e.shiftKey) {
      try {
        await navigator.clipboard?.writeText(parsed.displayPath);
        showToast(`已复制路径：${cleanLabel}`, "ok");
      } catch {
        showToast("复制路径失败", "error");
      }
      return;
    }
    if (!e.altKey && !parsed.isDir) {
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
      const res = await api.revealLocalPath(href);
      showToast(
        res.fallback_parent
          ? `未找到原文件，已打开所在目录：${cleanLabel}`
          : `已在资源管理器中定位：${cleanLabel}`,
        "ok"
      );
    } catch {
      try {
        await navigator.clipboard?.writeText(parsed.displayPath);
        showToast(`无法定位文件，已复制路径：${cleanLabel}`, "info");
      } catch {
        showToast(`无法打开路径：${parsed.displayPath}`, "error");
      }
    }
  };

  return (
    <button
      type="button"
      className="md-file-link"
      title={`${parsed.displayPath}${parsed.lineTag ? ` (${parsed.lineTag})` : ""}\n${
        parsed.isDir
          ? "点击在资源管理器中打开 · Shift+点击复制路径"
          : "点击在右侧内联预览代码 · Alt+点击在资源管理器定位 · Shift+点击复制路径"
      }`}
      onClick={(e) => void handleClick(e)}
    >
      {renderFileLinkIcon(parsed.ext, parsed.isDir)}
      <span className="md-file-label">{cleanLabel}</span>
      {parsed.lineTag && <span className="md-file-line mono">{parsed.lineTag}</span>}
    </button>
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
    if (plain) {
      out.push(<React.Fragment key={`t-${depth}-${keySeq++}`}>{plain}</React.Fragment>);
      plain = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // 1. Inline code `...`
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flushPlain();
        out.push(
          <code key={`c-${depth}-${keySeq++}`} className="md-inline-code mono">
            {text.slice(i + 1, end)}
          </code>
        );
        i = end + 1;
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
              <a
                key={`a-${depth}-${keySeq++}`}
                href={rawHref}
                target="_blank"
                rel="noreferrer"
                className="md-link"
                title={rawHref}
              >
                <span>{renderInline(rawLabel, depth + 1)}</span>
                <ExternalLink size={11} className="md-link-ext" />
              </a>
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

const FencedCode: React.FC<{ lang: string; code: string }> = React.memo(({ lang, code }) => {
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
          {isLong ? ` · ${lines.length} 行` : ""}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {isLong && (
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setExpanded((e) => !e)}
            >
              {expanded ? "折叠代码" : `展开全部 (${lines.length} 行)`}
            </button>
          )}
          <MorphActionButton
            status={copied ? "done" : "idle"}
            idleLabel="复制"
            doneLabel="已复制"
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
          已折叠其余 {lines.length - CODE_FOLD_PREVIEW} 行 · 点击展开
        </button>
      )}
    </div>
  );
});

const AgentMarkdownInner: React.FC<{ content: string }> = ({ content }) => {
  if (!content) return null;
  const segments = splitMarkdownFences(content);

  return (
    <div className="md-root">
      {segments.map((segment, segIdx) => {
        if (segment.type === "code") {
          return <FencedCode key={segIdx} lang={segment.lang} code={segment.code} />;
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
