import React, { useState } from "react";
import { Copy } from "lucide-react";
import { MorphActionButton } from "./MorphActionButton";

function renderInline(text: string): React.ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length >= 2) {
      return (
        <code key={i} className="md-inline-code mono">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length >= 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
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
  const segments = content.split(/(```[\s\S]*?```)/g);

  return (
    <div className="md-root">
      {segments.map((seg, segIdx) => {
        const fence = seg.match(/^```([^\n]*)\n([\s\S]*?)```$/);
        if (fence) {
          return <FencedCode key={segIdx} lang={fence[1].trim()} code={fence[2].replace(/\n$/, "")} />;
        }

        const lines = seg.split("\n");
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
