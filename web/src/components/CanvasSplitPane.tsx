import React, { Suspense, lazy, useEffect } from "react";
import { ArrowUpRight, Maximize2, Minimize2, Play, Workflow, X } from "lucide-react";
import { useGraphStore } from "../stores/graphStore";

const StudioCanvas = lazy(() =>
  import("./StudioCanvas").then((m) => ({ default: m.StudioCanvas }))
);

interface CanvasSplitPaneProps {
  workflowId: string;
  workflowName?: string;
  layoutMode: "split" | "full";
  style?: React.CSSProperties;
  onToggleLayout: () => void;
  onOpenFullStudio: () => void;
  onRun: () => void;
  onClose: () => void;
}

export const CanvasSplitPane: React.FC<CanvasSplitPaneProps> = ({
  workflowId,
  workflowName,
  layoutMode,
  style,
  onToggleLayout,
  onOpenFullStudio,
  onRun,
  onClose,
}) => {
  const activeGraph = useGraphStore((s) => s.activeGraph);
  const loadGraph = useGraphStore((s) => s.loadGraph);

  useEffect(() => {
    if (workflowId && activeGraph?.id !== workflowId) {
      void loadGraph(workflowId);
    }
  }, [workflowId, activeGraph?.id, loadGraph]);

  const title =
    activeGraph?.id === workflowId
      ? activeGraph.name || workflowName || workflowId
      : workflowName || workflowId;
  const nodeCount = activeGraph?.id === workflowId ? activeGraph.nodes?.length || 0 : 0;

  return (
    <section
      className={`ade-canvas-split ${layoutMode === "full" ? "full" : "split"}`}
      style={layoutMode === "split" ? style : undefined}
      aria-label="工作流分屏画布"
    >
      <div className="ade-canvas-split-toolbar">
        <div className="ade-canvas-split-meta">
          <Workflow size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span className="ade-canvas-split-title" title={title}>
            {title}
          </span>
          {nodeCount > 0 && <span className="ade-nav-count mono">{nodeCount} 节点</span>}
        </div>

        <div className="ade-canvas-split-actions">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            title="运行此工作流"
            onClick={onRun}
          >
            <Play size={11} />
            <span>运行</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            title="切换到完整工作流画布编辑"
            onClick={onOpenFullStudio}
          >
            <span>全屏编辑</span>
            <ArrowUpRight size={12} />
          </button>
          <button
            type="button"
            className="ade-icon-btn sm"
            title={layoutMode === "full" ? "恢复分屏" : "展开画布"}
            onClick={onToggleLayout}
          >
            {layoutMode === "full" ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <button
            type="button"
            className="ade-icon-btn sm"
            title="关闭分屏画布"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="ade-canvas-split-body">
        <Suspense
          fallback={
            <div className="wf-page" style={{ alignItems: "center", justifyContent: "center", minHeight: 200 }}>
              <span className="wf-muted">正在加载工作流画布...</span>
            </div>
          }
        >
          <StudioCanvas />
        </Suspense>
      </div>
    </section>
  );
};
