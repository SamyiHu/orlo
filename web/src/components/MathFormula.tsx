import React, { useMemo, useState } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import { Code2, Copy, Eye } from "lucide-react";
import { MorphActionButton } from "./MorphActionButton";

function renderKatexHtml(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      output: "htmlAndMathml",
    });
  } catch {
    return "";
  }
}

export const InlineMathFormula: React.FC<{ tex: string }> = React.memo(({ tex }) => {
  const html = useMemo(() => renderKatexHtml(tex, false), [tex]);
  if (!html) {
    return <code className="md-inline-code mono">${tex}$</code>;
  }
  return (
    <span
      className="md-math-inline"
      data-testid="md-math-inline"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

export const BlockMathFormula: React.FC<{
  tex: string;
  showHeader?: boolean;
  label?: string;
}> = React.memo(({ tex, showHeader = false, label = "math" }) => {
  const [copied, setCopied] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const html = useMemo(() => renderKatexHtml(tex, true), [tex]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(tex);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  if (showHeader) {
    return (
      <div className="md-diagram-card md-math-card" data-testid="md-math-block">
        <div className="md-diagram-head">
          <span className="md-diagram-badge mono">{label}</span>
          <div className="md-diagram-actions">
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              onClick={() => setShowSource((v) => !v)}
            >
              {showSource ? <Eye size={11} /> : <Code2 size={11} />}
              <span>{showSource ? "公式" : "源码"}</span>
            </button>
            <MorphActionButton
              status={copied ? "done" : "idle"}
              idleLabel="复制"
              doneLabel="已复制"
              idleIcon={<Copy size={11} />}
              className="btn btn-xs btn-ghost"
              onClick={handleCopy}
            />
          </div>
        </div>
        {showSource || !html ? (
          <pre className="md-diagram-source mono">{tex}</pre>
        ) : (
          <div
            className="md-math-block-inner"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="md-math-block" data-testid="md-math-block">
      <div className="md-math-block-copy">
        <MorphActionButton
          status={copied ? "done" : "idle"}
          idleLabel="复制"
          doneLabel="已复制"
          idleIcon={<Copy size={11} />}
          className="btn btn-xs btn-ghost"
          onClick={handleCopy}
        />
      </div>
      {html ? (
        <div
          className="md-math-block-inner"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="md-diagram-source mono">{tex}</pre>
      )}
    </div>
  );
});
