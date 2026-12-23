import React, { useEffect, useState } from "react";
import { Maximize2, Minimize2, Sparkles, X } from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { CopilotPanel } from "./CopilotPanel";

export const StudioCopilotFloat: React.FC = () => {
  const open = useGraphStore((s) => s.commandBarOpen);
  const setOpen = useGraphStore((s) => s.setCommandBarOpen);
  const mode = useGraphStore((s) => s.mode);
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const selectedNodeId = useGraphStore((s) => s.selectedNodeId);

  const [tall, setTall] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".sp-popover, .model-picker-popover")) return;
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (mode !== "build" || !activeGraph) return null;

  const selectedNode = activeGraph.nodes.find((n) => n.id === selectedNodeId) || null;

  if (!open) {
    return (
      <button
        type="button"
        className="copilot-float-fab"
        title="打开 AI 编排副驾 (Ctrl+I)"
        onClick={() => setOpen(true)}
      >
        <span className="copilot-float-fab-icon">
          <Sparkles size={14} />
        </span>
        <span className="copilot-float-fab-label">AI 副驾</span>
        <kbd className="copilot-float-kbd mono">Ctrl+I</kbd>
      </button>
    );
  }

  return (
    <section
      className={`copilot-float-card ${tall ? "is-tall" : ""}`}
      aria-label="AI 编排副驾"
    >
      <header className="copilot-float-head">
        <div className="copilot-float-title">
          <span className="copilot-float-dot" />
          <Sparkles size={14} style={{ color: "var(--violet)", flexShrink: 0 }} />
          <span>AI 编排副驾</span>
          {selectedNode && (
            <span className="copilot-float-focus mono" title={`当前聚焦节点：${selectedNode.name}`}>
              @{selectedNode.id}
            </span>
          )}
        </div>
        <div className="copilot-float-controls">
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title={tall ? "恢复紧凑高度" : "展开更高视野"}
            onClick={() => setTall((v) => !v)}
          >
            {tall ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="收起副驾 (Esc)"
            aria-label="收起副驾"
            onClick={() => setOpen(false)}
          >
            <X size={13} />
          </button>
        </div>
      </header>
      <div className="copilot-float-body">
        <CopilotPanel />
      </div>
    </section>
  );
};
