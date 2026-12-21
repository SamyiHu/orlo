import React from "react";
import { Activity, PanelRightClose, SlidersHorizontal } from "lucide-react";
import { useGraphStore } from "../stores/graphStore";
import { useRunStore } from "../stores/runStore";
import { NodeInspector } from "./NodeInspector";
import { RunTrackerPanel } from "./RunTrackerPanel";

export const RightDock: React.FC<{ onCollapse?: () => void }> = ({ onCollapse }) => {
  const rightTab = useGraphStore((s) => s.rightTab);
  const setRightTab = useGraphStore((s) => s.setRightTab);
  const mode = useGraphStore((s) => s.mode);
  const activeRun = useRunStore((s) => s.activeRun);

  const isRunTracking = mode === "run";

  // In build mode, RightDock is a pure, focused Node/Edge Inspector;
  // AI Copilot lives in the unified bottom-right floating glass card.
  // Avoid adding a second header bar above NodeInspector's own .inspector-head.
  if (!isRunTracking) {
    return (
      <aside className="inspector">
        <NodeInspector embedded onCollapse={onCollapse} />
      </aside>
    );
  }

  return (
    <aside className="inspector">
      <div className="dock-tabs">
        <button
          type="button"
          className={`dock-tab ${rightTab === "copilot" ? "active" : ""}`}
          onClick={() => setRightTab("copilot")}
        >
          <Activity size={13} style={{ color: activeRun ? "var(--emerald)" : "var(--text-muted)" }} />
          <span>AI 全流程监工</span>
        </button>
        <button
          type="button"
          className={`dock-tab ${rightTab === "inspector" ? "active" : ""}`}
          onClick={() => setRightTab("inspector")}
        >
          <SlidersHorizontal size={13} />
          <span>运行检视</span>
        </button>
        {onCollapse && (
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            style={{ flexShrink: 0, marginLeft: 2 }}
            title="收起右侧面板"
            aria-label="收起右侧面板"
            onClick={onCollapse}
          >
            <PanelRightClose size={13} />
          </button>
        )}
      </div>

      {rightTab === "copilot" ? <RunTrackerPanel /> : <NodeInspector embedded />}
    </aside>
  );
};
