import React from "react";
import { Copy, FileText, Maximize2, Minimize2, X } from "lucide-react";
import { AgentMarkdown } from "./AgentMarkdown";

export interface SplitMarkdownDoc {
  id: string;
  title: string;
  subtitle?: string;
  content: string;
}

interface MarkdownSplitPaneProps {
  docs: SplitMarkdownDoc[];
  activeDocId: string | null;
  layoutMode: "split" | "full";
  style?: React.CSSProperties;
  onSelectDoc: (id: string) => void;
  onCloseDoc: (id: string) => void;
  onCopyDoc: (doc: SplitMarkdownDoc) => void;
  onToggleLayout: () => void;
  onCloseAll: () => void;
}

export const MarkdownSplitPane: React.FC<MarkdownSplitPaneProps> = ({
  docs,
  activeDocId,
  layoutMode,
  style,
  onSelectDoc,
  onCloseDoc,
  onCopyDoc,
  onToggleLayout,
  onCloseAll,
}) => {
  const activeDoc = docs.find((d) => d.id === activeDocId) || docs[0];
  if (!activeDoc) return null;

  return (
    <section
      className={`ade-canvas-split ade-md-split ${layoutMode}`}
      style={layoutMode === "split" ? style : undefined}
    >
      <div className="ade-md-split-bar">
        <div className="ade-md-split-tabs" role="tablist">
          {docs.map((doc) => {
            const isActive = doc.id === activeDoc.id;
            return (
              <div
                key={doc.id}
                role="tab"
                aria-selected={isActive}
                className={`ade-md-split-tab ${isActive ? "active" : ""}`}
                onClick={() => onSelectDoc(doc.id)}
                title={doc.title}
              >
                <FileText size={12} className="ade-md-split-tab-ico" />
                <span className="ade-md-split-tab-label">{doc.title}</span>
                <button
                  type="button"
                  className="ade-md-split-tab-close"
                  title="关闭标签"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseDoc(doc.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="ade-md-split-actions">
          <button
            type="button"
            className="ade-icon-btn"
            title="复制 Markdown 原文"
            onClick={() => onCopyDoc(activeDoc)}
          >
            <Copy size={13} />
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title={layoutMode === "split" ? "全屏阅读" : "恢复分屏"}
            onClick={onToggleLayout}
          >
            {layoutMode === "split" ? <Maximize2 size={13} /> : <Minimize2 size={13} />}
          </button>
          <button
            type="button"
            className="ade-icon-btn"
            title="关闭预览面板"
            onClick={onCloseAll}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="ade-md-split-body">
        <article className="ade-md-split-article">
          <header className="ade-md-split-doc-head">
            <h2>{activeDoc.title}</h2>
            {activeDoc.subtitle && <span className="ade-md-split-sub mono">{activeDoc.subtitle}</span>}
          </header>
          <div className="ade-msg-ai-body">
            <AgentMarkdown content={activeDoc.content} />
          </div>
        </article>
      </div>
    </section>
  );
};
